#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MiB (Kunkun #278 DISTRIBUTION_LIMITS.maxArchiveBytes)

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, "..");

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
}

export function listTarEntries(tgzPath) {
  const tarBuf = gunzipSync(readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const typeflag = String.fromCharCode(header[156]);
    const sizeOctal = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0;
    entries.push({ name, typeflag, size });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function validateKunkunManifest(pkg) {
  if (!pkg || typeof pkg !== "object") {
    throw new Error("Invalid kunkun-plugin/package.json");
  }
  const deps = Object.keys(pkg.dependencies ?? {});
  const optDeps = Object.keys(pkg.optionalDependencies ?? {});
  if (deps.length > 0 || optDeps.length > 0) {
    throw new Error(
      `Kunkun #278 bundle must have 0 dependencies and 0 optionalDependencies (found deps=${deps.join(",")}, optional=${optDeps.join(",")})`,
    );
  }
  const sidecar0 = pkg.kunkun?.sidecars?.[0];
  if (!sidecar0 || !Array.isArray(sidecar0.executors) || !sidecar0.executors.includes("node")) {
    throw new Error('kunkun.sidecars[0].executors must include "node"');
  }
  const targets = Object.keys(pkg.kunkun?.platforms?.targets ?? {});
  if (targets.length === 0) {
    throw new Error("kunkun.platforms.targets must declare at least one target");
  }
  return targets;
}

export function packKunkun(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const pluginDir = resolve(options.pluginDir ?? join(repoRoot, "kunkun-plugin"));
  const outFile = resolve(options.outFile ?? join(repoRoot, "dist", "easytshark-kunkun.tgz"));
  const maxBytes = options.maxBytes ?? MAX_ARCHIVE_BYTES;
  const allowPlaceholderWeb = Boolean(options.allowPlaceholderWeb);
  const strictTargets = Boolean(options.strictTargets);
  const includeResources = options.includeResources ?? true;

  const rawPkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
  const declaredTargets = validateKunkunManifest(rawPkg);

  const sidecarPath = resolve(options.sidecarPath ?? join(pluginDir, "dist", "sidecar.mjs"));
  if (!existsSync(sidecarPath)) {
    throw new Error(`Missing built sidecar at ${sidecarPath}. Run pnpm --dir kunkun-plugin build first.`);
  }

  const webDir = options.webDir
    ? resolve(options.webDir)
    : join(repoRoot, "easytshark-frontend", "build");
  const hasWebDir = existsSync(webDir);
  if (!hasWebDir && !allowPlaceholderWeb) {
    throw new Error(
      `Missing built frontend at ${webDir}. Build easytshark-frontend or pass --allow-placeholder-web.`,
    );
  }

  const binariesDir = options.binariesDir ? resolve(options.binariesDir) : null;
  if (!binariesDir || !existsSync(binariesDir)) {
    throw new Error(`Missing --binaries-dir directory: ${binariesDir ?? "(not provided)"}`);
  }

  const stagingRoot = mkdtempSync(join(tmpdir(), "easytshark-pack-"));
  const pkgStageDir = join(stagingRoot, "package");

  try {
    mkdirSync(join(pkgStageDir, "dist", "web"), { recursive: true });
    mkdirSync(join(pkgStageDir, "resources"), { recursive: true });

    // 1. Clean package.json (no devDependencies, no dependencies, no optionalDependencies)
    const stagedPkg = {
      name: rawPkg.name,
      version: rawPkg.version,
      type: rawPkg.type ?? "module",
      license: rawPkg.license ?? "Apache-2.0",
      description: rawPkg.description,
      kunkun: rawPkg.kunkun,
    };
    writeFileSync(join(pkgStageDir, "package.json"), JSON.stringify(stagedPkg, null, 2) + "\n");

    const licensePath = join(repoRoot, "LICENSE");
    if (existsSync(licensePath)) {
      copyFileSync(licensePath, join(pkgStageDir, "LICENSE"));
    }

    // 2. dist/sidecar.mjs
    copyFileSync(sidecarPath, join(pkgStageDir, "dist", "sidecar.mjs"));

    // 3. dist/web/
    if (hasWebDir) {
      cpSync(webDir, join(pkgStageDir, "dist", "web"), { recursive: true });
    } else {
      writeFileSync(
        join(pkgStageDir, "dist", "web", "index.html"),
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>EasyTshark</title></head><body>EasyTshark</body></html>\n",
      );
    }

    // 4. Deduplicated shared resources/
    if (includeResources) {
      const fieldsCandidates = [
        join(repoRoot, "easytshark-server-cpp", "tshark_server", "tshark_fields.db"),
        join(repoRoot, "easytshark-frontend", "resources", "tshark_mac", "tshark_fields.db"),
      ];
      const fieldsDb = fieldsCandidates.find((p) => existsSync(p));
      if (fieldsDb) {
        copyFileSync(fieldsDb, join(pkgStageDir, "resources", "tshark_fields.db"));
      }

      const ip2regionPath = join(
        repoRoot,
        "easytshark-server-cpp",
        "tshark_server",
        "third_library",
        "ip2region",
        "ip2region.xdb",
      );
      if (existsSync(ip2regionPath)) {
        copyFileSync(ip2regionPath, join(pkgStageDir, "resources", "ip2region.xdb"));
      }
    }

    // 5. native/<target>/tshark_server[.exe] + checksums.json
    const checksums = {};
    const includedTargets = [];
    const missingTargets = [];

    for (const target of declaredTargets) {
      const binName = target.startsWith("win32-") ? "tshark_server.exe" : "tshark_server";
      const candidates = [
        join(binariesDir, target, binName),
        join(binariesDir, "native", target, binName),
      ];
      const srcBin = candidates.find((p) => existsSync(p));
      if (!srcBin) {
        missingTargets.push(target);
        continue;
      }
      const destDir = join(pkgStageDir, "native", target);
      mkdirSync(destDir, { recursive: true });
      const destBin = join(destDir, binName);
      copyFileSync(srcBin, destBin);
      if (!target.startsWith("win32-")) {
        chmodSync(destBin, 0o755);
      }
      const relKey = `native/${target}/${binName}`;
      checksums[relKey] = sha256File(destBin);
      includedTargets.push(target);
    }

    if (strictTargets && missingTargets.length > 0) {
      throw new Error(`Missing native binaries for declared targets: ${missingTargets.join(", ")}`);
    }
    if (includedTargets.length === 0) {
      throw new Error(`No native binaries found in ${binariesDir} for any declared target`);
    }

    writeFileSync(join(pkgStageDir, "checksums.json"), JSON.stringify(checksums, null, 2) + "\n");

    // 6. Create gzipped .tgz with standard package/ prefix (no AppleDouble/PaxHeader metadata)
    mkdirSync(dirname(outFile), { recursive: true });
    const tarArgs = ["--format", "ustar"];
    if (process.platform === "darwin") {
      tarArgs.push("--no-xattrs", "--no-mac-metadata");
    }
    tarArgs.push("-czf", outFile, "-C", stagingRoot, "package");
    execFileSync("tar", tarArgs, {
      stdio: "pipe",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });

    const entries = listTarEntries(outFile);
    for (const entry of entries) {
      const normalized = entry.name.replace(/^\.\//, "");
      const isForbidden =
        /(^|\/)\._/.test(normalized) ||
        /(^|\/)PaxHeader(\/|$)/.test(normalized) ||
        entry.typeflag === "x" ||
        entry.typeflag === "g";
      const isUnderPackage = normalized === "package" || normalized.startsWith("package/");
      if (isForbidden || !isUnderPackage) {
        rmSync(outFile, { force: true });
        throw new Error(
          `Archive ${outFile} contains invalid tar entry "${entry.name}" (typeflag=${entry.typeflag})`,
        );
      }
    }

    const sizeBytes = statSync(outFile).size;
    if (sizeBytes > maxBytes) {
      rmSync(outFile, { force: true });
      throw new Error(
        `Archive ${outFile} exceeds limit: ${sizeBytes} bytes > ${maxBytes} bytes (${(sizeBytes / (1024 * 1024)).toFixed(2)} MiB)`,
      );
    }

    return {
      outFile,
      sizeBytes,
      maxBytes,
      includedTargets,
      missingTargets,
      checksums,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--binaries-dir" && argv[i + 1]) {
      opts.binariesDir = argv[++i];
    } else if (arg === "--web-dir" && argv[i + 1]) {
      opts.webDir = argv[++i];
    } else if (arg === "--sidecar-path" && argv[i + 1]) {
      opts.sidecarPath = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outFile = argv[++i];
    } else if (arg === "--max-bytes" && argv[i + 1]) {
      opts.maxBytes = Number(argv[++i]);
    } else if (arg === "--allow-placeholder-web") {
      opts.allowPlaceholderWeb = true;
    } else if (arg === "--strict-targets") {
      opts.strictTargets = true;
    } else if (arg === "--no-resources") {
      opts.includeResources = false;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/pack-kunkun.mjs --binaries-dir <dir> [options]",
        "",
        "Options:",
        "  --binaries-dir <dir>        Directory containing <target>/tshark_server[.exe]",
        "  --web-dir <dir>             Built frontend directory (default: easytshark-frontend/build)",
        "  --sidecar-path <path>       Built sidecar entry (default: kunkun-plugin/dist/sidecar.mjs)",
        "  --out <path>                Output .tgz path (default: dist/easytshark-kunkun.tgz)",
        "  --max-bytes <n>             Maximum archive size in bytes (default: 52428800)",
        "  --allow-placeholder-web     Use minimal index.html if frontend build is absent",
        "  --strict-targets            Fail if any kunkun.platforms.targets binary is missing",
        "  --no-resources              Skip copying shared resources/ databases",
      ].join("\n"),
    );
    process.exit(0);
  }
  const result = packKunkun(opts);
  const mib = (result.sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[pack-kunkun] created ${result.outFile} (${mib} MiB, targets=${result.includedTargets.join(",")})`,
  );
}
