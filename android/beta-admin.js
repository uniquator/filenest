(function () {
  "use strict";

  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDe0qiPRNtQ5GwPc-8p6UE2GCegZqwg-4I",
    authDomain: "filenest-uq.firebaseapp.com",
    projectId: "filenest-uq",
    storageBucket: "filenest-uq.firebasestorage.app",
    messagingSenderId: "525139641586",
    appId: "1:525139641586:web:bf1a1ad7a9c34327e6bc6b",
    measurementId: "G-D4R3XCN9HW"
  };

  const ADMIN_EMAIL = "heybhaveshrohilla@gmail.com";
  const BETA_COLLECTION = "beta_registrations";

  // Client-side rate limiting (15 req / hour) & cache (2 hours)
  const RATE_LIMIT_KEY = "filenestBetaAdminRateLimit";
  const RATE_LIMIT_MAX_REQUESTS = 15;
  const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
  const ADMIN_CACHE_KEY = "filenestBetaAdminCache";
  const CACHE_TTL_MS = 2 * 60 * 60 * 1000;

  const STATUS_LABELS = {
    pending: "Submitted",
    under_review: "Under Review",
    approved: "Approved",
    needs_info: "Needs Info",
    rejected: "Not Selected",
    blocked: "Blocked"
  };

  const BETA_ROLES = [
    { value: "beta", label: "Beta Tester" },
    { value: "pro", label: "Pro" },
    { value: "developer", label: "Developer" },
    { value: "contributor", label: "Contributor" }
  ];

  const ROLE_LABELS = Object.fromEntries(BETA_ROLES.filter((r) => r.value).map((r) => [r.value, r.label]));

  const SKILL_LABELS = {
    beginner: "Everyday User",
    intermediate: "Power User",
    advanced: "Advanced",
    expert: "Android Dev / ROM Modder"
  };

  const STATE = {
    auth: null,
    db: null,
    user: null,
    entries: [],
    filter: "all",
    search: "",
    cachedAt: null
  };

  const $ = (id) => document.getElementById(id);

  function setVisible(id, show) {
    const el = $(id);
    if (el) el.hidden = !show;
  }

  function notify(msg, type = "info") {
    if (window.FilenestCore && typeof window.FilenestCore.toast === "function") {
      window.FilenestCore.toast(msg, type);
    }
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[ch]);
  }

  function formatDate(value) {
    if (!value) return "—";
    try {
      const date = value.toDate ? value.toDate() : new Date(value);
      if (Number.isNaN(date.getTime())) return "—";
      return date.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return "—";
    }
  }

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      console.warn("localStorage write failed:", err);
    }
  }

  function pruneRateLimit() {
    const now = Date.now();
    const list = readJson(RATE_LIMIT_KEY, []);
    const valid = Array.isArray(list)
      ? list.filter((ts) => typeof ts === "number" && now - ts < RATE_LIMIT_WINDOW_MS)
      : [];
    writeJson(RATE_LIMIT_KEY, valid);
    return valid;
  }

  function checkAndRecordRequest() {
    const valid = pruneRateLimit();
    if (valid.length >= RATE_LIMIT_MAX_REQUESTS) {
      const oldest = Math.min(...valid);
      const waitMin = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (Date.now() - oldest)) / 60000));
      throw new Error(`Rate limit reached (${RATE_LIMIT_MAX_REQUESTS}/hour). Try again in ~${waitMin} min.`);
    }
    valid.push(Date.now());
    writeJson(RATE_LIMIT_KEY, valid);
  }

  function readCache() {
    const entry = readJson(ADMIN_CACHE_KEY, null);
    if (!entry || !Array.isArray(entry.entries) || typeof entry.expiresAt !== "number") return null;
    if (Date.now() > entry.expiresAt) {
      try { localStorage.removeItem(ADMIN_CACHE_KEY); } catch {}
      return null;
    }
    return entry;
  }

  function saveCache(entries) {
    const now = Date.now();
    STATE.cachedAt = now;
    writeJson(ADMIN_CACHE_KEY, {
      entries,
      cachedAt: now,
      expiresAt: now + CACHE_TTL_MS
    });
    updateCacheBadge();
  }

  function updateCacheBadge() {
    const el = $("adminCacheInfo");
    if (!el) return;
    if (!STATE.cachedAt) {
      el.hidden = true;
      return;
    }
    const minsAgo = Math.floor((Date.now() - STATE.cachedAt) / 60000);
    el.textContent = minsAgo < 1 ? "Synced just now (2h cache)" : `Cached ${minsAgo}m ago`;
    el.hidden = false;
  }

  function isAuthorizedAdmin(user) {
    return Boolean(user && user.email && user.email.toLowerCase() === ADMIN_EMAIL);
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function initFirebase() {
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js");
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js");
    if (!window.firebase.apps.length) {
      window.firebase.initializeApp(FIREBASE_CONFIG);
    }
    STATE.auth = window.firebase.auth();
    STATE.db = window.firebase.firestore();
  }

  async function fetchEntries({ forceRefresh = false } = {}) {
    if (!forceRefresh) {
      const cached = readCache();
      if (cached) {
        STATE.entries = cached.entries;
        STATE.cachedAt = cached.cachedAt;
        updateCacheBadge();
        renderList();
        return;
      }
    }

    checkAndRecordRequest();
    const snap = await STATE.db.collection(BETA_COLLECTION).get();
    const entries = [];
    snap.forEach((doc) => {
      entries.push({ id: doc.id, ...doc.data() });
    });
    entries.sort((a, b) => {
      const ta = new Date(b.updatedAt || b.submittedAt || 0).getTime();
      const tb = new Date(a.updatedAt || a.submittedAt || 0).getTime();
      return ta - tb;
    });

    STATE.entries = entries;
    saveCache(entries);
    renderList();
  }

  async function updateEntry(docId, updates) {
    checkAndRecordRequest();
    const payload = {
      ...updates,
      updatedAt: new Date().toISOString()
    };
    await STATE.db.collection(BETA_COLLECTION).doc(docId).update(payload);
    const idx = STATE.entries.findIndex((e) => e.id === docId);
    if (idx !== -1) {
      STATE.entries[idx] = { ...STATE.entries[idx], ...payload };
    }
    saveCache(STATE.entries);
    renderList();
  }

  async function deleteEntry(docId) {
    checkAndRecordRequest();
    await STATE.db.collection(BETA_COLLECTION).doc(docId).delete();
    STATE.entries = STATE.entries.filter((e) => e.id !== docId);
    saveCache(STATE.entries);
    renderList();
  }

  function renderStats() {
    const counts = { total: STATE.entries.length, pending: 0, under_review: 0, approved: 0, needs_info: 0, blocked: 0 };
    STATE.entries.forEach((e) => {
      if (counts[e.status] !== undefined) counts[e.status]++;
    });
    $("statTotal").textContent = counts.total;
    $("statPending").textContent = counts.pending;
    $("statReview").textContent = counts.under_review;
    $("statApproved").textContent = counts.approved;
    $("statNeedsInfo").textContent = counts.needs_info;
    $("statBlocked").textContent = counts.blocked;
  }

  function getFilteredEntries() {
    const q = STATE.search.trim().toLowerCase();
    return STATE.entries.filter((e) => {
      if (STATE.filter !== "all" && e.status !== STATE.filter) return false;
      if (!q) return true;
      const haystack = [
        e.displayName,
        e.email,
        e.deviceBrand,
        e.deviceModel,
        e.androidVersion,
        e.deviceRamStorage,
        e.developerRole,
        e.androidSkill,
        e.betaRole,
        e.adminNote
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }

  function renderList() {
    renderStats();
    const listEl = $("adminList");
    const items = getFilteredEntries();

    if (!items.length) {
      listEl.innerHTML = `<div class="admin-empty">No registrations match your filter.</div>`;
      return;
    }

    listEl.innerHTML = items.map((item) => {
      const status = STATUS_LABELS[item.status] ? item.status : "pending";
      const avatarHtml = item.photoURL
        ? `<img src="${escapeHtml(item.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`
        : escapeHtml((item.displayName || item.email || "U").trim().charAt(0).toUpperCase());
      const devStr = item.isDeveloper ? `Yes${item.developerRole ? ` (${item.developerRole})` : ""}` : "No";
      const thumbHtml = item.screenshotDataUrl
        ? `<img class="admin-entry-thumb" data-zoom="${escapeHtml(item.id)}" src="${escapeHtml(item.screenshotDataUrl)}" alt="Device screenshot" title="Click to enlarge">`
        : "";

      const roleBadge = item.betaRole
        ? `<span class="beta-role-pill">${escapeHtml(ROLE_LABELS[item.betaRole] || item.betaRole)}</span>`
        : "";

      return `
        <article class="admin-entry" data-id="${escapeHtml(item.id)}">
          <div class="admin-entry-top">
            <div class="admin-entry-user">
              <div class="beta-avatar">${avatarHtml}</div>
              <div class="beta-account-meta">
                <div class="beta-account-name">${escapeHtml(item.displayName || "Unnamed User")}</div>
                <div class="beta-account-email">${escapeHtml(item.email || item.id)}</div>
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              ${roleBadge}
              <span class="beta-status-pill is-${status}">${escapeHtml(STATUS_LABELS[status])}</span>
            </div>
          </div>

          <div class="admin-entry-body">
            ${thumbHtml}
            <div class="admin-entry-details">
              <div><strong>Device:</strong> ${escapeHtml(`${item.deviceBrand || ""} ${item.deviceModel || ""}`.trim() || "—")} (${escapeHtml(item.androidVersion || "—")})</div>
              <div><strong>RAM / Storage:</strong> ${escapeHtml(item.deviceRamStorage || "Not specified")}</div>
              <div><strong>Developer:</strong> ${escapeHtml(devStr)} &nbsp;•&nbsp; <strong>Android Skill:</strong> ${escapeHtml(SKILL_LABELS[item.androidSkill] || item.androidSkill || "—")}</div>
              ${item.deviceNotes ? `<div><strong>User Notes:</strong> ${escapeHtml(item.deviceNotes)}</div>` : ""}
              ${item.adminNote ? `<div><strong>Admin Note:</strong> ${escapeHtml(item.adminNote)}</div>` : ""}
              <div class="admin-entry-meta">Submitted: ${escapeHtml(formatDate(item.submittedAt))} • Updated: ${escapeHtml(formatDate(item.updatedAt))}</div>
            </div>
          </div>

          <div class="admin-entry-actions">
            ${status !== "blocked" ? `
              <button type="button" class="btn ${status === "approved" && item.betaRole === "pro" ? "btn-approve" : "btn-secondary"} beta-btn-sm" data-action="set-role" data-role="pro" data-id="${escapeHtml(item.id)}">Pro</button>
              <button type="button" class="btn ${status === "approved" && item.betaRole === "developer" ? "btn-approve" : "btn-secondary"} beta-btn-sm" data-action="set-role" data-role="developer" data-id="${escapeHtml(item.id)}">Developer</button>
              <button type="button" class="btn ${status === "approved" && item.betaRole === "contributor" ? "btn-approve" : "btn-secondary"} beta-btn-sm" data-action="set-role" data-role="contributor" data-id="${escapeHtml(item.id)}">Contributor</button>
              ${status !== "rejected" ? `<button type="button" class="btn btn-secondary beta-btn-sm" data-action="reject" data-id="${escapeHtml(item.id)}">Not Selected</button>` : ""}
            ` : ""}
            <button type="button" class="btn btn-secondary beta-btn-sm" data-action="manage" data-id="${escapeHtml(item.id)}"><span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">manage_accounts</span> Role &amp; Status</button>
            ${status !== "blocked"
              ? `<button type="button" class="btn btn-secondary beta-btn-sm" data-action="block" data-id="${escapeHtml(item.id)}"><span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">block</span> Block</button>`
              : `<button type="button" class="btn btn-secondary beta-btn-sm" data-action="unblock" data-id="${escapeHtml(item.id)}"><span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">lock_open</span> Unblock</button>`}
            <button type="button" class="btn btn-danger beta-btn-sm" data-action="delete" data-id="${escapeHtml(item.id)}" style="margin-left:auto;"><span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">delete</span> Delete</button>
          </div>
        </article>
      `;
    }).join("");
  }

  function openImageModal(item) {
    if (!item?.screenshotDataUrl) return;
    const backdrop = document.createElement("div");
    backdrop.className = "admin-modal-backdrop";
    backdrop.innerHTML = `
      <div class="admin-modal" role="dialog" aria-modal="true" style="text-align:center;">
        <div class="admin-modal-head">
          <h3>${escapeHtml(`${item.deviceBrand || ""} ${item.deviceModel || ""}`.trim() || "Screenshot")}</h3>
          <button type="button" class="btn btn-secondary beta-btn-sm" data-close>Close</button>
        </div>
        <img src="${escapeHtml(item.screenshotDataUrl)}" alt="Device Info Screenshot" style="max-width:100%;max-height:70vh;border-radius:10px;border:1px solid var(--line);object-fit:contain;background:#000;margin:0 auto;">
      </div>
    `;
    const close = () => backdrop.remove();
    backdrop.querySelector("[data-close]").addEventListener("click", close);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
    document.body.appendChild(backdrop);
  }

  function openManageModal(item) {
    const devStr = item.isDeveloper ? `Yes${item.developerRole ? ` (${item.developerRole})` : ""}` : "No";
    const roleOptions = BETA_ROLES.map((r) =>
      `<option value="${escapeHtml(r.value)}" ${(item.betaRole || "beta") === r.value ? "selected" : ""}>${escapeHtml(r.label)}</option>`
    ).join("");

    const backdrop = document.createElement("div");
    backdrop.className = "admin-modal-backdrop";
    backdrop.innerHTML = `
      <form class="admin-modal" role="dialog" aria-modal="true">
        <div class="admin-modal-head">
          <h3>Review Status &amp; Role</h3>
          <button type="button" class="btn btn-secondary beta-btn-sm" data-close>Close</button>
        </div>

        <div class="admin-readonly-box">
          <div class="admin-entry-meta">User-submitted details (read-only)</div>
          <div><strong>User:</strong> ${escapeHtml(item.displayName || "—")} (${escapeHtml(item.email || item.id)})</div>
          <div><strong>Device:</strong> ${escapeHtml(`${item.deviceBrand || ""} ${item.deviceModel || ""}`.trim() || "—")} • ${escapeHtml(item.androidVersion || "—")}</div>
          <div><strong>RAM / Storage:</strong> ${escapeHtml(item.deviceRamStorage || "Not specified")}</div>
          <div><strong>Developer:</strong> ${escapeHtml(devStr)} • <strong>Android Skill:</strong> ${escapeHtml(SKILL_LABELS[item.androidSkill] || item.androidSkill || "—")}</div>
          ${item.deviceNotes ? `<div><strong>Notes:</strong> ${escapeHtml(item.deviceNotes)}</div>` : ""}
        </div>

        <div class="beta-grid-2">
          <div class="beta-field">
            <label>Status</label>
            <select name="status" class="beta-select">
              <option value="pending" ${item.status === "pending" ? "selected" : ""}>Submitted</option>
              <option value="under_review" ${item.status === "under_review" ? "selected" : ""}>Under Review</option>
              <option value="approved" ${item.status === "approved" ? "selected" : ""}>Approved</option>
              <option value="needs_info" ${item.status === "needs_info" ? "selected" : ""}>Needs Info</option>
              <option value="rejected" ${item.status === "rejected" ? "selected" : ""}>Not Selected</option>
              <option value="blocked" ${item.status === "blocked" ? "selected" : ""}>Blocked</option>
            </select>
          </div>
          <div class="beta-field">
            <label>Beta Tester Role</label>
            <select name="betaRole" class="beta-select">
              ${roleOptions}
            </select>
          </div>
        </div>

        <div class="beta-field">
          <label>Reviewer / Admin Note (shown to user)</label>
          <textarea name="adminNote" class="beta-textarea" placeholder="Optional feedback or block reason...">${escapeHtml(item.adminNote || "")}</textarea>
        </div>

        <div class="admin-modal-actions">
          <button type="button" class="btn btn-secondary" data-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Save Decision</button>
        </div>
      </form>
    `;

    const close = () => backdrop.remove();
    backdrop.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

    const form = backdrop.querySelector("form");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const submitBtn = form.querySelector('button[type="submit"]');
      submitBtn.disabled = true;
      try {
        await updateEntry(item.id, {
          status: String(fd.get("status") || "pending"),
          betaRole: String(fd.get("betaRole") || "beta"),
          adminNote: String(fd.get("adminNote") || "").trim()
        });
        notify("Status & role saved.", "success");
        close();
      } catch (err) {
        notify(err.message || "Failed to save changes.", "error");
        submitBtn.disabled = false;
      }
    });

    document.body.appendChild(backdrop);
  }

  function renderAuthState() {
    setVisible("adminLoadingView", false);
    const user = STATE.user;
    if (!user) {
      setVisible("adminAuthView", true);
      setVisible("adminDeniedView", false);
      setVisible("adminPanelView", false);
      setVisible("adminCacheInfo", false);
      return;
    }

    if (!isAuthorizedAdmin(user)) {
      setVisible("adminAuthView", false);
      setVisible("adminDeniedView", true);
      setVisible("adminPanelView", false);
      setVisible("adminCacheInfo", false);
      $("adminDeniedEmail").textContent = user.email || "Unknown account";
      return;
    }

    setVisible("adminAuthView", false);
    setVisible("adminDeniedView", false);
    setVisible("adminPanelView", true);
    $("adminName").textContent = user.displayName || "Admin";
    $("adminEmail").textContent = user.email || "";
    const avatar = $("adminAvatar");
    if (user.photoURL) {
      avatar.innerHTML = `<img src="${escapeHtml(user.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
    } else {
      avatar.textContent = (user.displayName || user.email || "A").charAt(0).toUpperCase();
    }
  }

  async function signIn() {
    const btn = $("adminSignInBtn");
    if (btn) btn.disabled = true;
    try {
      const provider = new window.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      await STATE.auth.signInWithPopup(provider);
    } catch (err) {
      notify(err.message || "Sign-in failed.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function signOut() {
    try {
      await STATE.auth.signOut();
      STATE.entries = [];
    } catch (err) {
      notify(err.message || "Could not sign out.", "error");
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Export & Merge betausers.json (SHA-256 email hash + status)                */
  /* -------------------------------------------------------------------------- */
  async function sha256Hex(text) {
    const data = new TextEncoder().encode(String(text || "").trim().toLowerCase());
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function normalizeBetaUsersJson(parsed) {
    if (!parsed) return [];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((row) => row && typeof row === "object" && row.email)
      .map((row) => ({
        email: String(row.email).trim().toLowerCase(),
        status: String(row.status || "beta").trim().toLowerCase(),
        source: "previous"
      }));
  }

  async function loadPreviousBetaUsers() {
    try {
      const res = await fetch("../betausers.json", { cache: "no-store" });
      if (!res.ok) return [];
      const text = (await res.text()).trim();
      if (!text) return [];
      return normalizeBetaUsersJson(JSON.parse(text));
    } catch {
      return [];
    }
  }

  async function openExportModal() {
    const previous = await loadPreviousBetaUsers();
    const mergedMap = new Map();
    previous.forEach((row) => mergedMap.set(row.email, { ...row }));

    const approved = STATE.entries.filter((e) => e.status === "approved" && e.email);
    for (const item of approved) {
      const hash = await sha256Hex(item.email);
      mergedMap.set(hash, {
        email: hash,
        status: item.betaRole || "beta",
        source: "firebase",
        label: item.email
      });
    }

    let rows = Array.from(mergedMap.values());

    const backdrop = document.createElement("div");
    backdrop.className = "admin-modal-backdrop";
    backdrop.innerHTML = `
      <div class="admin-modal" role="dialog" aria-modal="true" style="width:min(760px, 100%);">
        <div class="admin-modal-head">
          <h3>Export betausers.json</h3>
          <button type="button" class="btn btn-secondary beta-btn-sm" data-close>Close</button>
        </div>
        <p class="beta-hint">Merged ${previous.length} previous entr${previous.length === 1 ? "y" : "ies"} from <code>betausers.json</code> with ${approved.length} approved Firebase user${approved.length === 1 ? "" : "s"}. Edit or remove any entry below before downloading.</p>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label class="btn btn-secondary beta-btn-sm" style="cursor:pointer;">
            <span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">upload_file</span>
            Merge another JSON
            <input type="file" accept=".json,application/json" data-merge-file hidden>
          </label>
          <button type="button" class="btn btn-secondary beta-btn-sm" data-add-row>
            <span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">add</span>
            Add Entry
          </button>
        </div>

        <div class="export-list" data-export-list></div>

        <div class="beta-field">
          <label>Live JSON Preview</label>
          <pre class="export-json-preview" data-json-preview></pre>
        </div>

        <div class="admin-modal-actions">
          <button type="button" class="btn btn-secondary" data-copy>Copy JSON</button>
          <button type="button" class="btn btn-primary" data-download>
            <span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">download</span>
            Download betausers.json
          </button>
        </div>
      </div>
    `;

    const listEl = backdrop.querySelector("[data-export-list]");
    const previewEl = backdrop.querySelector("[data-json-preview]");

    const isSha256Hex = (val) => /^[a-f0-9]{64}$/i.test(String(val || "").trim());

    const buildOutputEntries = () =>
      rows
        .map((r) => ({
          email: (r.hashedEmail || r.email || "").trim().toLowerCase(),
          status: (r.status || "beta").trim().toLowerCase()
        }))
        .filter((r) => r.email);

    const buildOutputJson = () => {
      const clean = buildOutputEntries();
      return JSON.stringify(clean.length === 1 ? clean[0] : clean, null, 2);
    };

    const renderPreview = () => {
      previewEl.textContent = buildOutputJson();
    };

    const syncRowHash = async (idx) => {
      const row = rows[idx];
      if (!row) return;
      const raw = String(row.email || "").trim();
      if (!raw) {
        row.hashedEmail = "";
      } else if (isSha256Hex(raw)) {
        row.hashedEmail = raw.toLowerCase();
      } else {
        row.hashedEmail = await sha256Hex(raw);
      }
      renderPreview();
    };

    const renderRows = () => {
      if (!rows.length) {
        listEl.innerHTML = `<div class="admin-empty" style="padding:16px;">No entries to export.</div>`;
        renderPreview();
        return;
      }

      listEl.innerHTML = rows.map((row, idx) => `
        <div class="export-row" data-row="${idx}">
          <input type="text" class="beta-input" data-field="email" value="${escapeHtml(row.email)}" placeholder="Enter email (auto-hashed to SHA-256) or hash" title="${escapeHtml(row.label ? `${row.label} (${row.source})` : row.source)}">
          <select class="beta-select" data-field="status">
            <option value="pro" ${row.status === "pro" ? "selected" : ""}>pro</option>
            <option value="developer" ${row.status === "developer" ? "selected" : ""}>developer</option>
            <option value="contributor" ${row.status === "contributor" ? "selected" : ""}>contributor</option>
            <option value="beta" ${row.status === "beta" ? "selected" : ""}>beta</option>
          </select>
          <button type="button" class="btn btn-danger beta-btn-sm" data-remove="${idx}" title="Remove entry">
            <span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">delete</span>
          </button>
        </div>
      `).join("");
      renderPreview();
    };

    listEl.addEventListener("input", async (e) => {
      const rowEl = e.target.closest("[data-row]");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.row);
      const field = e.target.dataset.field;
      if (rows[idx] && field) {
        rows[idx][field] = e.target.value;
        if (field === "email") {
          await syncRowHash(idx);
        } else {
          renderPreview();
        }
      }
    });

    listEl.addEventListener("change", (e) => {
      const rowEl = e.target.closest("[data-row]");
      if (!rowEl) return;
      const idx = Number(rowEl.dataset.row);
      const field = e.target.dataset.field;
      if (rows[idx] && field) {
        rows[idx][field] = e.target.value;
        renderPreview();
      }
    });

    listEl.addEventListener("click", (e) => {
      const removeBtn = e.target.closest("[data-remove]");
      if (!removeBtn) return;
      const idx = Number(removeBtn.dataset.remove);
      rows.splice(idx, 1);
      renderRows();
    });

    backdrop.querySelector("[data-add-row]").addEventListener("click", () => {
      rows.push({ email: "", hashedEmail: "", status: "beta", source: "manual" });
      renderRows();
      const inputs = listEl.querySelectorAll('input[data-field="email"]');
      if (inputs.length) inputs[inputs.length - 1].focus();
    });

    backdrop.querySelector("[data-merge-file]").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const extra = normalizeBetaUsersJson(JSON.parse(text));
        const map = new Map(rows.map((r) => [r.email.trim().toLowerCase(), r]));
        extra.forEach((item) => {
          if (!map.has(item.email)) map.set(item.email, item);
        });
        rows = Array.from(map.values());
        renderRows();
        notify(`Merged ${extra.length} entries from ${file.name}.`, "success");
      } catch (err) {
        notify("Invalid JSON file.", "error");
      }
      e.target.value = "";
    });

    backdrop.querySelector("[data-copy]").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(buildOutputJson());
        notify("JSON copied to clipboard.", "success");
      } catch {
        notify("Could not copy automatically.", "error");
      }
    });

    backdrop.querySelector("[data-download]").addEventListener("click", () => {
      const blob = new Blob([buildOutputJson() + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "betausers.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      notify("Downloaded betausers.json.", "success");
    });

    const close = () => backdrop.remove();
    backdrop.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

    renderRows();
    document.body.appendChild(backdrop);
  }

  function wireEvents() {
    $("adminSignInBtn")?.addEventListener("click", signIn);
    $("adminSignOutBtn")?.addEventListener("click", signOut);
    $("adminDeniedSignOutBtn")?.addEventListener("click", signOut);
    $("adminExportBtn")?.addEventListener("click", openExportModal);

    $("adminRefreshBtn")?.addEventListener("click", async () => {
      try {
        await fetchEntries({ forceRefresh: true });
        notify("Registrations refreshed.", "info");
      } catch (err) {
        notify(err.message || "Could not refresh.", "error");
      }
    });

    $("adminSearchInput")?.addEventListener("input", (e) => {
      STATE.search = e.target.value || "";
      renderList();
    });

    $("adminFilterRow")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-filter]");
      if (!btn) return;
      STATE.filter = btn.dataset.filter;
      document.querySelectorAll(".admin-filter-btn").forEach((b) => {
        b.classList.toggle("is-active", b === btn);
      });
      renderList();
    });

    $("adminList")?.addEventListener("click", async (e) => {
      const zoomImg = e.target.closest("[data-zoom]");
      if (zoomImg) {
        const item = STATE.entries.find((x) => x.id === zoomImg.dataset.zoom);
        if (item) openImageModal(item);
        return;
      }

      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const id = btn.dataset.id;
      const item = STATE.entries.find((x) => x.id === id);
      if (!item) return;

      const action = btn.dataset.action;
      if (action === "set-role") {
        const role = btn.dataset.role;
        btn.disabled = true;
        try {
          await updateEntry(id, {
            status: "approved",
            betaRole: role
          });
          notify(`Approved ${item.displayName || item.email} as ${ROLE_LABELS[role] || role}.`, "success");
        } catch (err) {
          notify(err.message || "Failed to assign role.", "error");
          btn.disabled = false;
        }
      } else if (action === "reject") {
        btn.disabled = true;
        try {
          await updateEntry(id, { status: "rejected" });
          notify(`Marked ${item.displayName || item.email} as Not Selected.`, "info");
        } catch (err) {
          notify(err.message || "Failed to update status.", "error");
          btn.disabled = false;
        }
      } else if (action === "manage") {
        openManageModal(item);
      } else if (action === "block") {
        const label = item.email || item.displayName || id;
        if (!window.confirm(`Block ${label} from the beta program? They will not be able to edit or resubmit.`)) return;
        btn.disabled = true;
        try {
          await updateEntry(id, { status: "blocked" });
          notify(`Blocked ${label}.`, "info");
        } catch (err) {
          notify(err.message || "Failed to block user.", "error");
          btn.disabled = false;
        }
      } else if (action === "unblock") {
        btn.disabled = true;
        try {
          await updateEntry(id, { status: "under_review" });
          notify(`Unblocked ${item.displayName || item.email}.`, "success");
        } catch (err) {
          notify(err.message || "Failed to unblock user.", "error");
          btn.disabled = false;
        }
      } else if (action === "delete") {
        const label = item.email || item.displayName || id;
        if (!window.confirm(`Permanently delete registration for ${label}?`)) return;
        btn.disabled = true;
        try {
          await deleteEntry(id);
          notify("Registration deleted.", "success");
        } catch (err) {
          notify(err.message || "Failed to delete.", "error");
          btn.disabled = false;
        }
      }
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    if (window.FilenestCore) {
      window.FilenestCore.initShell({ showFab: false });
    }
    wireEvents();

    try {
      await initFirebase();
      STATE.auth.onAuthStateChanged(async (user) => {
        STATE.user = user || null;
        renderAuthState();
        if (isAuthorizedAdmin(user)) {
          try {
            await fetchEntries({ forceRefresh: false });
          } catch (err) {
            notify(err.message || "Could not load registrations.", "error");
          }
        }
      });
    } catch (err) {
      console.error(err);
      setVisible("adminLoadingView", false);
      notify("Failed to initialize Firebase.", "error");
    }
  });
})();
