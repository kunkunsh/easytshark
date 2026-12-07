import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveCliBinary, startCliServer } from "../../packages/easytshark/bin/easytshark.mjs";
import { listTarEntries, packKunkun, validateKunkunManifest } from "../../scripts/pack-kunkun.mjs";
import { resolveTsharkServerBinary } from "../../kunkun-plugin/src/binary-resolver.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const tempDirs = [];

function makeTempDir(prefix = "easytshark-pkg-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("npm meta-package and 6 platform packages", () => {
  const expectedPlatforms = [
    { dir: "easytshark-darwin-arm64", os: "darwin", cpu: "arm64" },
    { dir: "easytshark-darwin-x64", os: "darwin", cpu: "x64" },
    { dir: "easytshark-linux-x64", os: "linux", cpu: "x64" },
    { dir: "easytshark-linux-arm64", os: "linux", cpu: "arm64" },
    { dir: "easytshark-win32-x64", os: "win32", cpu: "x64" },
    { dir: "easytshark-win32-arm64", os: "win32", cpu: "arm64" },
  ];

  it("meta-package lists all 6 platform optionalDependencies at matching version", () => {
    const metaPkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/easytshark/package.json"), "utf8"));
    assert.equal(metaPkg.name, "@kunkunsh/easytshark");
    assert.equal(metaPkg.license, "Apache-2.0");
    assert.equal(metaPkg.bin?.easytshark, "./bin/easytshark.mjs");

    for (const p of expectedPlatforms) {
      const pkgName = `@kunkunsh/${p.dir}`;
      assert.equal(metaPkg.optionalDependencies?.[pkgName], metaPkg.version);

      const platPkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages", p.dir, "package.json"), "utf8"));
      assert.equal(platPkg.name, pkgName);
      assert.equal(platPkg.version, metaPkg.version);
      assert.equal(platPkg.license, "Apache-2.0");
      assert.deepEqual(platPkg.os, [p.os]);
      assert.deepEqual(platPkg.cpu, [p.cpu]);
      assert.ok(platPkg.files.includes("bin/**"));
      assert.ok(platPkg.files.includes("checksums.json"));
      assert.ok(platPkg.files.includes("LICENSE"));
    }
  });

  it("npm pack --dry-run succeeds for all 7 packages", () => {
    const dirs = ["easytshark", ...expectedPlatforms.map((p) => p.dir)];
    for (const dir of dirs) {
      const pkgDir = join(REPO_ROOT, "packages", dir);
      const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
        cwd: pkgDir,
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.length, 1);
      assert.ok(parsed[0].files.some((f) => f.path === "package.json"));
      assert.ok(parsed[0].files.some((f) => f.path === "LICENSE"));
    }
  });
});

describe("scripts/pack-kunkun.mjs (#278 self-contained bundler)", () => {
  const allTargets = [
    { target: "darwin-arm64", platform: "darwin", arch: "arm64", libc: null, bin: "tshark_server" },
    { target: "darwin-x64", platform: "darwin", arch: "x64", libc: null, bin: "tshark_server" },
    { target: "linux-x64-gnu", platform: "linux", arch: "x64", libc: "gnu", bin: "tshark_server" },
    { target: "linux-arm64-gnu", platform: "linux", arch: "arm64", libc: "gnu", bin: "tshark_server" },
    { target: "win32-x64", platform: "win32", arch: "x64", libc: null, bin: "tshark_server.exe" },
    { target: "win32-arm64", platform: "win32", arch: "arm64", libc: null, bin: "tshark_server.exe" },
  ];

  it("produces a < 50 MiB .tgz that passes Kunkun #278 manifest & checksum verification", () => {
    const work = makeTempDir();
    const binariesDir = join(work, "binaries");
    for (const t of allTargets) {
      const dir = join(binariesDir, t.target);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, t.bin), `synthetic-binary-${t.target}\n`);
    }

    const sidecarPath = join(REPO_ROOT, "kunkun-plugin/dist/sidecar.mjs");
    if (!existsSync(sidecarPath)) {
      execFileSync("node", ["scripts/build.mjs"], { cwd: join(REPO_ROOT, "kunkun-plugin"), stdio: "pipe" });
    }

    const outFile = join(work, "easytshark-kunkun.tgz");
    const result = packKunkun({
      repoRoot: REPO_ROOT,
      binariesDir,
      allowPlaceholderWeb: true,
      strictTargets: true,
      includeResources: true,
      outFile,
    });

    assert.ok(result.sizeBytes > 0);
    assert.ok(result.sizeBytes <= 50 * 1024 * 1024, `Archive too large: ${result.sizeBytes}`);
    assert.deepEqual(result.includedTargets.sort(), allTargets.map((t) => t.target).sort());

    const tarEntries = listTarEntries(outFile);
    assert.ok(tarEntries.length > 0);
    for (const entry of tarEntries) {
      const normalized = entry.name.replace(/^\.\//, "");
      assert.ok(
        normalized === "package" || normalized.startsWith("package/"),
        `Unexpected top-level tar entry: ${entry.name}`,
      );
      assert.equal(
        /(^|\/)\._/.test(normalized),
        false,
        `Unexpected AppleDouble entry in .tgz: ${entry.name}`,
      );
      assert.equal(
        /(^|\/)PaxHeader(\/|$)/.test(normalized) || entry.typeflag === "x" || entry.typeflag === "g",
        false,
        `Unexpected PaxHeader entry in .tgz: ${entry.name} (typeflag=${entry.typeflag})`,
      );
    }

    const extracted = join(work, "extracted");
    mkdirSync(extracted, { recursive: true });
    execFileSync("tar", ["-xzf", outFile, "-C", extracted, "--strip-components=1"], { stdio: "pipe" });

    const stagedPkg = JSON.parse(readFileSync(join(extracted, "package.json"), "utf8"));
    assert.equal(stagedPkg.dependencies, undefined);
    assert.equal(stagedPkg.optionalDependencies, undefined);
    assert.ok(stagedPkg.kunkun.sidecars[0].executors.includes("node"));
    assert.ok(existsSync(join(extracted, "dist/sidecar.mjs")));
    assert.ok(existsSync(join(extracted, "dist/web/index.html")));
    assert.ok(existsSync(join(extracted, "resources/tshark_fields.db")));
    assert.ok(existsSync(join(extracted, "resources/ip2region.xdb")));
    assert.ok(existsSync(join(extracted, "checksums.json")));

    for (const t of allTargets) {
      const resolved = resolveTsharkServerBinary({
        pluginRoot: extracted,
        platform: t.platform,
        arch: t.arch,
        libc: t.libc,
        env: {},
        requireChecksum: true,
        resolvePackageJson: () => {
          throw new Error("no optionalDependencies in #278 bundle");
        },
      });
      assert.equal(resolved.source, "bundled-native");
      assert.equal(resolved.target, t.target);
      assert.equal(resolved.checksumVerified, true);
    }
  });

  it("fails closed when archive exceeds maxBytes", () => {
    const work = makeTempDir();
    const binariesDir = join(work, "binaries");
    mkdirSync(join(binariesDir, "darwin-arm64"), { recursive: true });
    writeFileSync(join(binariesDir, "darwin-arm64", "tshark_server"), "synthetic");

    const outFile = join(work, "too-big.tgz");
    assert.throws(
      () =>
        packKunkun({
          repoRoot: REPO_ROOT,
          binariesDir,
          allowPlaceholderWeb: true,
          includeResources: false,
          outFile,
          maxBytes: 128,
        }),
      /exceeds limit/,
    );
    assert.equal(existsSync(outFile), false);
  });

  it("fails closed when strictTargets is enabled and a declared target binary is missing", () => {
    const work = makeTempDir();
    const binariesDir = join(work, "binaries");
    mkdirSync(join(binariesDir, "darwin-arm64"), { recursive: true });
    writeFileSync(join(binariesDir, "darwin-arm64", "tshark_server"), "synthetic");

    assert.throws(
      () =>
        packKunkun({
          repoRoot: REPO_ROOT,
          binariesDir,
          allowPlaceholderWeb: true,
          includeResources: false,
          strictTargets: true,
          outFile: join(work, "incomplete.tgz"),
        }),
      /Missing native binaries for declared targets/,
    );
  });

  it("validateKunkunManifest rejects unbundled dependencies or optionalDependencies", () => {
    assert.throws(
      () =>
        validateKunkunManifest({
          dependencies: { lodash: "^4.17.21" },
          kunkun: { sidecars: [{ executors: ["node"] }], platforms: { targets: { "darwin-arm64": ["native/darwin-arm64/**"] } } },
        }),
      /0 dependencies and 0 optionalDependencies/,
    );
    assert.throws(
      () =>
        validateKunkunManifest({
          optionalDependencies: { "@kunkunsh/easytshark-darwin-arm64": "0.1.0" },
          kunkun: { sidecars: [{ executors: ["node"] }], platforms: { targets: { "darwin-arm64": ["native/darwin-arm64/**"] } } },
        }),
      /0 dependencies and 0 optionalDependencies/,
    );
  });
});

describe("packages/easytshark/bin/easytshark.mjs CLI launcher", () => {
  it("resolves mock platform package via optionalDependencies and verifies checksum", () => {
    const work = makeTempDir();
    const optPkgDir = join(work, "node_modules/@kunkunsh/easytshark-darwin-arm64");
    mkdirSync(join(optPkgDir, "bin"), { recursive: true });
    const pkgJson = join(optPkgDir, "package.json");
    const binPath = join(optPkgDir, "bin/tshark_server");
    writeFileSync(pkgJson, JSON.stringify({ name: "@kunkunsh/easytshark-darwin-arm64", version: "0.1.0" }));
    writeFileSync(binPath, "#!/bin/sh\necho ok\n");
    const sha = createHash("sha256").update(readFileSync(binPath)).digest("hex");
    writeFileSync(join(optPkgDir, "checksums.json"), JSON.stringify({ "bin/tshark_server": sha }));

    const resolved = resolveCliBinary({
      pkgRoot: work,
      platform: "darwin",
      arch: "arm64",
      env: {},
      requireChecksum: true,
      resolvePackageJson: (name) => {
        if (name === "@kunkunsh/easytshark-darwin-arm64") return pkgJson;
        throw new Error("not found");
      },
    });
    assert.equal(resolved.source, "optional-dependency");
    assert.equal(resolved.binaryPath, binPath);
    assert.equal(resolved.checksumVerified, true);

    // Tamper binary and verify fail-closed checksum error
    writeFileSync(binPath, "#!/bin/sh\necho tampered\n");
    assert.throws(
      () =>
        resolveCliBinary({
          pkgRoot: work,
          platform: "darwin",
          arch: "arm64",
          env: {},
          resolvePackageJson: () => pkgJson,
        }),
      /SHA-256 mismatch/,
    );
  });

  it("fails closed by default when checksums.json is missing or lacks entry for non-env binary", async () => {
    const work = makeTempDir();
    const optPkgDir = join(work, "node_modules/@kunkunsh/easytshark-darwin-arm64");
    mkdirSync(join(optPkgDir, "bin"), { recursive: true });
    const pkgJson = join(optPkgDir, "package.json");
    const binPath = join(optPkgDir, "bin/tshark_server");
    writeFileSync(pkgJson, JSON.stringify({ name: "@kunkunsh/easytshark-darwin-arm64", version: "0.1.0" }));
    writeFileSync(binPath, "#!/bin/sh\necho ok\n");

    assert.throws(
      () =>
        resolveCliBinary({
          pkgRoot: work,
          platform: "darwin",
          arch: "arm64",
          env: {},
          resolvePackageJson: () => pkgJson,
        }),
      /Required checksums file not found/,
    );

    await assert.rejects(
      () =>
        startCliServer({
          pkgRoot: work,
          webDir: join(work, "web"),
          dataDir: join(work, "data"),
          port: 0,
          binaryOptions: {
            env: {},
            resolvePackageJson: () => pkgJson,
          },
        }),
      /Required checksums file not found/,
    );

    // Explicit dev bypass allows running without checksums.json
    const bypassed = resolveCliBinary({
      pkgRoot: work,
      platform: "darwin",
      arch: "arm64",
      env: { EASYTSHARK_ALLOW_UNVERIFIED_BIN: "1" },
      resolvePackageJson: () => pkgJson,
    });
    assert.equal(bypassed.checksumVerified, false);

    // Empty checksums.json (missing entry) also fails closed by default
    writeFileSync(join(optPkgDir, "checksums.json"), JSON.stringify({}));
    assert.throws(
      () =>
        resolveCliBinary({
          pkgRoot: work,
          platform: "darwin",
          arch: "arm64",
          env: {},
          resolvePackageJson: () => pkgJson,
        }),
      /No checksum entry found/,
    );

    // Env override (source === "env") does not require checksums.json by default
    const envResolved = resolveCliBinary({
      pkgRoot: work,
      platform: "darwin",
      arch: "arm64",
      env: { EASYTSHARK_SERVER_BIN: binPath },
    });
    assert.equal(envResolved.source, "env");
    assert.equal(envResolved.checksumVerified, false);
  });

  it("starts local HTTP server, serves static web assets, and proxies /api/* to mock tshark_server", async () => {
    const work = makeTempDir();
    const webDir = join(work, "web");
    const dataDir = join(work, "data");
    mkdirSync(webDir, { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<html>EasyTshark CLI</html>");

    const optPkgDir = join(work, "node_modules/@kunkunsh/easytshark-mock");
    mkdirSync(join(optPkgDir, "bin"), { recursive: true });
    const pkgJson = join(optPkgDir, "package.json");
    const mockBinName = process.platform === "win32" ? "tshark_server.exe" : "tshark_server";
    const mockBin = join(optPkgDir, "bin", mockBinName);
    writeFileSync(pkgJson, JSON.stringify({ name: "@kunkunsh/easytshark-mock", version: "0.1.0" }));

    writeFileSync(
      mockBin,
      [
        "#!/usr/bin/env node",
        'const http = require("node:http");',
        "const srv = http.createServer((req, res) => {",
        '  res.writeHead(200, { "content-type": "application/json" });',
        '  res.end(JSON.stringify({ code: 0, url: req.url }));',
        "});",
        'srv.listen(0, "127.0.0.1", () => {',
        "  const addr = srv.address();",
        "  console.log(`EASYTSHARK_PORT=${addr.port}`);",
        "});",
      ].join("\n"),
    );
    chmodSync(mockBin, 0o755);
    const mockSha = createHash("sha256").update(readFileSync(mockBin)).digest("hex");
    writeFileSync(join(optPkgDir, "checksums.json"), JSON.stringify({ [`bin/${mockBinName}`]: mockSha }));

    const instance = await startCliServer({
      pkgRoot: work,
      webDir,
      dataDir,
      port: 0,
      binaryOptions: {
        env: {},
        resolvePackageJson: () => pkgJson,
      },
    });

    try {
      const readyRes = await fetch(`http://127.0.0.1:${instance.port}/__ready`);
      assert.equal(readyRes.status, 200);
      const readyJson = await readyRes.json();
      assert.equal(readyJson.ok, true);

      const htmlRes = await fetch(`http://127.0.0.1:${instance.port}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /EasyTshark CLI/);

      const apiRes = await fetch(`http://127.0.0.1:${instance.port}/api/getWorkStatus`);
      assert.equal(apiRes.status, 200);
      const apiJson = await apiRes.json();
      assert.equal(apiJson.code, 0);
      assert.equal(apiJson.url, "/api/getWorkStatus");
    } finally {
      await instance.close();
    }
  });
});
