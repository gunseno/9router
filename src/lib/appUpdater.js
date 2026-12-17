import { spawn, execSync } from "child_process";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { getDataDir as getSharedDataDir } from "@/lib/dataDir";

const PROCESS_WAIT_MS = 1500;

function getDataDir() {
  return getSharedDataDir();
}

function getProcessCommandLine(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  try {
    if (process.platform === "win32") {
      const cmd = `powershell -NonInteractive -WindowStyle Hidden -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue).CommandLine"`;
      return String(execSync(cmd, { encoding: "utf8", windowsHide: true, timeout: 3000 }) || "").trim();
    }
    return String(execSync(`ps -p ${pid} -o command= 2>/dev/null`, { encoding: "utf8", timeout: 3000 }) || "").trim();
  } catch {
    return "";
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Verify PID still corresponds to the expected process command before killing it
// (prevents killing unrelated processes if the OS reused the PID).
export function isExpectedProcessPid(pid, requiredTokens = [], commandLineLookup = getProcessCommandLine) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (!isPidAlive(pid)) return false;
  if (!Array.isArray(requiredTokens) || requiredTokens.length === 0) return true;
  const cmdLine = String(commandLineLookup(pid) || "").toLowerCase();
  if (!cmdLine) return false;
  return requiredTokens.every((token) => cmdLine.includes(String(token).toLowerCase()));
}

function terminateVerifiedPid(pid, { elevatedUnix = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /F /T /PID ${pid}`, {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      });
    } catch {
      try {
        execSync(
          `powershell -NonInteractive -WindowStyle Hidden -Command "Stop-Process -Id ${pid} -Force"`,
          { stdio: "ignore", windowsHide: true, timeout: 3000 }
        );
      } catch { /* best effort */ }
    }
    return;
  }

  if (elevatedUnix) {
    try {
      execSync(`sudo -n kill -9 ${pid} 2>/dev/null`, { stdio: "ignore", timeout: 3000 });
      return;
    } catch { /* fallback to process.kill */ }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch { /* best effort */ }
}

// Stop MITM server by its PID file only if the PID matches our MITM server command line
export function killMitmByPidFile() {
  try {
    const mitmPidFile = path.join(getDataDir(), "mitm", ".mitm.pid");
    if (!fs.existsSync(mitmPidFile)) return false;

    const pid = parseInt(fs.readFileSync(mitmPidFile, "utf8").trim(), 10);
    let killed = false;
    if (isExpectedProcessPid(pid, ["mitm"])) {
      terminateVerifiedPid(pid, { elevatedUnix: true });
      killed = true;
    }
    try { fs.unlinkSync(mitmPidFile); } catch { /* best effort */ }
    return killed;
  } catch {
    return false;
  }
}

// Stop tunnel processes spawned for this DATA_DIR only if PID matches cloudflared/tailscale
export function killTunnelByPidFile() {
  const tunnelDir = path.join(getDataDir(), "tunnel");
  const targets = [
    { file: path.join(tunnelDir, "cloudflared.pid"), tokens: ["cloudflared"] },
    { file: path.join(tunnelDir, "tailscale.pid"), tokens: ["tailscale"] },
  ];

  let anyKilled = false;
  for (const target of targets) {
    try {
      if (!fs.existsSync(target.file)) continue;
      const pid = parseInt(fs.readFileSync(target.file, "utf8").trim(), 10);
      if (isExpectedProcessPid(pid, target.tokens)) {
        terminateVerifiedPid(pid);
        anyKilled = true;
      }
      try { fs.unlinkSync(target.file); } catch { /* best effort */ }
    } catch { /* best effort */ }
  }
  return anyKilled;
}

function fileSha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function resolveBundledUpdaterPath() {
  if (process.env.UPDATER_SCRIPT_PATH && fs.existsSync(process.env.UPDATER_SCRIPT_PATH)) {
    return process.env.UPDATER_SCRIPT_PATH;
  }
  const fromCwd = path.join(process.cwd(), "src", "lib", "updater", "updater.js");
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromParent = path.join(process.cwd(), "..", "src", "lib", "updater", "updater.js");
  if (fs.existsSync(fromParent)) return fromParent;
  return fromCwd;
}

// Copy all updater .js runtime files into <DATA_DIR>/runtime/updater using SHA-256 comparison
// so npm global install never hits Windows EBUSY on the updater itself or runs stale copies.
export function ensureRuntimeUpdater(bundledPath, dataDir = getDataDir()) {
  try {
    if (!bundledPath || !fs.existsSync(bundledPath)) return bundledPath;
    const sourceDir = path.dirname(bundledPath);
    const runtimeDir = path.join(dataDir, "runtime", "updater");
    fs.mkdirSync(runtimeDir, { recursive: true });

    const files = fs.readdirSync(sourceDir).filter((name) => name.endsWith(".js"));
    for (const fileName of files) {
      const srcFile = path.join(sourceDir, fileName);
      const destFile = path.join(runtimeDir, fileName);
      let needsCopy = !fs.existsSync(destFile);
      if (!needsCopy) {
        try {
          needsCopy = fileSha256(srcFile) !== fileSha256(destFile);
        } catch {
          needsCopy = true;
        }
      }
      if (needsCopy) {
        fs.copyFileSync(srcFile, destFile);
      }
    }

    const runtimeEntry = path.join(runtimeDir, path.basename(bundledPath));
    return fs.existsSync(runtimeEntry) ? runtimeEntry : bundledPath;
  } catch {
    return bundledPath;
  }
}

// Stop only verified child processes belonging to this DATA_DIR instance (never machine-wide scans)
export async function killAppProcesses() {
  const mitmKilled = killMitmByPidFile();
  const tunnelKilled = killTunnelByPidFile();
  if (mitmKilled || tunnelKilled) {
    await new Promise((r) => setTimeout(r, PROCESS_WAIT_MS));
  }
}

function collectWatchPids(appPort) {
  const pids = new Set([process.pid]);
  try {
    const pidFile = path.join(getDataDir(), "launcher.pid");
    if (fs.existsSync(pidFile)) {
      const record = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (record && (!record.port || Number(record.port) === Number(appPort))) {
        if (isExpectedProcessPid(record.cliPid, ["9router"])) pids.add(record.cliPid);
        if (isExpectedProcessPid(record.serverPid, ["server"])) pids.add(record.serverPid);
      }
    }
  } catch { /* ignore malformed launcher.pid */ }
  return Array.from(pids);
}

// Spawn detached headless updater (Node process) then exit current server
export function spawnUpdaterAndExit(packageName = UPDATER_CONFIG.npmPackageName) {
  const appPort = parseInt(process.env.PORT || String(UPDATER_CONFIG.appPort), 10) || UPDATER_CONFIG.appPort;
  const dataDir = getDataDir();
  const updaterPath = ensureRuntimeUpdater(resolveBundledUpdaterPath(), dataDir);
  const isTray = process.env.TRAY_MODE === "1" || process.argv.includes("--tray");
  const watchPids = collectWatchPids(appPort);

  spawn(process.execPath, [updaterPath], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      UPDATER_PKG_NAME: packageName,
      UPDATER_GITHUB_OWNER: UPDATER_CONFIG.githubOwner,
      UPDATER_GITHUB_REPO: UPDATER_CONFIG.githubRepo,
      UPDATER_PORT: String(UPDATER_CONFIG.statusPort),
      UPDATER_TAIL_LINES: String(UPDATER_CONFIG.statusLogTailLines),
      UPDATER_RETRIES: String(UPDATER_CONFIG.installRetries),
      UPDATER_RETRY_DELAY_MS: String(UPDATER_CONFIG.installRetryDelayMs),
      UPDATER_LINGER_MS: String(UPDATER_CONFIG.lingerAfterDoneMs),
      UPDATER_WAIT_MIN_MS: String(UPDATER_CONFIG.waitForExitMinMs),
      UPDATER_WAIT_MAX_MS: String(UPDATER_CONFIG.waitForExitMaxMs),
      UPDATER_WAIT_CHECK_MS: String(UPDATER_CONFIG.waitForExitCheckMs),
      UPDATER_APP_PORT: String(appPort),
      UPDATER_DEFAULT_PORT: String(UPDATER_CONFIG.appPort),
      UPDATER_WATCH_PIDS: JSON.stringify(watchPids),
      UPDATER_TRAY_MODE: isTray ? "1" : "0",
      UPDATER_RELAUNCH: "1",
      UPDATER_OPEN_BROWSER: "1",
    },
  }).unref();

  setTimeout(() => process.exit(0), UPDATER_CONFIG.exitDelayMs);
}
