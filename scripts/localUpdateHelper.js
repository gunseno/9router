// Local Windows sync + verified global update helper (no GitHub Actions dependency).
// Used by scripts/local-sync-update.ps1 and verified by unit tests.

const fs = require("fs");
const path = require("path");
const { execSync, spawn } = require("child_process");

const {
  getDataDir,
  compareVersions,
  verifyFileSha256,
  resolveGlobalPackageDir,
  installVerifiedTarball,
  resolveDirectRelaunchSpec,
} = require("../src/lib/updater/githubRelease");

const {
  getPidFilePath,
  readPidRecord,
  isPidAlive,
  waitForPortFree,
  waitForPidsExit,
} = require("../cli/src/cli/utils/launcherProcess");

function defaultGetProcessCommandLine(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "";
  try {
    if (process.platform === "win32") {
      const cmd = `powershell -NonInteractive -WindowStyle Hidden -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue).CommandLine"`;
      return String(execSync(cmd, { encoding: "utf8", windowsHide: true, timeout: 4000 }) || "").trim();
    }
    return String(execSync(`ps -p ${pid} -o command= 2>/dev/null`, { encoding: "utf8", timeout: 4000 }) || "").trim();
  } catch {
    return "";
  }
}

function defaultKillPidTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 4000 });
    } catch {
      execSync(
        `powershell -NonInteractive -WindowStyle Hidden -Command "Stop-Process -Id ${pid} -Force"`,
        { stdio: "ignore", windowsHide: true, timeout: 4000 }
      );
    }
    return;
  }
  process.kill(pid, "SIGKILL");
}

function readInstalledGlobalVersion(pkgDir) {
  if (!pkgDir) return null;
  const pkgPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return parsed?.version ? String(parsed.version) : null;
  } catch {
    return null;
  }
}

function shouldInstallUpdate({
  upstreamCommits = 0,
  currentVersion,
  installedVersion,
  force = false,
} = {}) {
  if (force) return { install: true, reason: "forced" };
  if (Number(upstreamCommits) > 0) return { install: true, reason: "upstream-commits" };
  if (!installedVersion) return { install: true, reason: "missing-global-install" };
  if (currentVersion && compareVersions(currentVersion, installedVersion) !== 0) {
    return { install: true, reason: "version-mismatch" };
  }
  return { install: false, reason: "up-to-date" };
}

function verifyPidMatchesTokens(pid, requiredTokens, {
  isAlive = isPidAlive,
  getCommandLine = defaultGetProcessCommandLine,
  selfPid = process.pid,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid) return false;
  if (!isAlive(pid)) return false;
  if (!Array.isArray(requiredTokens) || requiredTokens.length === 0) return true;
  const cmdLine = String(getCommandLine(pid) || "").toLowerCase();
  if (!cmdLine) return false;
  return requiredTokens.some((tokenGroup) => {
    const tokens = Array.isArray(tokenGroup) ? tokenGroup : [tokenGroup];
    return tokens.every((t) => cmdLine.includes(String(t).toLowerCase()));
  });
}

async function stopRunningInstanceSafely({
  dataDir = getDataDir(),
  appPort = 20128,
  logger = () => {},
  isAlive = isPidAlive,
  getCommandLine = defaultGetProcessCommandLine,
  killPid = defaultKillPidTree,
  waitPidsExit = waitForPidsExit,
  waitPortFree = waitForPortFree,
  selfPid = process.pid,
} = {}) {
  const stoppedPids = [];
  let launcherWasRunning = false;

  const stopIfMatched = (pid, tokenOptions, label) => {
    if (!verifyPidMatchesTokens(pid, tokenOptions, { isAlive, getCommandLine, selfPid })) {
      return false;
    }
    try {
      killPid(pid);
      stoppedPids.push(pid);
      logger(`[local-sync] stopped ${label} (pid=${pid})`);
      return true;
    } catch (err) {
      logger(`[local-sync] warn: failed stopping ${label} (pid=${pid}): ${err.message}`);
      return false;
    }
  };

  // 1. Stop launcher & Next server tracked by <DATA_DIR>/launcher.pid
  const launcherPidPath = getPidFilePath(dataDir);
  const record = readPidRecord(launcherPidPath);
  if (record && (!record.port || Number(record.port) === Number(appPort))) {
    const serverStopped = stopIfMatched(
      record.serverPid,
      [["9router", "custom-server"], ["9router", "next-server"], ["9router", "server.js"]],
      "server"
    );
    const cliStopped = stopIfMatched(record.cliPid, [["9router", "cli.js"]], "cli");
    launcherWasRunning = serverStopped || cliStopped;
    if (launcherWasRunning) {
      try { fs.unlinkSync(launcherPidPath); } catch {}
    }
  }

  // 2. Stop MITM if PID matches our mitm script (leave other instances on other data dirs alone)
  const mitmPidFile = path.join(dataDir, "mitm", ".mitm.pid");
  if (fs.existsSync(mitmPidFile)) {
    const mitmPid = parseInt(fs.readFileSync(mitmPidFile, "utf8").trim(), 10);
    stopIfMatched(mitmPid, [["mitm"]], "mitm");
    try { fs.unlinkSync(mitmPidFile); } catch {}
  }

  // 3. Stop tunnel children tracked under <DATA_DIR>/tunnel
  for (const tunnelSpec of [
    { file: path.join(dataDir, "tunnel", "cloudflared.pid"), token: "cloudflared" },
    { file: path.join(dataDir, "tunnel", "tailscale.pid"), token: "tailscale" },
  ]) {
    if (!fs.existsSync(tunnelSpec.file)) continue;
    const tPid = parseInt(fs.readFileSync(tunnelSpec.file, "utf8").trim(), 10);
    stopIfMatched(tPid, [[tunnelSpec.token]], tunnelSpec.token);
    try { fs.unlinkSync(tunnelSpec.file); } catch {}
  }

  if (stoppedPids.length > 0) {
    await waitPidsExit(stoppedPids, { isAlive, timeoutMs: 8000 });
    await waitPortFree(appPort, { timeoutMs: 8000 });
  }

  return { stoppedPids, wasRunning: launcherWasRunning };
}

function relaunchGlobal9Router({
  pkgDir,
  binDir,
  appPort = 20128,
  defaultPort = 20128,
  trayMode = true,
  noBrowser = true,
  dataDir = getDataDir(),
  spawnImpl = spawn,
  logger = () => {},
} = {}) {
  const spec = resolveDirectRelaunchSpec({
    pkgDir,
    binDir,
    appPort,
    defaultPort,
    trayMode,
    nodeExec: process.execPath,
  });
  const args = [...spec.args];
  if (noBrowser && !args.includes("--no-browser")) {
    args.push("--no-browser");
  }

  const child = spawnImpl(spec.cmd, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    shell: Boolean(spec.shell),
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      UPDATER_RELAUNCH: "",
    },
  });
  if (typeof child?.unref === "function") child.unref();
  logger(`[local-sync] relaunched: ${spec.cmd} ${args.join(" ")} (pid=${child?.pid ?? "unknown"})`);
  return { ...spec, args, pid: child?.pid ?? null };
}

async function installLocalVerifiedBuild({
  tgzPath,
  expectedSha256,
  expectedVersion,
  dataDir = getDataDir(),
  appPort = 20128,
  relaunchIfWasRunning = true,
  forceRelaunch = false,
  noBrowser = true,
  logger = () => {},
} = {}) {
  verifyFileSha256(tgzPath, expectedSha256);
  logger(`[local-sync] verified tarball SHA-256 (${expectedSha256.slice(0, 12)}...)`);

  const stopInfo = await stopRunningInstanceSafely({ dataDir, appPort, logger });

  const installResult = await installVerifiedTarball({
    tgzPath,
    expectedVersion,
    dataDir,
    logger,
    retries: 2,
    retryDelayMs: 3000,
  });

  let relaunchResult = null;
  if (forceRelaunch || (relaunchIfWasRunning && stopInfo.wasRunning)) {
    relaunchResult = relaunchGlobal9Router({
      pkgDir: installResult.pkgDir,
      binDir: installResult.binDir,
      appPort,
      defaultPort: 20128,
      trayMode: true,
      noBrowser,
      dataDir,
      logger,
    });
  }

  return {
    stopInfo,
    installResult,
    relaunchResult,
  };
}

// CLI entrypoint for PowerShell wrapper (`node scripts/localUpdateHelper.js <command> ...`)
if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  (async () => {
    if (cmd === "inspect") {
      const repoRoot = rest[0] || path.resolve(__dirname, "..");
      const upstreamCommits = parseInt(rest[1] || "0", 10) || 0;
      const force = rest[2] === "1";
      const cliPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "cli", "package.json"), "utf8"));
      const { pkgDir } = resolveGlobalPackageDir();
      const installedVersion = readInstalledGlobalVersion(pkgDir);
      const decision = shouldInstallUpdate({
        upstreamCommits,
        currentVersion: cliPkg.version,
        installedVersion,
        force,
      });
      console.log(JSON.stringify({
        currentVersion: cliPkg.version,
        installedVersion,
        pkgDir,
        dataDir: getDataDir(),
        ...decision,
      }));
      return;
    }

    if (cmd === "install") {
      const [tgzPath, expectedSha256, expectedVersion, appPortRaw, relaunchMode] = rest;
      const appPort = parseInt(appPortRaw || "20128", 10) || 20128;
      const noRelaunch = relaunchMode === "never";
      const forceRelaunch = relaunchMode === "always";
      const out = await installLocalVerifiedBuild({
        tgzPath,
        expectedSha256,
        expectedVersion,
        appPort,
        relaunchIfWasRunning: !noRelaunch,
        forceRelaunch,
        logger: (line) => console.log(line),
      });
      console.log(`LOCAL_UPDATE_OK version=${out.installResult.installedPkg.version} wasRunning=${out.stopInfo.wasRunning}`);
      return;
    }

    throw new Error(`Unknown helper command: ${cmd}`);
  })().catch((err) => {
    console.error(`[local-sync] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  readInstalledGlobalVersion,
  shouldInstallUpdate,
  verifyPidMatchesTokens,
  stopRunningInstanceSafely,
  relaunchGlobal9Router,
  installLocalVerifiedBuild,
};
