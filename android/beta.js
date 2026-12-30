(function () {
  "use strict";

  /**
   * ============================================================================
   * FIREBASE CONFIGURATION
   * Replace the placeholder values below with your Firebase Web App config.
   * While left as placeholders, the portal runs in Preview / Demo Mode using
   * localStorage so you can test the full registration, compression, and status
   * tracking flow immediately.
   * ============================================================================
   */
  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDe0qiPRNtQ5GwPc-8p6UE2GCegZqwg-4I",
    authDomain: "filenest-uq.firebaseapp.com",
    projectId: "filenest-uq",
    storageBucket: "filenest-uq.firebasestorage.app",
    messagingSenderId: "525139641586",
    appId: "1:525139641586:web:bf1a1ad7a9c34327e6bc6b",
    measurementId: "G-D4R3XCN9HW"
  };

  // Optional: where approved beta testers can grab the beta APK
  const BETA_COLLECTION = "beta_registrations";
  const DEMO_USER_KEY = "filenestBetaDemoUser";
  const DEMO_APPS_KEY = "filenestBetaDemoApps";
  const ADMIN_EMAIL = "heybhaveshrohilla@gmail.com";

  // Client-side rate limiting & caching
  const RATE_LIMIT_KEY = "filenestBetaRateLimit";
  const RATE_LIMIT_MAX_REQUESTS = 15;
  const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
  const CACHE_KEY_PREFIX = "filenestBetaCache_";
  const CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

  // Client-side screenshot compression targets
  const MAX_IMAGE_DIM = 1280; // px on longest edge
  const TARGET_MAX_BYTES = 180 * 1024; // ~180 KB (keeps text readable & fits easily inside Firestore 1MB doc limit)

  const isConfigured =
    Boolean(FIREBASE_CONFIG.apiKey) &&
    !FIREBASE_CONFIG.apiKey.startsWith("REPLACE_WITH_") &&
    Boolean(FIREBASE_CONFIG.projectId) &&
    !FIREBASE_CONFIG.projectId.startsWith("REPLACE_WITH_");

  const STATE = {
    mode: isConfigured ? "firebase" : "demo",
    auth: null,
    db: null,
    user: null,
    application: null,
    isEditing: false,
    compressedImage: null // { dataUrl, originalBytes, compressedBytes, width, height, mimeType, fileName }
  };

  const STATUS_META = {
    pending: {
      label: "Submitted",
      icon: "schedule",
      title: "Application Received",
      desc: "Thanks for registering! Your device info and screenshot are in the review queue."
    },
    under_review: {
      label: "Under Review",
      icon: "manage_search",
      title: "Reviewing Your Device",
      desc: "We are verifying your Android device specs and screenshot for the next beta wave."
    },
    approved: {
      label: "Approved",
      icon: "verified",
      title: "You're In! Beta Approved",
      desc: "Your device has been approved for the Filenest Android beta program."
    },
    needs_info: {
      label: "Needs Info",
      icon: "feedback",
      title: "More Information Needed",
      desc: "Please review the note below, update your device details or screenshot, and resubmit."
    },
    rejected: {
      label: "Not Selected",
      icon: "info",
      title: "Not Selected This Wave",
      desc: "We could not include this device in the current beta batch. You can check back for future waves."
    },
    blocked: {
      label: "Blocked",
      icon: "block",
      title: "Access Blocked",
      desc: "Your beta registration has been blocked by the administrator. You cannot edit or resubmit this application."
    }
  };

  const ROLE_LABELS = {
    beta: "Beta Tester",
    pro: "Pro",
    developer: "Developer",
    contributor: "Contributor"
  };

  const SKILL_LABELS = {
    beginner: "Everyday User",
    intermediate: "Power User (APKs & settings)",
    advanced: "Advanced (ADB, logs, bug reports)",
    expert: "Android Developer / ROM Modder"
  };

  const $ = (id) => document.getElementById(id);

  function notify(msg, type = "info") {
    if (window.FilenestCore && typeof window.FilenestCore.toast === "function") {
      window.FilenestCore.toast(msg, type);
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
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

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[ch]);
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

  /* -------------------------------------------------------------------------- */
  /* Rate Limiting (15 req / hour) & Result Cache (2 hour expiry)               */
  /* -------------------------------------------------------------------------- */
  function pruneRateLimitTimestamps() {
    const now = Date.now();
    const list = readJson(RATE_LIMIT_KEY, []);
    const valid = Array.isArray(list)
      ? list.filter((ts) => typeof ts === "number" && now - ts < RATE_LIMIT_WINDOW_MS)
      : [];
    writeJson(RATE_LIMIT_KEY, valid);
    return valid;
  }

  function checkAndRecordRequest() {
    const valid = pruneRateLimitTimestamps();
    if (valid.length >= RATE_LIMIT_MAX_REQUESTS) {
      const oldest = Math.min(...valid);
      const waitMin = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (Date.now() - oldest)) / 60000));
      const err = new Error(`Rate limit reached (${RATE_LIMIT_MAX_REQUESTS} requests/hour). Please try again in ~${waitMin} min.`);
      err.code = "rate-limit";
      throw err;
    }
    valid.push(Date.now());
    writeJson(RATE_LIMIT_KEY, valid);
  }

  function getCachedApplication(uid) {
    const entry = readJson(`${CACHE_KEY_PREFIX}${uid}`, null);
    if (!entry || typeof entry.expiresAt !== "number") return { hit: false, data: null };
    if (Date.now() > entry.expiresAt) {
      try { localStorage.removeItem(`${CACHE_KEY_PREFIX}${uid}`); } catch {}
      return { hit: false, data: null };
    }
    return { hit: true, data: entry.data ?? null };
  }

  function setCachedApplication(uid, data) {
    writeJson(`${CACHE_KEY_PREFIX}${uid}`, {
      data: data ?? null,
      cachedAt: Date.now(),
      expiresAt: Date.now() + CACHE_TTL_MS
    });
  }

  function clearCachedApplication(uid) {
    if (!uid) return;
    try { localStorage.removeItem(`${CACHE_KEY_PREFIX}${uid}`); } catch {}
  }

  /* -------------------------------------------------------------------------- */
  /* Image Compression (Canvas -> WebP/JPEG iteratively under TARGET_MAX_BYTES) */
  /* -------------------------------------------------------------------------- */
  function estimateDataUrlBytes(dataUrl) {
    const base64 = dataUrl.split(",")[1] || "";
    const padding = (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read the selected image file."));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("This image format could not be decoded. Please use PNG, JPG, or WebP."));
        img.onload = () => resolve(img);
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function canvasSupportsWebP(canvas) {
    try {
      return canvas.toDataURL("image/webp", 0.8).startsWith("data:image/webp");
    } catch {
      return false;
    }
  }

  async function compressScreenshot(file) {
    if (!file || !file.type.startsWith("image/")) {
      throw new Error("Please select a valid image file (PNG, JPG, or WebP).");
    }
    if (file.size > 25 * 1024 * 1024) {
      throw new Error("Image is too large (max 25 MB before compression).");
    }

    const img = await loadImageFromFile(file);
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const mimeType = canvasSupportsWebP(canvas) ? "image/webp" : "image/jpeg";

    // Start within MAX_IMAGE_DIM and scale down further only if needed
    let scale = Math.min(1, MAX_IMAGE_DIM / Math.max(origW, origH));
    let width = Math.max(1, Math.round(origW * scale));
    let height = Math.max(1, Math.round(origH * scale));

    const drawScaled = (w, h) => {
      canvas.width = w;
      canvas.height = h;
      // Paint white backing in case screenshot has transparency
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, w, h);
    };

    const qualities = [0.82, 0.72, 0.62, 0.52, 0.42];
    let bestDataUrl = "";
    let bestBytes = Infinity;

    for (let attempt = 0; attempt < 3; attempt++) {
      drawScaled(width, height);
      for (const q of qualities) {
        const dataUrl = canvas.toDataURL(mimeType, q);
        const bytes = estimateDataUrlBytes(dataUrl);
        if (bytes < bestBytes) {
          bestBytes = bytes;
          bestDataUrl = dataUrl;
        }
        if (bytes <= TARGET_MAX_BYTES) {
          return {
            dataUrl,
            originalBytes: file.size,
            compressedBytes: bytes,
            width,
            height,
            mimeType,
            fileName: file.name
          };
        }
      }
      // Still above target — reduce dimensions by 20% and retry
      width = Math.max(320, Math.round(width * 0.8));
      height = Math.max(320, Math.round(height * 0.8));
    }

    return {
      dataUrl: bestDataUrl,
      originalBytes: file.size,
      compressedBytes: bestBytes,
      width,
      height,
      mimeType,
      fileName: file.name
    };
  }

  /* -------------------------------------------------------------------------- */
  /* Firebase Initialization                                                    */
  /* -------------------------------------------------------------------------- */
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        resolve();
        return;
      }
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function initFirebase() {
    if (STATE.mode !== "firebase") return;
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js");
    await loadScript("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js");

    if (!window.firebase.apps.length) {
      window.firebase.initializeApp(FIREBASE_CONFIG);
    }
    STATE.auth = window.firebase.auth();
    STATE.db = window.firebase.firestore();
  }

  /* -------------------------------------------------------------------------- */
  /* Data Layer (Firebase Firestore OR Demo localStorage)                       */
  /* -------------------------------------------------------------------------- */
  async function loadUserApplication(uid, options = {}) {
    const { forceRefresh = false } = options;

    if (!forceRefresh) {
      const cached = getCachedApplication(uid);
      if (cached.hit) return cached.data;
    }

    if (STATE.mode === "demo") {
      const apps = readJson(DEMO_APPS_KEY, {});
      const data = apps[uid] || null;
      setCachedApplication(uid, data);
      return data;
    }

    checkAndRecordRequest();
    const snap = await STATE.db.collection(BETA_COLLECTION).doc(uid).get();
    const data = snap.exists ? snap.data() : null;
    setCachedApplication(uid, data);
    return data;
  }

  async function saveUserApplication(uid, payload) {
    if (STATE.mode === "demo") {
      const apps = readJson(DEMO_APPS_KEY, {});
      apps[uid] = payload;
      writeJson(DEMO_APPS_KEY, apps);
      setCachedApplication(uid, payload);
      return payload;
    }

    checkAndRecordRequest();
    await STATE.db.collection(BETA_COLLECTION).doc(uid).set(payload, { merge: false });
    setCachedApplication(uid, payload);
    return payload;
  }

  async function signInWithGoogle() {
    const btn = $("googleSignInBtn");
    if (btn) btn.disabled = true;
    try {
      if (STATE.mode === "demo") {
        const demoUser = {
          uid: "demo-user-001",
          displayName: "Demo Tester",
          email: "tester@example.com",
          photoURL: ""
        };
        writeJson(DEMO_USER_KEY, demoUser);
        STATE.user = demoUser;
        STATE.application = await loadUserApplication(demoUser.uid);
        STATE.isEditing = false;
        render();
        notify("Signed in (Preview / Demo Mode).", "info");
        return;
      }

      const provider = new window.firebase.auth.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      try {
        await STATE.auth.signInWithPopup(provider);
      } catch (err) {
        if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) {
          await STATE.auth.signInWithRedirect(provider);
          return;
        }
        throw err;
      }
    } catch (err) {
      console.error(err);
      notify(err.message || "Google Sign-In failed. Please try again.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function signOut() {
    try {
      if (STATE.mode === "demo") {
        localStorage.removeItem(DEMO_USER_KEY);
      } else if (STATE.auth) {
        await STATE.auth.signOut();
      }
      STATE.user = null;
      STATE.application = null;
      STATE.isEditing = false;
      STATE.compressedImage = null;
      setVisible("betaAdminLink", false);
      render();
      notify("Signed out.", "info");
    } catch (err) {
      notify(err.message || "Could not sign out.", "error");
    }
  }

  /* -------------------------------------------------------------------------- */
  /* UI Rendering                                                               */
  /* -------------------------------------------------------------------------- */
  function setVisible(id, show) {
    const el = $(id);
    if (el) el.hidden = !show;
  }

  function showFormError(msg) {
    const el = $("betaFormError");
    if (!el) return;
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.hidden = false;
      el.textContent = msg;
    }
  }

  function renderAccountBar() {
    const user = STATE.user;
    if (!user) return;
    const avatar = $("betaAvatar");
    const nameEl = $("betaAccountName");
    const emailEl = $("betaAccountEmail");
    if (nameEl) nameEl.textContent = user.displayName || "Google User";
    if (emailEl) emailEl.textContent = user.email || "";
    const isAdminUser = (user.email || "").toLowerCase() === ADMIN_EMAIL;
    setVisible("betaAdminLink", isAdminUser);
    if (avatar) {
      if (user.photoURL) {
        avatar.innerHTML = `<img src="${escapeHtml(user.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
      } else {
        const initial = (user.displayName || user.email || "U").trim().charAt(0).toUpperCase();
        avatar.textContent = initial;
      }
    }
  }

  function renderCompressionPreview() {
    const dropzone = $("betaDropzone");
    const preview = $("betaUploadPreview");
    const img = $("betaPreviewThumb");
    const stats = $("betaPreviewStats");

    const data = STATE.compressedImage;
    if (!data) {
      if (dropzone) dropzone.hidden = false;
      if (preview) preview.hidden = true;
      return;
    }

    if (dropzone) dropzone.hidden = true;
    if (preview) preview.hidden = false;
    if (img) img.src = data.dataUrl;

    if (stats) {
      stats.innerHTML = `<strong>${escapeHtml(data.fileName || "device-info-screenshot")}</strong><br>Ready to submit`;
    }
  }

  function populateFormFromApplication(app) {
    if (!app) return;
    $("deviceBrand").value = app.deviceBrand || "";
    $("deviceModel").value = app.deviceModel || "";
    $("androidVersion").value = app.androidVersion || "";
    $("deviceRamStorage").value = app.deviceRamStorage || "";
    $("deviceNotes").value = app.deviceNotes || "";
    $("developerRole").value = app.developerRole || "";
    $("agreeTerms").checked = true;

    const devRadio = document.querySelector(`input[name="isDeveloper"][value="${app.isDeveloper ? "yes" : "no"}"]`);
    if (devRadio) devRadio.checked = true;
    toggleDeveloperRoleField();

    const skillRadio = document.querySelector(`input[name="androidSkill"][value="${app.androidSkill || "beginner"}"]`);
    if (skillRadio) skillRadio.checked = true;

    if (app.screenshotDataUrl) {
      STATE.compressedImage = {
        dataUrl: app.screenshotDataUrl,
        originalBytes: app.screenshotOriginalBytes || app.screenshotCompressedBytes || 0,
        compressedBytes: app.screenshotCompressedBytes || estimateDataUrlBytes(app.screenshotDataUrl),
        width: app.screenshotWidth || 0,
        height: app.screenshotHeight || 0,
        mimeType: app.screenshotMimeType || "image/webp",
        fileName: app.screenshotFileName || "device-info-screenshot"
      };
      renderCompressionPreview();
    }
  }

  function toggleDeveloperRoleField() {
    const checked = document.querySelector('input[name="isDeveloper"]:checked');
    const isDev = checked && checked.value === "yes";
    setVisible("developerRoleWrap", Boolean(isDev));
  }

  function renderStatusView() {
    const app = STATE.application;
    if (!app) return;

    const status = STATUS_META[app.status] ? app.status : "pending";
    const meta = STATUS_META[status];

    const pill = $("betaStatusPill");
    if (pill) {
      pill.className = `beta-status-pill is-${status}`;
      pill.innerHTML = `<span class="material-symbols-rounded" aria-hidden="true" style="font-size:16px;">${meta.icon}</span> ${escapeHtml(meta.label)}`;
    }

    $("betaStatusTitle").textContent = meta.title;
    $("betaStatusDesc").textContent = meta.desc;

    // Build 3-step timeline
    const step1 = $("stageSubmitted");
    const step2 = $("stageReview");
    const step3 = $("stageDecision");

    [step1, step2, step3].forEach((el) => el.classList.remove("is-done", "is-active", "is-warn"));

    step1.classList.add("is-done");
    if (status === "pending") {
      step2.classList.add("is-active");
    } else if (status === "under_review") {
      step2.classList.add("is-active");
    } else if (status === "approved") {
      step2.classList.add("is-done");
      step3.classList.add("is-done");
      $("stageDecisionTitle").textContent = "Approved";
      $("stageDecisionDesc").textContent = "Welcome aboard! Download the beta build below.";
    } else if (status === "needs_info") {
      step2.classList.add("is-warn");
      step3.classList.add("is-warn");
      $("stageDecisionTitle").textContent = "Needs Info";
      $("stageDecisionDesc").textContent = "Update your details or screenshot and resubmit.";
    } else if (status === "rejected") {
      step2.classList.add("is-done");
      step3.classList.add("is-warn");
      $("stageDecisionTitle").textContent = "Not Selected";
      $("stageDecisionDesc").textContent = "Thank you for applying. Check back next wave.";
    } else if (status === "blocked") {
      step2.classList.add("is-warn");
      step3.classList.add("is-warn");
      $("stageDecisionTitle").textContent = "Blocked";
      $("stageDecisionDesc").textContent = "This account is blocked from participating in the beta.";
    }

    if (status === "pending" || status === "under_review") {
      $("stageDecisionTitle").textContent = "Decision";
      $("stageDecisionDesc").textContent = "You will see your approval status right here.";
    }

    // Admin note
    const noteWrap = $("betaAdminNote");
    if (app.adminNote && String(app.adminNote).trim()) {
      noteWrap.hidden = false;
      $("betaAdminNoteText").textContent = app.adminNote;
    } else {
      noteWrap.hidden = true;
    }

    // Approved CTA
    setVisible("betaApprovedCta", status === "approved");

    // Edit button allowed while pending or needs_info
    const canEdit = status === "pending" || status === "needs_info";
    setVisible("betaEditBtn", canEdit);

    // Summary details
    const devText = app.isDeveloper
      ? `Yes${app.developerRole ? ` (${app.developerRole})` : ""}`
      : "No";
    const summaryGrid = $("betaSummaryGrid");
    const roleLabel = ROLE_LABELS[app.betaRole || "beta"] || app.betaRole;
    summaryGrid.innerHTML = `
      <div class="beta-kv"><span>Assigned Role</span><strong>${escapeHtml(roleLabel)}</strong></div>
      <div class="beta-kv"><span>Device</span><strong>${escapeHtml(`${app.deviceBrand || ""} ${app.deviceModel || ""}`.trim() || "—")}</strong></div>
      <div class="beta-kv"><span>Android Version</span><strong>${escapeHtml(app.androidVersion || "—")}</strong></div>
      <div class="beta-kv"><span>RAM / Storage</span><strong>${escapeHtml(app.deviceRamStorage || "Not specified")}</strong></div>
      <div class="beta-kv"><span>Developer</span><strong>${escapeHtml(devText)}</strong></div>
      <div class="beta-kv"><span>Android Knowledge</span><strong>${escapeHtml(SKILL_LABELS[app.androidSkill] || app.androidSkill || "—")}</strong></div>
      <div class="beta-kv"><span>Last Updated</span><strong>${escapeHtml(formatDate(app.updatedAt || app.submittedAt))}</strong></div>
    `;

    // Screenshot preview in status card
    const shotWrap = $("betaStatusScreenshotWrap");
    const shotImg = $("betaStatusScreenshot");
    const shotMeta = $("betaStatusScreenshotMeta");
    if (app.screenshotDataUrl) {
      shotWrap.hidden = false;
      shotImg.src = app.screenshotDataUrl;
      shotMeta.textContent = app.screenshotFileName || "Uploaded screenshot";
    } else {
      shotWrap.hidden = true;
    }

    // Demo controls
    const demoBar = $("betaDemoControls");
    if (demoBar) {
      demoBar.hidden = STATE.mode !== "demo";
      demoBar.querySelectorAll("[data-demo-status]").forEach((btn) => {
        btn.classList.toggle("is-active", btn.dataset.demoStatus === status);
      });
    }
  }

  function render() {
    setVisible("betaDemoBanner", STATE.mode === "demo");
    setVisible("betaLoadingView", false);

    if (!STATE.user) {
      setVisible("betaAdminLink", false);
      setVisible("betaAuthView", true);
      setVisible("betaAccountBar", false);
      setVisible("betaFormView", false);
      setVisible("betaStatusView", false);
      return;
    }

    setVisible("betaAuthView", false);
    setVisible("betaAccountBar", true);
    renderAccountBar();

    if (STATE.application && !STATE.isEditing) {
      setVisible("betaFormView", false);
      setVisible("betaStatusView", true);
      renderStatusView();
    } else {
      setVisible("betaFormView", true);
      setVisible("betaStatusView", false);
      setVisible("betaCancelEditBtn", Boolean(STATE.application));
      $("betaSubmitBtnLabel").textContent = STATE.application ? "Update & Resubmit" : "Submit Beta Registration";
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Image Lightbox                                                             */
  /* -------------------------------------------------------------------------- */
  function openImageModal(src, title) {
    if (!src || document.getElementById("betaImgModal")) return;
    const overlay = document.createElement("div");
    overlay.id = "betaImgModal";
    overlay.className = "fn-modal-backdrop";
    overlay.innerHTML = `
      <div class="fn-modal" role="dialog" aria-modal="true" style="width:min(680px, 100%);text-align:center;">
        <h3 style="margin:0 0 12px;">${escapeHtml(title || "Device Info Screenshot")}</h3>
        <img src="${escapeHtml(src)}" alt="Device Info Screenshot" style="max-width:100%;max-height:70vh;border-radius:10px;border:1px solid var(--line);object-fit:contain;background:#000;">
        <div class="fn-modal-actions" style="margin-top:14px;">
          <button type="button" class="btn btn-secondary" data-close>Close</button>
        </div>
      </div>
    `;
    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    overlay.querySelector("[data-close]").addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  /* -------------------------------------------------------------------------- */
  /* Event Handlers                                                             */
  /* -------------------------------------------------------------------------- */
  async function handleFileSelected(file) {
    if (!file) return;
    showFormError("");
    setVisible("betaCompressingBox", true);
    setVisible("betaDropzone", false);
    setVisible("betaUploadPreview", false);

    try {
      const result = await compressScreenshot(file);
      STATE.compressedImage = result;
      renderCompressionPreview();
      notify("Screenshot attached.", "success");
    } catch (err) {
      STATE.compressedImage = null;
      renderCompressionPreview();
      showFormError(err.message || "Could not process this image.");
    } finally {
      setVisible("betaCompressingBox", false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    showFormError("");

    const deviceBrand = $("deviceBrand").value.trim();
    const deviceModel = $("deviceModel").value.trim();
    const androidVersion = $("androidVersion").value.trim();
    const deviceRamStorage = $("deviceRamStorage").value.trim();
    const deviceNotes = $("deviceNotes").value.trim();
    const devRadio = document.querySelector('input[name="isDeveloper"]:checked');
    const skillRadio = document.querySelector('input[name="androidSkill"]:checked');
    const developerRole = $("developerRole").value.trim();
    const agreeTerms = $("agreeTerms").checked;

    if (!deviceBrand) return showFormError("Please enter your device manufacturer / brand.");
    if (!deviceModel) return showFormError("Please enter your device model name.");
    if (!androidVersion) return showFormError("Please select your Android version.");
    if (!devRadio) return showFormError("Please let us know if you are a developer.");
    if (!skillRadio) return showFormError("Please select how well you know Android.");
    if (!STATE.compressedImage || !STATE.compressedImage.dataUrl) {
      return showFormError("Please upload a screenshot of your device info (About Phone).");
    }
    if (!agreeTerms) return showFormError("Please accept the Beta Testing Terms before submitting.");

    const nowIso = new Date().toISOString();
    const existing = STATE.application;
    const isDeveloper = devRadio.value === "yes";

    const payload = {
      uid: STATE.user.uid,
      displayName: STATE.user.displayName || "",
      email: STATE.user.email || "",
      photoURL: STATE.user.photoURL || "",
      deviceBrand,
      deviceModel,
      androidVersion,
      deviceRamStorage,
      deviceNotes,
      isDeveloper,
      developerRole: isDeveloper ? developerRole : "",
      androidSkill: skillRadio.value,
      screenshotDataUrl: STATE.compressedImage.dataUrl,
      screenshotFileName: STATE.compressedImage.fileName || "device-info-screenshot",
      screenshotMimeType: STATE.compressedImage.mimeType || "image/webp",
      screenshotWidth: STATE.compressedImage.width || 0,
      screenshotHeight: STATE.compressedImage.height || 0,
      screenshotOriginalBytes: STATE.compressedImage.originalBytes || 0,
      screenshotCompressedBytes: STATE.compressedImage.compressedBytes || 0,
      status: "pending",
      betaRole: existing && existing.betaRole ? existing.betaRole : "beta",
      adminNote: existing && existing.status === "needs_info" ? "" : (existing ? existing.adminNote || "" : ""),
      submittedAt: existing && existing.submittedAt ? existing.submittedAt : nowIso,
      updatedAt: nowIso
    };

    const submitBtn = $("betaSubmitBtn");
    submitBtn.disabled = true;
    try {
      await saveUserApplication(STATE.user.uid, payload);
      STATE.application = payload;
      STATE.isEditing = false;
      render();
      notify("Registration submitted! You can track your status here.", "success");
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      console.error(err);
      showFormError(err.message || "Failed to submit registration. Please try again.");
    } finally {
      submitBtn.disabled = false;
    }
  }

  function wireEvents() {
    $("googleSignInBtn")?.addEventListener("click", signInWithGoogle);
    $("betaSignOutBtn")?.addEventListener("click", signOut);
    $("betaForm")?.addEventListener("submit", handleSubmit);

    document.querySelectorAll('input[name="isDeveloper"]').forEach((el) => {
      el.addEventListener("change", toggleDeveloperRoleField);
    });

    const fileInput = $("screenshotInput");
    const dropzone = $("betaDropzone");

    fileInput?.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      handleFileSelected(file);
    });

    if (dropzone) {
      ["dragenter", "dragover"].forEach((evt) => {
        dropzone.addEventListener(evt, (e) => {
          e.preventDefault();
          dropzone.classList.add("is-dragover");
        });
      });
      ["dragleave", "drop"].forEach((evt) => {
        dropzone.addEventListener(evt, (e) => {
          e.preventDefault();
          dropzone.classList.remove("is-dragover");
        });
      });
      dropzone.addEventListener("drop", (e) => {
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) handleFileSelected(file);
      });
    }

    $("betaReplaceScreenshotBtn")?.addEventListener("click", () => {
      fileInput.value = "";
      fileInput.click();
    });

    $("betaRemoveScreenshotBtn")?.addEventListener("click", () => {
      STATE.compressedImage = null;
      fileInput.value = "";
      renderCompressionPreview();
    });

    $("betaPreviewThumb")?.addEventListener("click", () => {
      if (STATE.compressedImage) {
        openImageModal(STATE.compressedImage.dataUrl, "Device Info Screenshot");
      }
    });

    $("betaStatusScreenshot")?.addEventListener("click", () => {
      if (STATE.application?.screenshotDataUrl) {
        openImageModal(STATE.application.screenshotDataUrl, "Submitted Device Info Screenshot");
      }
    });

    $("betaEditBtn")?.addEventListener("click", () => {
      if (!STATE.application) return;
      STATE.isEditing = true;
      populateFormFromApplication(STATE.application);
      render();
    });

    $("betaCancelEditBtn")?.addEventListener("click", () => {
      STATE.isEditing = false;
      showFormError("");
      render();
    });

    // Demo status switcher (only visible when FIREBASE_CONFIG is not set)
    document.querySelectorAll("[data-demo-status]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (STATE.mode !== "demo" || !STATE.application) return;
        const nextStatus = btn.dataset.demoStatus;
        const sampleNotes = {
          pending: "",
          under_review: "Checking your Android version and screenshot clarity.",
          approved: "Approved for Beta Wave 3! Install the latest APK and report any bugs in the app.",
          needs_info: "Screenshot was cropped — please upload the full About Phone page showing model and Android version.",
          rejected: "We already have plenty of testers on this exact device model for this wave."
        };
        STATE.application = {
          ...STATE.application,
          status: nextStatus,
          adminNote: sampleNotes[nextStatus] ?? "",
          updatedAt: new Date().toISOString()
        };
        await saveUserApplication(STATE.user.uid, STATE.application);
        renderStatusView();
      });
    });

    $("betaRefreshStatusBtn")?.addEventListener("click", async () => {
      if (!STATE.user) return;
      try {
        STATE.application = await loadUserApplication(STATE.user.uid, { forceRefresh: true });
        render();
        notify("Status refreshed.", "info");
      } catch (err) {
        notify(err.message || "Could not refresh status.", "error");
      }
    });
  }

  /* -------------------------------------------------------------------------- */
  /* Bootstrap                                                                  */
  /* -------------------------------------------------------------------------- */
  document.addEventListener("DOMContentLoaded", async () => {
    if (window.FilenestCore) {
      window.FilenestCore.initShell({ showFab: false });
    }
    wireEvents();

    if (STATE.mode === "demo") {
      const savedUser = readJson(DEMO_USER_KEY, null);
      if (savedUser) {
        STATE.user = savedUser;
        STATE.application = await loadUserApplication(savedUser.uid);
      }
      render();
      return;
    }

    try {
      await initFirebase();
      STATE.auth.onAuthStateChanged(async (user) => {
        STATE.user = user || null;
        if (user) {
          try {
            STATE.application = await loadUserApplication(user.uid);
          } catch (err) {
            console.error("Failed to fetch beta application:", err);
            notify("Could not load your registration status.", "error");
          }
        } else {
          STATE.application = null;
        }
        render();
      });
    } catch (err) {
      console.error("Firebase init failed:", err);
      setVisible("betaLoadingView", false);
      notify("Failed to initialize authentication service.", "error");
      render();
    }
  });
})();
