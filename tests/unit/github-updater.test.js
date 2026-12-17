import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import { EventEmitter } from "events";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const gh = require("../../src/lib/updater/githubRelease.js");
const { ensureRuntimeUpdater, isExpectedProcessPid } = await import("@/lib/appUpdater");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createMockHttps(routes) {
  return {
    get(urlStr, _opts, cb) {
      const req = new EventEmitter();
      req.destroy = () => {};
      process.nextTick(() => {
        const handler = routes[urlStr];
        if (!handler) {
          const res = new EventEmitter();
          res.statusCode = 404;
          res.headers = {};
          res.resume = () => {};
          cb(res);
          res.emit("end");
          return;
        }
        handler(cb);
      });
      return req;
    },
  };
}

function respondWith(statusCode, bodyOrHeaders, headers = {}) {
  return (cb) => {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.headers = statusCode >= 300 && statusCode < 400 ? bodyOrHeaders : headers;
    res.resume = () => {};
    res.pipe = (dest) => {
      const payload = Buffer.isBuffer(bodyOrHeaders) ? bodyOrHeaders : Buffer.from(String(bodyOrHeaders));
      dest.end(payload);
    };
    cb(res);
    if (!(statusCode >= 300 && statusCode < 400)) {
      const payload = Buffer.isBuffer(bodyOrHeaders) ? bodyOrHeaders : Buffer.from(String(bodyOrHeaders));
      res.emit("data", payload);
      res.emit("end");
    }
  };
}

describe("githubRelease asset & URL validation", () => {
  it("accepts only trusted HTTPS GitHub URLs", () => {
    expect(
      gh.isTrustedGithubUrl("https://api.github.com/repos/gunseno/9router/releases/latest", { requireRepoPrefix: true })
    ).toBe(true);
    expect(
      gh.isTrustedGithubUrl("https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz", { requireRepoPrefix: true })
    ).toBe(true);
    expect(
      gh.isTrustedGithubUrl("https://objects.githubusercontent.com/some-token", { requireRepoPrefix: false })
    ).toBe(true);

    expect(
      gh.isTrustedGithubUrl("http://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz", { requireRepoPrefix: true })
    ).toBe(false);
    expect(
      gh.isTrustedGithubUrl("https://github.com/decolua/9router/releases/download/v0.6.4/9router-0.6.4.tgz", { requireRepoPrefix: true })
    ).toBe(false);
    expect(
      gh.isTrustedGithubUrl("https://evil.example/9router-0.6.4.tgz", { requireRepoPrefix: false })
    ).toBe(false);
  });

  it("extracts versioned .tgz and .sha256 release assets and rejects missing checksum", () => {
    const validRelease = {
      tag_name: "v0.6.4",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/gunseno/9router/releases/tag/v0.6.4",
      assets: [
        {
          name: "9router-0.6.4.tgz",
          browser_download_url: "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz",
          size: 1234,
        },
        {
          name: "9router-0.6.4.tgz.sha256",
          browser_download_url: "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz.sha256",
          size: 85,
        },
      ],
    };

    const parsed = gh.selectReleaseAssets(validRelease);
    expect(parsed.version).toBe("0.6.4");
    expect(parsed.tarballAsset.name).toBe("9router-0.6.4.tgz");
    expect(parsed.checksumAsset.name).toBe("9router-0.6.4.tgz.sha256");

    const noChecksum = { ...validRelease, assets: [validRelease.assets[0]] };
    expect(() => gh.selectReleaseAssets(noChecksum)).toThrow(/\.sha256/i);

    const draft = { ...validRelease, draft: true };
    expect(() => gh.selectReleaseAssets(draft)).toThrow(/draft/i);
  });
});

describe("githubRelease download & SHA-256 verification", () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-gh-dl-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("downloads over GitHub redirect and passes matching SHA-256", async () => {
    const tgzBytes = Buffer.from("fake-tgz-payload-v0.6.4");
    const digest = sha256(tgzBytes);
    const tgzUrl = "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz";
    const cdnUrl = "https://objects.githubusercontent.com/github-production-release-asset/9router-0.6.4.tgz";
    const shaUrl = "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz.sha256";

    const httpsImpl = createMockHttps({
      [shaUrl]: respondWith(200, `${digest}  9router-0.6.4.tgz\n`),
      [tgzUrl]: respondWith(302, { location: cdnUrl }),
      [cdnUrl]: respondWith(200, tgzBytes),
    });

    const release = {
      version: "0.6.4",
      tarballAsset: { name: "9router-0.6.4.tgz", url: tgzUrl },
      checksumAsset: { name: "9router-0.6.4.tgz.sha256", url: shaUrl },
    };

    const result = await gh.downloadAndVerifyRelease({ release, workDir: tempDir, httpsImpl });
    expect(result.expectedHash).toBe(digest);
    expect(fs.existsSync(result.tgzPath)).toBe(true);
    expect(fs.readFileSync(result.tgzPath)).toEqual(tgzBytes);
  });

  it("rejects tampered tarball and deletes corrupt .tgz file", async () => {
    const goodDigest = sha256(Buffer.from("clean-tgz"));
    const tamperedBytes = Buffer.from("tampered-tgz");
    const tgzUrl = "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz";
    const shaUrl = "https://github.com/gunseno/9router/releases/download/v0.6.4/9router-0.6.4.tgz.sha256";

    const httpsImpl = createMockHttps({
      [shaUrl]: respondWith(200, `${goodDigest}  9router-0.6.4.tgz\n`),
      [tgzUrl]: respondWith(200, tamperedBytes),
    });

    const release = {
      version: "0.6.4",
      tarballAsset: { name: "9router-0.6.4.tgz", url: tgzUrl },
      checksumAsset: { name: "9router-0.6.4.tgz.sha256", url: shaUrl },
    };

    await expect(
      gh.downloadAndVerifyRelease({ release, workDir: tempDir, httpsImpl })
    ).rejects.toThrow(/SHA-256 mismatch/);

    expect(fs.existsSync(path.join(tempDir, "9router-0.6.4.tgz"))).toBe(false);
  });
});

describe("githubRelease install, cleanup, rollback, and DATA_DIR preservation", () => {
  let rootDir;
  let prefixDir;
  let globalRoot;
  let binDir;
  let pkgDir;
  let dataDir;
  let workDir;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-inst-"));
    prefixDir = path.join(rootDir, "npm-prefix");
    globalRoot = path.join(prefixDir, "node_modules");
    binDir = process.platform === "win32" ? prefixDir : path.join(prefixDir, "bin");
    pkgDir = path.join(globalRoot, "9router");
    dataDir = path.join(rootDir, "user-data-9router");
    workDir = path.join(dataDir, "update", "job-1");

    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Existing valid install v0.6.3
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "9router", version: "0.6.3" }));
    fs.writeFileSync(path.join(pkgDir, "cli.js"), "// old cli v0.6.3\n");
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(binDir, "9router.cmd"), "@echo old\r\n");
    } else {
      fs.writeFileSync(path.join(binDir, "9router"), "#!/bin/sh\necho old\n");
    }

    // Stale staging artifacts + unrelated global package that must stay untouched
    fs.mkdirSync(path.join(globalRoot, ".9router-YFiNtXmY"), { recursive: true });
    fs.writeFileSync(path.join(binDir, ".9router.cmd-uYdLYDrh"), "stale");
    fs.mkdirSync(path.join(globalRoot, "other-pkg"), { recursive: true });
    fs.writeFileSync(path.join(globalRoot, "other-pkg", "index.js"), "keep me");

    // Existing DATA_DIR user files that must never be deleted or modified
    fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify({ providers: ["antigravity"], secret: "keep" }));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const mockExec = (cmd) => {
    if (cmd === "npm root -g") return `${globalRoot}\n`;
    if (cmd === "npm prefix -g") return `${prefixDir}\n`;
    throw new Error(`Unexpected exec: ${cmd}`);
  };

  it("cleans stale npm staging entries, upgrades package, and preserves DATA_DIR", async () => {
    const tgzPath = path.join(workDir, "9router-0.6.4.tgz");
    fs.writeFileSync(tgzPath, "tgz-bytes");

    const spawnSyncImpl = (_cmd, args, opts) => {
      expect(args).toContain(tgzPath);
      expect(opts.env.DATA_DIR).toBe(dataDir);
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "9router", version: "0.6.4" }));
      fs.writeFileSync(path.join(pkgDir, "cli.js"), "// new cli v0.6.4\n");
      if (process.platform === "win32") {
        fs.writeFileSync(path.join(binDir, "9router.cmd"), "@echo new\r\n");
      } else {
        fs.writeFileSync(path.join(binDir, "9router"), "#!/bin/sh\necho new\n");
      }
      return { status: 0, stdout: "added 1 package", stderr: "" };
    };

    const res = await gh.installVerifiedTarball({
      tgzPath,
      expectedVersion: "0.6.4",
      execSyncImpl: mockExec,
      spawnSyncImpl,
      dataDir,
      workDir,
      retries: 1,
    });

    expect(res.installedPkg.version).toBe("0.6.4");
    expect(fs.existsSync(path.join(globalRoot, ".9router-YFiNtXmY"))).toBe(false);
    expect(fs.existsSync(path.join(binDir, ".9router.cmd-uYdLYDrh"))).toBe(false);
    expect(fs.existsSync(path.join(globalRoot, "other-pkg", "index.js"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "db.json"), "utf8"))).toEqual({
      providers: ["antigravity"],
      secret: "keep",
    });

    const relaunch = gh.resolveDirectRelaunchSpec({
      pkgDir: res.pkgDir,
      binDir: res.binDir,
      appPort: 20129,
      defaultPort: 20128,
      trayMode: true,
    });
    expect(relaunch.cmd).toBe(process.execPath);
    expect(relaunch.args).toEqual([path.join(pkgDir, "cli.js"), "--skip-update", "--tray", "-p", "20129"]);
    expect(relaunch.shell).toBe(false);
  });

  it("rolls back previous package and shims if npm install fails", async () => {
    const tgzPath = path.join(workDir, "9router-0.6.4.tgz");
    fs.writeFileSync(tgzPath, "tgz-bytes");

    const spawnSyncImpl = () => {
      // Simulate partial destructive failure mid-install
      fs.rmSync(path.join(pkgDir, "package.json"), { force: true });
      fs.writeFileSync(path.join(pkgDir, "cli.js"), "// broken partial\n");
      return { status: 1, stdout: "", stderr: "EBUSY: resource busy" };
    };

    await expect(
      gh.installVerifiedTarball({
        tgzPath,
        expectedVersion: "0.6.4",
        execSyncImpl: mockExec,
        spawnSyncImpl,
        dataDir,
        workDir,
        retries: 2,
        retryDelayMs: 1,
        sleepImpl: async () => {},
      })
    ).rejects.toThrow(/npm install exited with code 1/);

    const restoredPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    expect(restoredPkg.version).toBe("0.6.3");
    expect(fs.readFileSync(path.join(pkgDir, "cli.js"), "utf8")).toBe("// old cli v0.6.3\n");
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "db.json"), "utf8")).secret).toBe("keep");
  });
});

describe("appUpdater safety helpers", () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-appup-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("replaces runtime updater when file content changes even with identical byte size", () => {
    const srcDir = path.join(tempDir, "src-updater");
    const dataDir = path.join(tempDir, "data");
    const runtimeDir = path.join(dataDir, "runtime", "updater");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    const bundledUpdater = path.join(srcDir, "updater.js");
    const bundledHelper = path.join(srcDir, "githubRelease.js");
    fs.writeFileSync(bundledUpdater, "console.log('version-B');\n");
    fs.writeFileSync(bundledHelper, "module.exports = { v: 2 };\n");

    // Pre-existing cached copy with exact same byte length as bundledUpdater
    fs.writeFileSync(path.join(runtimeDir, "updater.js"), "console.log('version-A');\n");

    const targetPath = ensureRuntimeUpdater(bundledUpdater, dataDir);
    expect(targetPath).toBe(path.join(runtimeDir, "updater.js"));
    expect(fs.readFileSync(targetPath, "utf8")).toBe("console.log('version-B');\n");
    expect(fs.readFileSync(path.join(runtimeDir, "githubRelease.js"), "utf8")).toBe("module.exports = { v: 2 };\n");
  });

  it("verifies PID command line tokens to avoid killing recycled unrelated PIDs", () => {
    const unrelatedPid = process.ppid && process.ppid > 0 ? process.ppid : null;
    if (unrelatedPid) {
      expect(isExpectedProcessPid(unrelatedPid, ["mitm"], () => "C:\\Program Files\\other-app.exe")).toBe(false);
      expect(isExpectedProcessPid(unrelatedPid, ["mitm"], () => "node.exe C:\\Users\\test\\9router\\mitm\\server.js")).toBe(true);
    }
    expect(isExpectedProcessPid(process.pid, ["node"], () => "node.exe")).toBe(false);
    expect(isExpectedProcessPid(99999999, ["mitm"], () => "mitm")).toBe(false);
  });
});
