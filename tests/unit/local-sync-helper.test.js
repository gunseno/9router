import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const helper = require("../../scripts/localUpdateHelper.js");

describe("localUpdateHelper version decisions", () => {
  it("decides when build+install is needed vs already up-to-date", () => {
    expect(
      helper.shouldInstallUpdate({
        upstreamCommits: 0,
        currentVersion: "0.6.3",
        installedVersion: "0.6.3",
        force: false,
      })
    ).toEqual({ install: false, reason: "up-to-date" });

    expect(
      helper.shouldInstallUpdate({
        upstreamCommits: 2,
        currentVersion: "0.6.3",
        installedVersion: "0.6.3",
        force: false,
      })
    ).toEqual({ install: true, reason: "upstream-commits" });

    expect(
      helper.shouldInstallUpdate({
        upstreamCommits: 0,
        currentVersion: "0.6.4",
        installedVersion: "0.6.3",
        force: false,
      })
    ).toEqual({ install: true, reason: "version-mismatch" });

    expect(
      helper.shouldInstallUpdate({
        upstreamCommits: 0,
        currentVersion: "0.6.3",
        installedVersion: null,
        force: false,
      })
    ).toEqual({ install: true, reason: "missing-global-install" });

    expect(
      helper.shouldInstallUpdate({
        upstreamCommits: 0,
        currentVersion: "0.6.3",
        installedVersion: "0.6.3",
        force: true,
      })
    ).toEqual({ install: true, reason: "forced" });
  });
});

describe("localUpdateHelper PID verification and targeted shutdown", () => {
  let tempDir;
  let dataDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-local-sync-"));
    dataDir = path.join(tempDir, "data");
    fs.mkdirSync(path.join(dataDir, "mitm"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "tunnel"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("stops only matching 9router server/cli/mitm/tunnel PIDs and leaves unrelated recycled PIDs alone", async () => {
    fs.writeFileSync(
      path.join(dataDir, "launcher.pid"),
      JSON.stringify({ cliPid: 1001, serverPid: 1002, port: 20128, exe: "node.exe" })
    );
    fs.writeFileSync(path.join(dataDir, "mitm", ".mitm.pid"), "1003\n");
    fs.writeFileSync(path.join(dataDir, "tunnel", "cloudflared.pid"), "1004\n");

    const cmdLines = {
      1001: "node C:\\Users\\Admin\\AppData\\Roaming\\npm\\node_modules\\9router\\cli.js",
      1002: "node C:\\Users\\Admin\\AppData\\Roaming\\npm\\node_modules\\9router\\app\\custom-server.js",
      1003: "C:\\Windows\\System32\\other-unrelated-app.exe --daemon", // recycled PID!
      1004: "cloudflared.exe tunnel --url http://localhost:20128",
    };

    const killed = [];
    const result = await helper.stopRunningInstanceSafely({
      dataDir,
      appPort: 20128,
      selfPid: 99999,
      isAlive: (pid) => Boolean(cmdLines[pid]),
      getCommandLine: (pid) => cmdLines[pid] || "",
      killPid: (pid) => killed.push(pid),
      waitPidsExit: async () => true,
      waitPortFree: async () => true,
    });

    expect(result.wasRunning).toBe(true);
    expect(killed).toEqual([1002, 1001, 1004]);
    expect(killed).not.toContain(1003);
    expect(fs.existsSync(path.join(dataDir, "launcher.pid"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "mitm", ".mitm.pid"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "tunnel", "cloudflared.pid"))).toBe(false);
  });

  it("ignores launcher.pid owned by a different port instance", async () => {
    fs.writeFileSync(
      path.join(dataDir, "launcher.pid"),
      JSON.stringify({ cliPid: 2001, serverPid: 2002, port: 20127, exe: "node.exe" })
    );

    const killed = [];
    const result = await helper.stopRunningInstanceSafely({
      dataDir,
      appPort: 20128,
      selfPid: 99999,
      isAlive: () => true,
      getCommandLine: () => "node 9router custom-server.js cli.js",
      killPid: (pid) => killed.push(pid),
      waitPidsExit: async () => true,
      waitPortFree: async () => true,
    });

    expect(result.wasRunning).toBe(false);
    expect(killed).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, "launcher.pid"))).toBe(true);
  });
});

describe("localUpdateHelper relaunch spec", () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-relaunch-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("relaunches directly using installed cli.js with --skip-update --tray --no-browser", () => {
    const pkgDir = path.join(tempDir, "pkg");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "cli.js"), "// cli");

    let captured = null;
    const fakeSpawn = (cmd, args, opts) => {
      captured = { cmd, args, opts };
      return { pid: 5555, unref() {} };
    };

    const res = helper.relaunchGlobal9Router({
      pkgDir,
      appPort: 20128,
      defaultPort: 20128,
      trayMode: true,
      noBrowser: true,
      dataDir: tempDir,
      spawnImpl: fakeSpawn,
    });

    expect(res.pid).toBe(5555);
    expect(captured.cmd).toBe(process.execPath);
    expect(captured.args).toEqual([path.join(pkgDir, "cli.js"), "--skip-update", "--tray", "--no-browser"]);
    expect(captured.opts.detached).toBe(true);
    expect(captured.opts.env.DATA_DIR).toBe(tempDir);
  });
});
