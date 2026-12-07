import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export type PlatformTarget =
  | "darwin-arm64"
  | "darwin-x64"
  | "linux-arm64-gnu"
  | "linux-x64-gnu"
  | "linux-arm64-musl"
  | "linux-x64-musl"
  | "win32-arm64"
  | "win32-x64";

export interface ResolveBinaryOptions {
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  libc?: "gnu" | "musl" | null;
  requireChecksum?: boolean;
  checksumsPath?: string;
  resolvePackageJson?: (packageName: string) => string;
}

export interface ResolvedBinary {
  binaryPath: string;
  source: "env" | "optional-dependency" | "bundled-native";
  target: PlatformTarget;
  sha256: string;
  checksumVerified: boolean;
}

export class BinaryResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BinaryResolutionError";
  }
}

export class BinaryChecksumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BinaryChecksumError";
  }
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function detectLinuxLibc(): "gnu" | "musl" {
  try {
    const report = process.report?.getReport?.() as
      | {
          header?: { glibcVersionRuntime?: string };
          sharedObjects?: string[];
        }
      | undefined;
    if (report?.header?.glibcVersionRuntime) {
      return "gnu";
    }
    if (report?.sharedObjects?.some((p) => /ld-musl-|libc\.musl-/.test(p))) {
      return "musl";
    }
  } catch {
    // Fallback to gnu when process.report is unavailable.
  }
  return "gnu";
}

export function getPlatformTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  libc: "gnu" | "musl" | null = platform === "linux" ? detectLinuxLibc() : null,
): PlatformTarget {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return `darwin-${arch}`;
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
    return `win32-${arch}`;
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    const resolvedLibc = libc ?? "gnu";
    return `linux-${arch}-${resolvedLibc}`;
  }
  throw new BinaryResolutionError(`Unsupported platform/arch: ${platform}/${arch}`);
}

export function getOptionalPackageNames(
  platform: NodeJS.Platform,
  arch: string,
  target: PlatformTarget,
): string[] {
  const names: string[] = [];
  if (platform === "linux") {
    names.push(`@kunkunsh/easytshark-${target}`);
  }
  names.push(`@kunkunsh/easytshark-${platform}-${arch}`);
  return names;
}

function pathExistsLstat(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function assertRegularFile(filePath: string, label: string): void {
  let lstat;
  try {
    lstat = lstatSync(filePath);
  } catch {
    throw new BinaryResolutionError(`${label} does not exist: ${filePath}`);
  }
  if (!lstat.isFile() && !lstat.isSymbolicLink()) {
    throw new BinaryResolutionError(`${label} is not a file: ${filePath}`);
  }
  let targetStat;
  try {
    targetStat = statSync(filePath);
  } catch {
    throw new BinaryResolutionError(`${label} is a broken symlink: ${filePath}`);
  }
  if (!targetStat.isFile()) {
    throw new BinaryResolutionError(`${label} is not a regular file: ${filePath}`);
  }
}

function assertContainedRegularFile(filePath: string, containmentRoot: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    throw new BinaryResolutionError(`${label} does not exist: ${filePath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new BinaryResolutionError(`${label} must not be a symlink: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new BinaryResolutionError(`${label} is not a regular file: ${filePath}`);
  }

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(containmentRoot);
    realFile = realpathSync(filePath);
  } catch (err) {
    throw new BinaryResolutionError(
      `${label} failed realpath containment check: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!realFile.startsWith(realRoot + sep)) {
    throw new BinaryResolutionError(`${label} escapes containment root (${realRoot}): ${realFile}`);
  }
}

export function computeFileSha256(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function constantTimeHexEqual(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex.toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function loadChecksums(checksumsPath: string): Record<string, string> | null {
  if (!existsSync(checksumsPath)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(checksumsPath, "utf8"));
  } catch (err) {
    throw new BinaryChecksumError(
      `Failed to parse checksums file ${checksumsPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BinaryChecksumError(`Invalid checksums.json format at ${checksumsPath}`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== "string" || !SHA256_HEX_RE.test(v.toLowerCase())) {
      throw new BinaryChecksumError(`Invalid SHA-256 digest for "${k}" in ${checksumsPath}`);
    }
    out[k] = v.toLowerCase();
  }
  return out;
}

function findExpectedDigest(
  checksums: Record<string, string>,
  binaryPath: string,
  target: PlatformTarget,
  pluginRoot: string,
): string | undefined {
  const relFromRoot = relative(pluginRoot, binaryPath).replace(/\\/g, "/");
  const candidates = [relFromRoot, target, basename(binaryPath)];
  for (const key of candidates) {
    const digest = checksums[key];
    if (digest !== undefined) {
      return digest;
    }
  }
  return undefined;
}

export function resolveTsharkServerBinary(options: ResolveBinaryOptions = {}): ResolvedBinary {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = getPlatformTarget(platform, arch, options.libc);
  const pluginRoot = resolve(options.pluginRoot ?? process.cwd());
  const binaryName = platform === "win32" ? "tshark_server.exe" : "tshark_server";

  let binaryPath: string | null = null;
  let source: ResolvedBinary["source"] | null = null;
  let pkgChecksumsPath: string | null = null;
  const checked: string[] = [];

  // 1. EASYTSHARK_SERVER_BIN environment override
  const envOverride = env["EASYTSHARK_SERVER_BIN"]?.trim();
  if (envOverride) {
    const resolvedEnvPath = resolve(envOverride);
    assertRegularFile(resolvedEnvPath, "EASYTSHARK_SERVER_BIN");
    binaryPath = resolvedEnvPath;
    source = "env";
  }

  // 2. npm optionalDependencies (@kunkunsh/easytshark-<platform>-<arch>)
  if (!binaryPath) {
    const require = createRequire(import.meta.url);
    const resolvePkg = options.resolvePackageJson ?? ((pkgName: string) => require.resolve(`${pkgName}/package.json`));
    for (const pkgName of getOptionalPackageNames(platform, arch, target)) {
      checked.push(`optionalDependency:${pkgName}`);
      let pkgJsonPath: string;
      try {
        pkgJsonPath = resolvePkg(pkgName);
      } catch {
        // Package not installed; continue to fallback.
        continue;
      }
      const pkgDir = dirname(pkgJsonPath);
      const candidate = join(pkgDir, "bin", binaryName);
      if (pathExistsLstat(candidate)) {
        assertContainedRegularFile(candidate, pkgDir, `optionalDependency ${pkgName} binary`);
        binaryPath = candidate;
        source = "optional-dependency";
        pkgChecksumsPath = join(pkgDir, "checksums.json");
        break;
      }
    }
  }

  // 3. Kunkun #278 bundled path: <pluginRoot>/native/<target>/tshark_server[.exe]
  if (!binaryPath) {
    const bundledCandidate = join(pluginRoot, "native", target, binaryName);
    checked.push(bundledCandidate);
    if (pathExistsLstat(bundledCandidate)) {
      assertContainedRegularFile(bundledCandidate, pluginRoot, "Bundled native binary");
      binaryPath = bundledCandidate;
      source = "bundled-native";
    }
  }

  if (!binaryPath || !source) {
    throw new BinaryResolutionError(
      `Unable to locate ${binaryName} for ${target}. Checked: EASYTSHARK_SERVER_BIN, ${checked.join(", ")}`,
    );
  }

  const actualSha256 = computeFileSha256(binaryPath);
  const checksumsPath =
    options.checksumsPath ??
    (pkgChecksumsPath && existsSync(pkgChecksumsPath) ? pkgChecksumsPath : join(pluginRoot, "checksums.json"));

  const checksums = loadChecksums(checksumsPath);
  let checksumVerified = false;

  if (checksums) {
    const expected = findExpectedDigest(checksums, binaryPath, target, pluginRoot);
    if (expected) {
      if (!constantTimeHexEqual(actualSha256, expected)) {
        throw new BinaryChecksumError(
          `SHA-256 mismatch for ${binaryPath}: expected ${expected}, got ${actualSha256}`,
        );
      }
      checksumVerified = true;
    } else if (options.requireChecksum) {
      throw new BinaryChecksumError(`No checksum entry found for ${binaryPath} (${target}) in ${checksumsPath}`);
    }
  } else if (options.requireChecksum) {
    throw new BinaryChecksumError(`Required checksums file not found: ${checksumsPath}`);
  }

  return {
    binaryPath,
    source,
    target,
    sha256: actualSha256,
    checksumVerified,
  };
}

export function resolveResourceDir(pluginRoot: string): string | undefined {
  const candidates = [join(pluginRoot, "resources"), join(pluginRoot, "..", "resources")];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir;
    }
  }
  return undefined;
}
