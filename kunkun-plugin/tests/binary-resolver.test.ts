import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BinaryChecksumError,
  BinaryResolutionError,
  computeFileSha256,
  resolveTsharkServerBinary,
} from "../src/binary-resolver.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "easytshark-resolver-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveTsharkServerBinary", () => {
  it("prefers EASYTSHARK_SERVER_BIN env override over optionalDependencies and bundled native path", () => {
    const root = makeTempDir();
    const envBin = join(root, "custom-tshark");
    writeFileSync(envBin, "#!/bin/sh\necho env\n");

    const bundledDir = join(root, "native", "darwin-arm64");
    mkdirSync(bundledDir, { recursive: true });
    writeFileSync(join(bundledDir, "tshark_server"), "#!/bin/sh\necho bundled\n");

    const resolved = resolveTsharkServerBinary({
      pluginRoot: root,
      platform: "darwin",
      arch: "arm64",
      env: { EASYTSHARK_SERVER_BIN: envBin },
    });

    expect(resolved.source).toBe("env");
    expect(resolved.binaryPath).toBe(envBin);
    expect(resolved.target).toBe("darwin-arm64");
  });

  it("fails closed when EASYTSHARK_SERVER_BIN points to a missing file", () => {
    const root = makeTempDir();
    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "darwin",
        arch: "arm64",
        env: { EASYTSHARK_SERVER_BIN: join(root, "does-not-exist") },
      }),
    ).toThrow(BinaryResolutionError);
  });

  it("resolves npm optionalDependencies package before bundled native path", () => {
    const root = makeTempDir();
    const optPkgDir = join(root, "node_modules", "@kunkunsh", "easytshark-darwin-arm64");
    mkdirSync(join(optPkgDir, "bin"), { recursive: true });
    const optPkgJson = join(optPkgDir, "package.json");
    const optBin = join(optPkgDir, "bin", "tshark_server");
    writeFileSync(optPkgJson, JSON.stringify({ name: "@kunkunsh/easytshark-darwin-arm64", version: "0.1.0" }));
    writeFileSync(optBin, "#!/bin/sh\necho opt\n");

    const bundledDir = join(root, "native", "darwin-arm64");
    mkdirSync(bundledDir, { recursive: true });
    writeFileSync(join(bundledDir, "tshark_server"), "#!/bin/sh\necho bundled\n");

    const resolved = resolveTsharkServerBinary({
      pluginRoot: root,
      platform: "darwin",
      arch: "arm64",
      env: {},
      resolvePackageJson: (pkgName) => {
        if (pkgName === "@kunkunsh/easytshark-darwin-arm64") return optPkgJson;
        throw new Error("not found");
      },
    });

    expect(resolved.source).toBe("optional-dependency");
    expect(resolved.binaryPath).toBe(optBin);
  });

  it("falls back to #278 bundled native/<target>/tshark_server[.exe]", () => {
    const root = makeTempDir();
    const bundledDir = join(root, "native", "win32-x64");
    mkdirSync(bundledDir, { recursive: true });
    const winBin = join(bundledDir, "tshark_server.exe");
    writeFileSync(winBin, "MZ-stub");

    const resolved = resolveTsharkServerBinary({
      pluginRoot: root,
      platform: "win32",
      arch: "x64",
      env: {},
      resolvePackageJson: () => {
        throw new Error("not installed");
      },
    });

    expect(resolved.source).toBe("bundled-native");
    expect(resolved.binaryPath).toBe(winBin);
    expect(resolved.target).toBe("win32-x64");
  });

  it("verifies SHA-256 checksum and fails closed on mismatch", () => {
    const root = makeTempDir();
    const bundledDir = join(root, "native", "linux-x64-gnu");
    mkdirSync(bundledDir, { recursive: true });
    const binPath = join(bundledDir, "tshark_server");
    writeFileSync(binPath, "binary-contents-v1");

    const validHash = computeFileSha256(binPath);
    const checksumsPath = join(root, "checksums.json");
    writeFileSync(
      checksumsPath,
      JSON.stringify({
        "native/linux-x64-gnu/tshark_server": validHash,
      }),
    );

    const ok = resolveTsharkServerBinary({
      pluginRoot: root,
      platform: "linux",
      arch: "x64",
      libc: "gnu",
      env: {},
      requireChecksum: true,
      resolvePackageJson: () => {
        throw new Error("not installed");
      },
    });
    expect(ok.checksumVerified).toBe(true);
    expect(ok.sha256).toBe(validHash);

    // Tamper with binary -> must throw BinaryChecksumError
    writeFileSync(binPath, "tampered-binary");
    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "linux",
        arch: "x64",
        libc: "gnu",
        env: {},
        requireChecksum: true,
        resolvePackageJson: () => {
          throw new Error("not installed");
        },
      }),
    ).toThrow(BinaryChecksumError);
  });

  it("fails closed when requireChecksum is true and checksums.json is missing", () => {
    const root = makeTempDir();
    const bundledDir = join(root, "native", "darwin-arm64");
    mkdirSync(bundledDir, { recursive: true });
    writeFileSync(join(bundledDir, "tshark_server"), "stub");

    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "darwin",
        arch: "arm64",
        env: {},
        requireChecksum: true,
        resolvePackageJson: () => {
          throw new Error("not installed");
        },
      }),
    ).toThrow(BinaryChecksumError);
  });

  it("rejects symlinks for bundled-native and optional-dependency binaries", () => {
    const root = makeTempDir();
    const targetFile = join(root, "real-binary");
    writeFileSync(targetFile, "#!/bin/sh\necho real\n");

    const bundledDir = join(root, "native", "darwin-arm64");
    mkdirSync(bundledDir, { recursive: true });
    symlinkSync(targetFile, join(bundledDir, "tshark_server"));

    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "darwin",
        arch: "arm64",
        env: {},
        resolvePackageJson: () => {
          throw new Error("not installed");
        },
      }),
    ).toThrow(BinaryResolutionError);

    const optPkgDir = join(root, "node_modules", "@kunkunsh", "easytshark-darwin-arm64");
    mkdirSync(join(optPkgDir, "bin"), { recursive: true });
    const optPkgJson = join(optPkgDir, "package.json");
    writeFileSync(optPkgJson, JSON.stringify({ name: "@kunkunsh/easytshark-darwin-arm64", version: "0.1.0" }));
    symlinkSync(targetFile, join(optPkgDir, "bin", "tshark_server"));

    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "darwin",
        arch: "arm64",
        env: {},
        resolvePackageJson: (pkgName) => {
          if (pkgName === "@kunkunsh/easytshark-darwin-arm64") return optPkgJson;
          throw new Error("not found");
        },
      }),
    ).toThrow(BinaryResolutionError);
  });

  it("rejects bundled-native when an intermediate directory symlink escapes pluginRoot", () => {
    const root = makeTempDir();
    const outsideDir = makeTempDir();
    writeFileSync(join(outsideDir, "tshark_server"), "#!/bin/sh\necho outside\n");

    mkdirSync(join(root, "native"), { recursive: true });
    symlinkSync(outsideDir, join(root, "native", "darwin-arm64"));

    expect(() =>
      resolveTsharkServerBinary({
        pluginRoot: root,
        platform: "darwin",
        arch: "arm64",
        env: {},
        resolvePackageJson: () => {
          throw new Error("not installed");
        },
      }),
    ).toThrow(BinaryResolutionError);
  });
});
