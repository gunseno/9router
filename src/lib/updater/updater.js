// Standalone detached updater process.
// Downloads verified GitHub Release .tgz + .sha256, backs up and upgrades global 9router,
// rolls back on failure, preserves DATA_DIR, and exposes progress via HTTP server.

const { spawn } = require("child_process");
const http = require("http");
const net = require("net");
const path = require("path");
const fs = require("fs");
const {
  getDataDir,
  resolveDirectRelaunchSpec,
  runGithubReleaseUpdate,
} = require("./githubRelease");

const packageName = process.env.UPDATER_PKG_NAME || "9router";
const githubOwner = process.env.UPDATER_GITHUB_OWNER || "gunseno";
const githubRepo = process.env.UPDATER_GITHUB_REPO || "9router";
const port = parseInt(process.env.UPDATER_PORT || "20129", 10);
const tailLines = parseInt(process.env.UPDATER_TAIL_LINES || "8", 10);
const maxRetries = parseInt(process.env.UPDATER_RETRIES || "3", 10);
const retryDelayMs = parseInt(process.env.UPDATER_RETRY_DELAY_MS || "5000", 10);
const lingerMs = parseInt(process.env.UPDATER_LINGER_MS || "30000", 10);
const waitMinMs = parseInt(process.env.UPDATER_WAIT_MIN_MS || "3000", 10);
const waitMaxMs = parseInt(process.env.UPDATER_WAIT_MAX_MS || "15000", 10);
const waitCheckMs = parseInt(process.env.UPDATER_WAIT_CHECK_MS || "500", 10);
const appPort = parseInt(process.env.UPDATER_APP_PORT || "20128", 10);
const defaultPort = parseInt(process.env.UPDATER_DEFAULT_PORT || "20128", 10);
const trayMode = process.env.UPDATER_TRAY_MODE === "1";

let watchPids = [];
try {
  const parsed = JSON.parse(process.env.UPDATER_WATCH_PIDS || "[]");
  if (Array.isArray(parsed)) {
    watchPids = parsed.map(Number).filter((p) => Number.isSafeInteger(p) && p > 0);
  }
} catch { /* ignore */ }

const dataDir = getDataDir();
const updateDir = path.join(dataDir, "update");
try { fs.mkdirSync(updateDir, { recursive: true }); } catch { /* best effort */ }
const statusFile = path.join(updateDir, "status.json");
const logFile = path.join(updateDir, "install.log");

const state = {
  phase: "starting",
  packageName,
  repository: `${githubOwner}/${githubRepo}`,
  targetVersion: process.env.UPDATER_TARGET_VERSION || null,
  startedAt: Date.now(),
  finishedAt: null,
  attempt: 0,
  maxRetries,
  done: false,
  success: false,
  exitCode: null,
  error: null,
  logTail: [],
};

function pushLog(line) {
  const trimmed = String(line || "").replace(/\r?\n$/, "");
  if (!trimmed) return;
  const attemptMatch = trimmed.match(/install attempt (\d+)\//i);
  if (attemptMatch) {
    state.attempt = parseInt(attemptMatch[1], 10);
  }
  state.logTail.push(trimmed);
  if (state.logTail.length > tailLines) state.logTail = state.logTail.slice(-tailLines);
  try { fs.appendFileSync(logFile, `${trimmed}\n`); } catch { /* best effort */ }
  persistStatus();
}

function persistStatus() {
  try { fs.writeFileSync(statusFile, JSON.stringify(state, null, 2)); } catch { /* best effort */ }
}

function setPhase(phase) {
  state.phase = phase;
  persistStatus();
}

// HTTP server exposing status (browser polls this while Next server is dead)
const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/update/status" || req.url === "/") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(state));
    return;
  }
  res.statusCode = 404;
  res.end("not found");
});

server.on("error", (e) => {
  state.error = `status server error: ${e.message}`;
  persistStatus();
});

server.listen(port, "127.0.0.1", () => {
  persistStatus();
  waitForAppExit().then(runInstall);
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isAppPortBusy() {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(300);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
    socket.connect(appPort, "127.0.0.1");
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Wait until app finishes shutting down (watch PIDs exit AND port is free)
async function waitForAppExit() {
  setPhase("waiting_exit");
  pushLog(`[updater] waiting for app exit (port ${appPort})`);
  const start = Date.now();
  while (Date.now() - start < waitMaxMs) {
    const elapsed = Date.now() - start;
    const anyPidAlive = watchPids.some((pid) => isPidAlive(pid));
    const busy = await isAppPortBusy();
    if (!anyPidAlive && !busy && elapsed >= Math.min(waitMinMs, 1000)) {
      pushLog(`[updater] app exited cleanly after ${elapsed}ms`);
      return;
    }
    await sleep(waitCheckMs);
  }
  pushLog(`[updater] wait timeout (${waitMaxMs}ms), proceeding`);
}

async function runInstall() {
  try { fs.writeFileSync(logFile, ""); } catch { /* ignore */ }
  pushLog(`[updater] updating from GitHub Releases (${githubOwner}/${githubRepo})`);

  try {
    const result = await runGithubReleaseUpdate({
      owner: githubOwner,
      repo: githubRepo,
      dataDir,
      logger: pushLog,
      retries: maxRetries,
      retryDelayMs,
      onPhase: (phase) => setPhase(phase),
    });

    state.targetVersion = result?.release?.version || state.targetVersion;
    finalize(true, 0, null, result);
  } catch (err) {
    pushLog(`[updater] error: ${err.message}`);
    finalize(false, 1, err.message, null);
  }
}

function openBrowser(url) {
  const platform = process.platform;
  const cmd = platform === "darwin" ? `open "${url}"`
    : platform === "win32" ? `start "" "${url}"`
    : `xdg-open "${url}"`;
  try { spawn(cmd, { shell: true, detached: true, stdio: "ignore" }).unref(); } catch { /* ignore */ }
}

async function waitForAppAndOpenBrowser() {
  if (process.env.UPDATER_OPEN_BROWSER === "0") return;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const busy = await isAppPortBusy();
    if (busy) {
      openBrowser(`http://localhost:${appPort}/dashboard`);
      pushLog(`[updater] app ready, opened dashboard`);
      return;
    }
    await sleep(1000);
  }
  pushLog(`[updater] app not responding within 30s, skip browser open`);
}

function relaunchApp(installResult) {
  if (process.env.UPDATER_RELAUNCH !== "1") return;
  setPhase("relaunching");

  const overrideCmd = process.env.UPDATER_RELAUNCH_CMD;
  let spec;
  if (overrideCmd && overrideCmd !== "auto") {
    let args = [];
    try { args = JSON.parse(process.env.UPDATER_RELAUNCH_ARGS || "[]"); } catch { /* noop */ }
    spec = { cmd: overrideCmd, args, shell: process.platform === "win32" };
  } else {
    spec = resolveDirectRelaunchSpec({
      pkgDir: installResult?.pkgDir,
      binDir: installResult?.binDir,
      appPort,
      defaultPort,
      trayMode,
      nodeExec: process.execPath,
    });
  }

  try {
    const child = spawn(spec.cmd, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      shell: Boolean(spec.shell),
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        UPDATER_RELAUNCH: "",
        UPDATER_RELAUNCH_CMD: "",
        UPDATER_RELAUNCH_ARGS: "",
      },
    });
    child.unref();
    pushLog(`[updater] relaunched: ${spec.cmd} ${spec.args.join(" ")} (pid=${child.pid})`);
    waitForAppAndOpenBrowser();
  } catch (e) {
    pushLog(`[updater] relaunch failed: ${e.message}`);
  }
}

function finalize(success, exitCode, error, installResult) {
  state.done = true;
  state.success = success;
  state.exitCode = exitCode;
  state.error = error;
  state.finishedAt = Date.now();
  if (success) relaunchApp(installResult);
  setPhase(success ? "done" : "error");
  setTimeout(() => {
    try { server.close(); } catch { /* ignore */ }
    process.exit(success ? 0 : 1);
  }, lingerMs);
}
