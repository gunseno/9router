import { createRequire } from "module";
import pkg from "../../../../package.json";
import { UPDATER_CONFIG } from "@/shared/constants/config";

const require = createRequire(import.meta.url);
const {
  compareVersions,
  fetchLatestGithubRelease,
} = require("@/lib/updater/githubRelease");

const VERSION_CACHE_TTL_MS = 3600000; // cache GitHub latest release lookup for 1h
let versionCache = { value: null, fetchedAt: 0 };

async function getLatestReleaseCached() {
  if (versionCache.value && Date.now() - versionCache.fetchedAt < VERSION_CACHE_TTL_MS) {
    return versionCache.value;
  }
  try {
    const release = await fetchLatestGithubRelease({
      owner: UPDATER_CONFIG.githubOwner,
      repo: UPDATER_CONFIG.githubRepo,
      timeoutMs: 4000,
    });
    if (release) {
      versionCache = { value: release, fetchedAt: Date.now() };
      return release;
    }
  } catch {
    // Non-fatal: dashboard version check stays quiet when offline or rate-limited
  }
  return versionCache.value || null;
}

export async function GET() {
  const release = await getLatestReleaseCached();
  const currentVersion = pkg.version;
  const latestVersion = release?.version || null;
  const hasUpdate = latestVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;
  const tarballUrl = release?.tarballAsset?.url || null;

  return Response.json({
    currentVersion,
    latestVersion,
    hasUpdate,
    releaseUrl: release?.releaseUrl || UPDATER_CONFIG.releasesUrl,
    tarballUrl,
    checksumUrl: release?.checksumAsset?.url || null,
    installCmd: tarballUrl ? `npm i -g "${tarballUrl}"` : UPDATER_CONFIG.releasesUrl,
  });
}
