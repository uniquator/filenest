(function () {
  "use strict";

  const REPO = "uniquator/filenest-android";
  const API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=15`;
  const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
  const CACHE_KEY = `filenestGithubReleasesCache_${REPO.replace(/[^a-z0-9]/gi, "_")}`;
  const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

  function pickApkAsset(release) {
    const assets = Array.isArray(release && release.assets) ? release.assets : [];
    const apk = assets.find((a) => a && typeof a.name === "string" && a.name.toLowerCase().endsWith(".apk"));
    return apk || null;
  }

  function normalizeRelease(release) {
    if (!release) return null;
    const apk = pickApkAsset(release);
    return {
      id: release.id,
      tag: release.tag_name || release.name || "Latest",
      name: release.name || release.tag_name || "Release",
      body: release.body || "",
      prerelease: Boolean(release.prerelease),
      publishedAt: release.published_at || release.created_at || "",
      htmlUrl: release.html_url || RELEASES_PAGE,
      apkUrl: apk ? apk.browser_download_url : (release.html_url || RELEASES_PAGE),
      apkName: apk ? apk.name : "",
      apkSize: apk ? apk.size : 0
    };
  }

  function readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.expiresAt !== "number" || Date.now() > parsed.expiresAt) return null;
      if (!parsed.data || parsed.data.repo !== REPO) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  function writeCache(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        data,
        expiresAt: Date.now() + CACHE_TTL_MS
      }));
    } catch {}
  }

  async function fetchReleases({ force = false } = {}) {
    if (!force) {
      const cached = readCache();
      if (cached) return cached;
    }

    const res = await fetch(API_URL, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store"
    });
    if (!res.ok) {
      throw new Error(`GitHub API responded with ${res.status}`);
    }
    const list = await res.json();
    const published = Array.isArray(list) ? list.filter((r) => r && !r.draft) : [];

    const isBetaRelease = (r) => Boolean(r.prerelease) || /\b(beta|alpha|rc|pre)\b/i.test(r.tag_name || "");
    const stableRaw = published.find((r) => !isBetaRelease(r)) || null;
    const betaRaw = published.find((r) => isBetaRelease(r)) || null;

    const result = {
      repo: REPO,
      releasesPage: RELEASES_PAGE,
      stable: normalizeRelease(stableRaw),
      beta: normalizeRelease(betaRaw)
    };
    writeCache(result);
    return result;
  }

  window.FilenestReleases = {
    REPO,
    RELEASES_PAGE,
    fetchReleases
  };
})();
