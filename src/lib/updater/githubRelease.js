// Shared GitHub Release updater for gunseno/9router.
// Used by standalone updater (src/lib/updater/updater.js), CLI (cli/cli.js),
// Next.js version check API (src/app/api/version/route.js), and tests.

const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const crypto = require("crypto");
const { execSync, spawnSync } = require("child_process");

const DEFAULT_GITHUB_OWNER = "gunseno";
const DEFAULT_GITHUB_REPO = "9router";
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15000;
const STALE_PKG_STAGING_RE = /^\.9router-[A-Za-z0-9._-]+$/;
const STALE_BIN_STAGING_RE = /^\.9router(?:\.(?:cmd|ps1))?-[A-Za-z0-9._-]+$/;

function getDataDir() {
  if (process.env.DATA_DIR) return process.env.DATA_DIR;
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "9router");
  }
  return path.join(os.homedir(), ".9router");
}

function normalizeVersion(version) {
  return String(version || "").trim().replace(/^v/i, "");
}

function compareVersions(a, b) {
  const clean = (v) => normalizeVersion(v).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function isTrustedGithubUrl(urlStr, { owner = DEFAULT_GITHUB_OWNER, repo = DEFAULT_GITHUB_REPO, requireRepoPrefix = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || ""));
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;

  const host = parsed.hostname.toLowerCase();
  const isGithubHost =
    host === "github.com" ||
    host === "api.github.com" ||
    host.endsWith(".githubusercontent.com");
  if (!isGithubHost) return false;

  if (!requireRepoPrefix) return true;

  if (host === "api.github.com") {
    return parsed.pathname.startsWith(`/repos/${owner}/${repo}/`);
  }
  if (host === "github.com") {
    return parsed.pathname.startsWith(`/${owner}/${repo}/releases/`);
  }
  return false;
}

function requestWithRedirects(urlStr, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    httpsImpl = https,
    owner = DEFAULT_GITHUB_OWNER,
    repo = DEFAULT_GITHUB_REPO,
    requireRepoPrefix = false,
    headers = {},
    responseType = "text", // "text" | "stream"
    destPath = null,
  } = options;

  return new Promise((resolve, reject) => {
    const doRequest = (currentUrl, redirectsLeft, mustMatchRepoPrefix) => {
      if (!isTrustedGithubUrl(currentUrl, { owner, repo, requireRepoPrefix: mustMatchRepoPrefix })) {
        reject(new Error(`Untrusted GitHub URL rejected: ${currentUrl}`));
        return;
      }

      const req = httpsImpl.get(
        currentUrl,
        {
          timeout: timeoutMs,
          headers: {
            "User-Agent": "9router-updater",
            ...headers,
          },
        },
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              reject(new Error(`Too many redirects while fetching ${urlStr}`));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(res.headers.location, currentUrl).toString();
            } catch {
              reject(new Error(`Invalid redirect location: ${res.headers.location}`));
              return;
            }
            doRequest(nextUrl, redirectsLeft - 1, false);
            return;
          }

          if (status < 200 || status >= 300) {
            let errBody = "";
            res.on("data", (chunk) => {
              if (errBody.length < 512) errBody += chunk.toString();
            });
            res.on("end", () => {
              const err = new Error(`HTTP ${status} for ${currentUrl}${errBody ? `: ${errBody.slice(0, 200)}` : ""}`);
              err.statusCode = status;
              reject(err);
            });
            return;
          }

          if (responseType === "stream" && destPath) {
            const dir = path.dirname(destPath);
            fs.mkdirSync(dir, { recursive: true });
            const tempDest = `${destPath}.part-${process.pid}-${Date.now()}`;
            const fileStream = fs.createWriteStream(tempDest);
            let settled = false;
            const fail = (err) => {
              if (settled) return;
              settled = true;
              try { fileStream.destroy(); } catch {}
              try { fs.rmSync(tempDest, { force: true }); } catch {}
              reject(err);
            };
            res.on("error", fail);
            fileStream.on("error", fail);
            fileStream.on("finish", () => {
              if (settled) return;
              settled = true;
              try {
                fs.renameSync(tempDest, destPath);
                resolve(destPath);
              } catch (err) {
                try { fs.rmSync(tempDest, { force: true }); } catch {}
                reject(err);
              }
            });
            res.pipe(fileStream);
            return;
          }

          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          res.on("error", reject);
        }
      );

      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy(new Error(`Request timeout (${timeoutMs}ms) for ${currentUrl}`));
      });
    };

    doRequest(urlStr, maxRedirects, requireRepoPrefix);
  });
}

function selectReleaseAssets(releaseData, { owner = DEFAULT_GITHUB_OWNER, repo = DEFAULT_GITHUB_REPO } = {}) {
  if (!releaseData || typeof releaseData !== "object") {
    throw new Error("Invalid GitHub release payload");
  }
  if (releaseData.draft || releaseData.prerelease) {
    throw new Error("Release is draft or prerelease");
  }

  const tagName = String(releaseData.tag_name || "").trim();
  const version = normalizeVersion(tagName);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid release tag version: "${tagName}"`);
  }

  const assets = Array.isArray(releaseData.assets) ? releaseData.assets : [];
  const tgzAssets = assets.filter((a) => a && typeof a.name === "string" && a.name.endsWith(".tgz"));
  if (tgzAssets.length === 0) {
    throw new Error(`Release ${tagName} does not include a .tgz package asset`);
  }

  const preferredTgzName = `9router-${version}.tgz`;
  const tarballAsset =
    tgzAssets.find((a) => a.name === preferredTgzName) ||
    tgzAssets.find((a) => a.name.startsWith("9router-")) ||
    tgzAssets[0];

  const expectedShaName = `${tarballAsset.name}.sha256`;
  const checksumAsset =
    assets.find((a) => a && a.name === expectedShaName) ||
    assets.find((a) => a && typeof a.name === "string" && a.name.endsWith(".sha256"));

  if (!checksumAsset) {
    throw new Error(`Release ${tagName} does not include a matching .sha256 asset for ${tarballAsset.name}`);
  }

  if (!isTrustedGithubUrl(tarballAsset.browser_download_url, { owner, repo, requireRepoPrefix: true })) {
    throw new Error(`Untrusted tarball download URL: ${tarballAsset.browser_download_url}`);
  }
  if (!isTrustedGithubUrl(checksumAsset.browser_download_url, { owner, repo, requireRepoPrefix: true })) {
    throw new Error(`Untrusted checksum download URL: ${checksumAsset.browser_download_url}`);
  }

  return {
    version,
    tagName,
    releaseUrl: releaseData.html_url || `https://github.com/${owner}/${repo}/releases/tag/${tagName}`,
    publishedAt: releaseData.published_at || null,
    tarballAsset: {
      name: tarballAsset.name,
      url: tarballAsset.browser_download_url,
      size: Number(tarballAsset.size) || null,
    },
    checksumAsset: {
      name: checksumAsset.name,
      url: checksumAsset.browser_download_url,
      size: Number(checksumAsset.size) || null,
    },
  };
}

async function fetchLatestGithubRelease(options = {}) {
  const {
    owner = DEFAULT_GITHUB_OWNER,
    repo = DEFAULT_GITHUB_REPO,
    timeoutMs = 5000,
    httpsImpl = https,
    apiUrl = null,
  } = options;

  const targetUrl = apiUrl || `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  let raw;
  try {
    raw = await requestWithRedirects(targetUrl, {
      timeoutMs,
      httpsImpl,
      owner,
      repo,
      requireRepoPrefix: true,
      headers: { Accept: "application/vnd.github+json" },
      responseType: "text",
    });
  } catch (err) {
    if (err && err.statusCode === 404) return null;
    throw err;
  }

  const parsed = JSON.parse(raw);
  return selectReleaseAssets(parsed, { owner, repo });
}

function parseSha256Text(content, expectedFilename) {
  const lines = String(content || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const match = line.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const fileToken = match[2] ? path.basename(match[2].trim()) : null;
    if (fileToken && expectedFilename && fileToken !== path.basename(expectedFilename)) {
      continue;
    }
    return hash;
  }

  throw new Error(`No valid SHA-256 entry found${expectedFilename ? ` for ${expectedFilename}` : ""}`);
}

function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest("hex").toLowerCase();
}

function verifyFileSha256(filePath, expectedHex) {
  const normalizedExpected = String(expectedHex || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 digest: "${expectedHex}"`);
  }
  const actual = computeFileSha256(filePath);
  const aBuf = Buffer.from(actual, "utf8");
  const bBuf = Buffer.from(normalizedExpected, "utf8");
  if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
    throw new Error(`SHA-256 mismatch for ${path.basename(filePath)}: expected ${normalizedExpected}, got ${actual}`);
  }
  return actual;
}

async function downloadAndVerifyRelease(options = {}) {
  const {
    release,
    workDir,
    logger = () => {},
    httpsImpl = https,
    timeoutMs = 60000,
    owner = DEFAULT_GITHUB_OWNER,
    repo = DEFAULT_GITHUB_REPO,
  } = options;

  if (!release || !release.tarballAsset || !release.checksumAsset) {
    throw new Error("Missing release asset metadata");
  }
  if (!workDir) {
    throw new Error("workDir is required for release download");
  }

  fs.mkdirSync(workDir, { recursive: true });
  const tgzPath = path.join(workDir, path.basename(release.tarballAsset.name));
  const sha256Path = path.join(workDir, path.basename(release.checksumAsset.name));

  logger(`[updater] fetching checksum: ${release.checksumAsset.name}`);
  const shaContent = await requestWithRedirects(release.checksumAsset.url, {
    timeoutMs,
    httpsImpl,
    owner,
    repo,
    requireRepoPrefix: true,
    responseType: "text",
  });
  fs.writeFileSync(sha256Path, shaContent, "utf8");

  const expectedHash = parseSha256Text(shaContent, release.tarballAsset.name);

  logger(`[updater] downloading package: ${release.tarballAsset.name}`);
  await requestWithRedirects(release.tarballAsset.url, {
    timeoutMs,
    httpsImpl,
    owner,
    repo,
    requireRepoPrefix: true,
    responseType: "stream",
    destPath: tgzPath,
  });

  const stat = fs.statSync(tgzPath);
  if (!stat.isFile() || stat.size === 0) {
    try { fs.rmSync(tgzPath, { force: true }); } catch {}
    throw new Error(`Downloaded release tarball is empty: ${tgzPath}`);
  }

  try {
    const actualHash = verifyFileSha256(tgzPath, expectedHash);
    logger(`[updater] sha256 verified (${actualHash.slice(0, 12)}...)`);
    return { tgzPath, sha256Path, expectedHash: actualHash };
  } catch (err) {
    try { fs.rmSync(tgzPath, { force: true }); } catch {}
    throw err;
  }
}

function resolveGlobalPackageDir({ execSyncImpl = execSync } = {}) {
  const execOpts = { encoding: "utf8", windowsHide: true, timeout: 10000 };
  const globalRoot = String(execSyncImpl("npm root -g", execOpts) || "").trim();
  if (!globalRoot) {
    throw new Error("Unable to resolve global npm root via `npm root -g`");
  }

  let prefixDir = "";
  try {
    prefixDir = String(execSyncImpl("npm prefix -g", execOpts) || "").trim();
  } catch {
    prefixDir = path.dirname(globalRoot);
  }
  if (!prefixDir) prefixDir = path.dirname(globalRoot);

  const binDir = process.platform === "win32" ? prefixDir : path.join(prefixDir, "bin");
  return {
    globalRoot,
    prefixDir,
    binDir,
    pkgDir: path.join(globalRoot, "9router"),
  };
}

function cleanStaleNpmStagingDirs(globalRoot, binDir, logger = () => {}) {
  const cleaned = [];
  const cleanDir = (dir, pattern) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!pattern.test(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        fs.rmSync(fullPath, { recursive: true, force: true });
        cleaned.push(fullPath);
      } catch (err) {
        logger(`[updater] warn: could not clean stale staging entry ${fullPath}: ${err.message}`);
      }
    }
  };

  cleanDir(globalRoot, STALE_PKG_STAGING_RE);
  cleanDir(binDir, STALE_BIN_STAGING_RE);
  if (cleaned.length > 0) {
    logger(`[updater] cleaned ${cleaned.length} stale npm staging artifact(s)`);
  }
  return cleaned;
}

function getShimFilenames() {
  return process.platform === "win32"
    ? ["9router", "9router.cmd", "9router.ps1"]
    : ["9router"];
}

function backupGlobalInstall({ pkgDir, binDir, backupDir } = {}) {
  if (!backupDir) throw new Error("backupDir is required");
  fs.mkdirSync(backupDir, { recursive: true });

  const backupPkgDir = path.join(backupDir, "pkg-9router");
  const backupBinDir = path.join(backupDir, "bin");
  let hadExisting = false;

  if (pkgDir && fs.existsSync(pkgDir)) {
    fs.cpSync(pkgDir, backupPkgDir, { recursive: true, force: true });
    hadExisting = true;
  }

  const backedUpShims = [];
  if (binDir && fs.existsSync(binDir)) {
    for (const name of getShimFilenames()) {
      const srcShim = path.join(binDir, name);
      try {
        const lstat = fs.lstatSync(srcShim);
        fs.mkdirSync(backupBinDir, { recursive: true });
        const destShim = path.join(backupBinDir, name);
        if (lstat.isSymbolicLink()) {
          backedUpShims.push({ name, type: "symlink", target: fs.readlinkSync(srcShim) });
        } else if (lstat.isFile()) {
          fs.copyFileSync(srcShim, destShim);
          backedUpShims.push({ name, type: "file" });
        }
      } catch {
        // Shim absent — skip
      }
    }
  }

  return {
    hadExisting,
    backupPkgDir,
    backupBinDir,
    backedUpShims,
  };
}

function restoreGlobalInstallBackup({ backup, pkgDir, binDir, globalRoot, logger = () => {} } = {}) {
  if (!backup) return false;
  cleanStaleNpmStagingDirs(globalRoot, binDir, logger);

  if (pkgDir) {
    try { fs.rmSync(pkgDir, { recursive: true, force: true }); } catch {}
    if (backup.hadExisting && fs.existsSync(backup.backupPkgDir)) {
      fs.mkdirSync(path.dirname(pkgDir), { recursive: true });
      fs.cpSync(backup.backupPkgDir, pkgDir, { recursive: true, force: true });
    }
  }

  if (binDir && Array.isArray(backup.backedUpShims)) {
    for (const name of getShimFilenames()) {
      try { fs.rmSync(path.join(binDir, name), { force: true }); } catch {}
    }
    for (const shim of backup.backedUpShims) {
      const destShim = path.join(binDir, shim.name);
      try {
        fs.mkdirSync(binDir, { recursive: true });
        if (shim.type === "symlink") {
          fs.symlinkSync(shim.target, destShim);
        } else {
          fs.copyFileSync(path.join(backup.backupBinDir, shim.name), destShim);
        }
      } catch (err) {
        logger(`[updater] warn: failed restoring shim ${shim.name}: ${err.message}`);
      }
    }
  }

  logger(
    backup.hadExisting
      ? `[updater] rolled back previous global 9router install`
      : `[updater] cleaned partial failed install (no prior package)`
  );
  return true;
}

function runNpmGlobalInstallCommand(tgzPath, { spawnSyncImpl = spawnSync, env = process.env } = {}) {
  const npmCliCandidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const npmCliJs = npmCliCandidates.find((candidate) => fs.existsSync(candidate));

  if (npmCliJs && spawnSyncImpl === spawnSync) {
    return spawnSyncImpl(
      process.execPath,
      [npmCliJs, "install", "-g", tgzPath, "--no-audit", "--no-fund"],
      { encoding: "utf8", windowsHide: true, env }
    );
  }

  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  return spawnSyncImpl(
    npmCmd,
    ["install", "-g", tgzPath, "--no-audit", "--no-fund"],
    {
      encoding: "utf8",
      windowsHide: true,
      shell: process.platform === "win32",
      env,
    }
  );
}

function verifyInstalledPackage({ pkgDir, binDir, expectedVersion }) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const cliJsPath = path.join(pkgDir, "cli.js");
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(`Installed package.json missing at ${pkgJsonPath}`);
  }
  if (!fs.existsSync(cliJsPath)) {
    throw new Error(`Installed cli.js missing at ${cliJsPath}`);
  }

  const installedPkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  if (expectedVersion && normalizeVersion(installedPkg.version) !== normalizeVersion(expectedVersion)) {
    throw new Error(`Installed version mismatch: expected ${expectedVersion}, got ${installedPkg.version}`);
  }

  if (binDir) {
    const binEntry = process.platform === "win32"
      ? path.join(binDir, "9router.cmd")
      : path.join(binDir, "9router");
    if (!fs.existsSync(binEntry)) {
      throw new Error(`Installed CLI binary missing at ${binEntry}`);
    }
  }

  return installedPkg;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function installVerifiedTarball(options = {}) {
  const {
    tgzPath,
    expectedVersion = null,
    execSyncImpl = execSync,
    spawnSyncImpl = spawnSync,
    dataDir = getDataDir(),
    logger = () => {},
    retries = 3,
    retryDelayMs = 5000,
    workDir = path.dirname(tgzPath || ""),
    sleepImpl = sleepMs,
  } = options;

  if (!tgzPath || !fs.existsSync(tgzPath)) {
    throw new Error(`Tarball not found: ${tgzPath}`);
  }

  const { globalRoot, prefixDir, binDir, pkgDir } = resolveGlobalPackageDir({ execSyncImpl });
  const backupDir = path.join(workDir, `backup-${process.pid}-${Date.now()}`);
  logger(`[updater] backing up global package dir: ${pkgDir}`);
  const backup = backupGlobalInstall({ pkgDir, binDir, backupDir });

  const installEnv = { ...process.env, DATA_DIR: dataDir };
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt++) {
    logger(`[updater] install attempt ${attempt}/${retries}`);
    cleanStaleNpmStagingDirs(globalRoot, binDir, logger);

    const res = runNpmGlobalInstallCommand(tgzPath, { spawnSyncImpl, env: installEnv });
    const stdout = String(res?.stdout || "").trim();
    const stderr = String(res?.stderr || "").trim();
    if (stdout) stdout.split(/\r?\n/).forEach((line) => logger(`[npm] ${line}`));
    if (stderr) stderr.split(/\r?\n/).forEach((line) => logger(`[npm] ${line}`));

    if (res && res.status === 0) {
      try {
        const installedPkg = verifyInstalledPackage({ pkgDir, binDir, expectedVersion });
        logger(`[updater] verified installed 9router v${installedPkg.version}`);
        try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
        return { globalRoot, prefixDir, binDir, pkgDir, installedPkg };
      } catch (verifyErr) {
        lastError = verifyErr;
        logger(`[updater] post-install verification failed: ${verifyErr.message}`);
      }
    } else {
      const errMsg = res?.error?.message || `npm install exited with code ${res?.status ?? "unknown"}`;
      lastError = new Error(errMsg);
      logger(`[updater] install attempt ${attempt} failed: ${errMsg}`);
    }

    if (attempt < retries) {
      logger(`[updater] retrying in ${Math.round(retryDelayMs / 1000)}s...`);
      await sleepImpl(retryDelayMs);
    }
  }

  logger(`[updater] install failed after ${retries} attempts — restoring backup`);
  restoreGlobalInstallBackup({ backup, pkgDir, binDir, globalRoot, logger });
  try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
  throw lastError || new Error(`Install failed after ${retries} attempts`);
}

function resolveDirectRelaunchSpec({
  pkgDir,
  binDir,
  appPort = 20128,
  defaultPort = 20128,
  trayMode = false,
  nodeExec = process.execPath,
} = {}) {
  const args = ["--skip-update"];
  if (trayMode) args.push("--tray");
  if (appPort && Number(appPort) !== Number(defaultPort)) {
    args.push("-p", String(appPort));
  }

  const cliJsPath = pkgDir ? path.join(pkgDir, "cli.js") : "";
  if (cliJsPath && fs.existsSync(cliJsPath)) {
    return { cmd: nodeExec, args: [cliJsPath, ...args], shell: false };
  }

  if (binDir) {
    const winBin = path.join(binDir, "9router.cmd");
    const posixBin = path.join(binDir, "9router");
    if (process.platform === "win32" && fs.existsSync(winBin)) {
      return { cmd: winBin, args, shell: true };
    }
    if (fs.existsSync(posixBin)) {
      return { cmd: posixBin, args, shell: false };
    }
  }

  return { cmd: "9router", args, shell: process.platform === "win32" };
}

async function runGithubReleaseUpdate(options = {}) {
  const {
    owner = DEFAULT_GITHUB_OWNER,
    repo = DEFAULT_GITHUB_REPO,
    dataDir = getDataDir(),
    workDir = path.join(dataDir, "update", `release-${process.pid}-${Date.now()}`),
    logger = () => {},
    httpsImpl = https,
    execSyncImpl = execSync,
    spawnSyncImpl = spawnSync,
    retries = 3,
    retryDelayMs = 5000,
    timeoutMs = 60000,
    sleepImpl = sleepMs,
    release: providedRelease = null,
    onPhase = () => {},
  } = options;

  try {
    onPhase("checking");
    const release = providedRelease || await fetchLatestGithubRelease({ owner, repo, httpsImpl, timeoutMs });
    if (!release) {
      throw new Error(`No published release found for ${owner}/${repo}`);
    }

    onPhase("downloading");
    const verified = await downloadAndVerifyRelease({
      release,
      workDir,
      logger,
      httpsImpl,
      timeoutMs,
      owner,
      repo,
    });

    onPhase("installing");
    const installResult = await installVerifiedTarball({
      tgzPath: verified.tgzPath,
      expectedVersion: release.version,
      execSyncImpl,
      spawnSyncImpl,
      dataDir,
      logger,
      retries,
      retryDelayMs,
      workDir,
      sleepImpl,
    });

    return {
      release,
      verified,
      ...installResult,
    };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  getDataDir,
  normalizeVersion,
  compareVersions,
  isTrustedGithubUrl,
  selectReleaseAssets,
  fetchLatestGithubRelease,
  parseSha256Text,
  computeFileSha256,
  verifyFileSha256,
  downloadAndVerifyRelease,
  resolveGlobalPackageDir,
  cleanStaleNpmStagingDirs,
  backupGlobalInstall,
  restoreGlobalInstallBackup,
  verifyInstalledPackage,
  installVerifiedTarball,
  resolveDirectRelaunchSpec,
  runGithubReleaseUpdate,
};
