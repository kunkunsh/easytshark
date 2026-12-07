#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const EASYTSHARK_PORT_RE = /^EASYTSHARK_PORT=(\d+)\s*$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_BODY_BYTES = 128 * 1024 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 60_000;

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailers",
  "upgrade",
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function detectLinuxLibc() {
  try {
    const report = process.report?.getReport?.();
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
  platform = process.platform,
  arch = process.arch,
  libc = platform === "linux" ? detectLinuxLibc() : null,
) {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return `darwin-${arch}`;
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
    return `win32-${arch}`;
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return `linux-${arch}-${libc ?? "gnu"}`;
  }
  throw new Error(`Unsupported platform/arch: ${platform}/${arch}`);
}

export function getOptionalPackageNames(platform, arch, target) {
  const names = [];
  if (platform === "linux") {
    names.push(`@kunkunsh/easytshark-${target}`);
  }
  names.push(`@kunkunsh/easytshark-${platform}-${arch}`);
  return names;
}

function pathExistsLstat(filePath) {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function assertRegularFile(filePath, label) {
  let lstat;
  try {
    lstat = lstatSync(filePath);
  } catch {
    throw new Error(`${label} does not exist: ${filePath}`);
  }
  if (!lstat.isFile() && !lstat.isSymbolicLink()) {
    throw new Error(`${label} is not a file: ${filePath}`);
  }
  const targetStat = statSync(filePath);
  if (!targetStat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
}

function assertContainedRegularFile(filePath, containmentRoot, label) {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  const realRoot = realpathSync(containmentRoot);
  const realFile = realpathSync(filePath);
  if (!realFile.startsWith(realRoot + sep)) {
    throw new Error(`${label} escapes containment root (${realRoot}): ${realFile}`);
  }
}

function computeFileSha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function constantTimeHexEqual(actualHex, expectedHex) {
  const a = Buffer.from(actualHex.toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function loadChecksums(checksumsPath) {
  if (!existsSync(checksumsPath)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(checksumsPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid checksums.json format at ${checksumsPath}`);
  }
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== "string" || !SHA256_HEX_RE.test(v.toLowerCase())) {
      throw new Error(`Invalid SHA-256 digest for "${k}" in ${checksumsPath}`);
    }
    out[k] = v.toLowerCase();
  }
  return out;
}

function findExpectedDigest(checksums, binaryPath, target, rootDir) {
  const relFromRoot = relative(rootDir, binaryPath).replace(/\\/g, "/");
  for (const key of [relFromRoot, target, basename(binaryPath)]) {
    if (checksums[key] !== undefined) {
      return checksums[key];
    }
  }
  return undefined;
}

export function resolveCliBinary(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = getPlatformTarget(platform, arch, options.libc);
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(options.pkgRoot ?? resolve(here, ".."));
  const binaryName = platform === "win32" ? "tshark_server.exe" : "tshark_server";

  let binaryPath = null;
  let source = null;
  let pkgDirFound = null;
  const checked = [];

  const envOverride = env.EASYTSHARK_SERVER_BIN?.trim();
  if (envOverride) {
    const resolvedEnvPath = resolve(envOverride);
    assertRegularFile(resolvedEnvPath, "EASYTSHARK_SERVER_BIN");
    binaryPath = resolvedEnvPath;
    source = "env";
  }

  if (!binaryPath) {
    const require = createRequire(import.meta.url);
    const resolvePkg = options.resolvePackageJson ?? ((pkgName) => require.resolve(`${pkgName}/package.json`));
    for (const pkgName of getOptionalPackageNames(platform, arch, target)) {
      checked.push(`optionalDependency:${pkgName}`);
      let pkgJsonPath;
      try {
        pkgJsonPath = resolvePkg(pkgName);
      } catch {
        continue;
      }
      const pkgDir = dirname(pkgJsonPath);
      const candidate = join(pkgDir, "bin", binaryName);
      if (pathExistsLstat(candidate)) {
        assertContainedRegularFile(candidate, pkgDir, `optionalDependency ${pkgName} binary`);
        binaryPath = candidate;
        source = "optional-dependency";
        pkgDirFound = pkgDir;
        break;
      }
    }
  }

  if (!binaryPath) {
    const bundledCandidate = join(pkgRoot, "native", target, binaryName);
    checked.push(bundledCandidate);
    if (pathExistsLstat(bundledCandidate)) {
      assertContainedRegularFile(bundledCandidate, pkgRoot, "Bundled native binary");
      binaryPath = bundledCandidate;
      source = "bundled-native";
    }
  }

  if (!binaryPath || !source) {
    throw new Error(
      `Unable to locate ${binaryName} for ${target}. Checked: EASYTSHARK_SERVER_BIN, ${checked.join(", ")}`,
    );
  }

  const sha256 = computeFileSha256(binaryPath);
  const checksumsBaseDir = pkgDirFound ?? pkgRoot;
  const checksumsPath = options.checksumsPath ?? join(checksumsBaseDir, "checksums.json");
  const checksums = loadChecksums(checksumsPath);
  const allowUnverified = env.EASYTSHARK_ALLOW_UNVERIFIED_BIN === "1";
  const requireChecksum = options.requireChecksum ?? (source !== "env" && !allowUnverified);
  let checksumVerified = false;

  if (checksums) {
    const expected = findExpectedDigest(checksums, binaryPath, target, checksumsBaseDir);
    if (expected) {
      if (!constantTimeHexEqual(sha256, expected)) {
        throw new Error(`SHA-256 mismatch for ${binaryPath}: expected ${expected}, got ${sha256}`);
      }
      checksumVerified = true;
    } else if (requireChecksum) {
      throw new Error(`No checksum entry found for ${binaryPath} (${target}) in ${checksumsPath}`);
    }
  } else if (requireChecksum) {
    throw new Error(`Required checksums file not found: ${checksumsPath}`);
  }

  return { binaryPath, source, target, sha256, checksumVerified };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function resolveSafeStaticPath(webRoot, urlPath) {
  if (urlPath.includes("\0")) {
    return { ok: false, status: 400 };
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch {
    return { ok: false, status: 400 };
  }
  if (decodedPath.includes("\0")) {
    return { ok: false, status: 400 };
  }
  if (decodedPath.split(/[/\\]+/).includes("..")) {
    return { ok: false, status: 403 };
  }
  if (!existsSync(webRoot)) {
    return { ok: false, status: 404 };
  }
  const realWebRoot = realpathSync(webRoot);
  const relPath = decodedPath.replace(/^\/+/, "") || "index.html";
  const candidate = resolve(realWebRoot, relPath);
  const relCheck = relative(realWebRoot, candidate);
  if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
    return { ok: false, status: 403 };
  }

  const serveTarget = (target) => {
    if (!existsSync(target)) {
      return { ok: false, status: 404 };
    }
    const realTarget = realpathSync(target);
    if (realTarget !== realWebRoot && !realTarget.startsWith(realWebRoot + sep)) {
      return { ok: false, status: 403 };
    }
    const stat = lstatSync(realTarget);
    if (stat.isDirectory()) {
      return serveTarget(join(realTarget, "index.html"));
    }
    if (!stat.isFile()) {
      return { ok: false, status: 404 };
    }
    return { ok: true, filePath: realTarget };
  };

  const direct = serveTarget(candidate);
  if (direct.ok || direct.status === 403) {
    return direct;
  }
  if (!extname(relPath)) {
    return serveTarget(join(realWebRoot, "index.html"));
  }
  return { ok: false, status: 404 };
}

function proxyToUpstream(req, res, upstreamPort) {
  const rawContentLength = req.headers["content-length"];
  if (rawContentLength !== undefined) {
    const clValue = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
    const parsedLength = Number(clValue);
    if (Number.isFinite(parsedLength) && parsedLength > DEFAULT_MAX_BODY_BYTES) {
      req.resume();
      sendJson(res, 413, { error: "Payload Too Large", maxBodyBytes: DEFAULT_MAX_BODY_BYTES });
      return;
    }
  }

  const headers = { ...req.headers };
  const rawConnection = headers.connection;
  const connectionValues = Array.isArray(rawConnection) ? rawConnection : rawConnection ? [rawConnection] : [];
  for (const value of connectionValues) {
    for (const token of value.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) delete headers[name];
    }
  }
  for (const name of HOP_BY_HOP_HEADERS) {
    delete headers[name];
  }
  headers.host = `127.0.0.1:${upstreamPort}`;

  let abortedOrRejected = false;
  let receivedBytes = 0;

  const proxyReq = httpRequest(
    {
      hostname: "127.0.0.1",
      port: upstreamPort,
      path: req.url ?? "/",
      method: req.method ?? "GET",
      headers,
    },
    (proxyRes) => {
      if (abortedOrRejected) {
        proxyRes.resume();
        return;
      }
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  const failWithStatus = (status, body, destroyErr) => {
    if (abortedOrRejected) return;
    abortedOrRejected = true;
    proxyReq.destroy(destroyErr);
    if (!res.headersSent) {
      sendJson(res, status, body);
    } else if (!res.writableEnded) {
      res.destroy(destroyErr);
    }
  };

  proxyReq.setTimeout(DEFAULT_PROXY_TIMEOUT_MS, () => {
    failWithStatus(504, { error: "Upstream tshark_server request timed out" });
  });

  proxyReq.on("error", (err) => {
    failWithStatus(502, { error: "Upstream tshark_server unavailable", detail: err.message }, err);
  });

  res.on("close", () => {
    if (!res.writableFinished && !abortedOrRejected) {
      abortedOrRejected = true;
      proxyReq.destroy();
    }
  });

  req.on("data", (chunk) => {
    if (abortedOrRejected) return;
    receivedBytes += chunk.length;
    if (receivedBytes > DEFAULT_MAX_BODY_BYTES) {
      req.pause();
      failWithStatus(413, { error: "Payload Too Large", maxBodyBytes: DEFAULT_MAX_BODY_BYTES });
      return;
    }
    if (!proxyReq.write(chunk)) {
      req.pause();
    }
  });

  proxyReq.on("drain", () => {
    if (!abortedOrRejected) req.resume();
  });

  req.on("end", () => {
    if (!abortedOrRejected) proxyReq.end();
  });

  req.on("error", (err) => {
    failWithStatus(400, { error: "Request stream error", detail: err.message }, err);
  });
}

export function parseCliArgs(argv) {
  const parsed = {
    port: 0,
    dataDir: process.env.EASYTSHARK_DATA_DIR?.trim() || join(homedir(), ".easytshark", "data"),
    webDir: process.env.EASYTSHARK_WEB_DIR?.trim() || undefined,
    resourceDir: process.env.EASYTSHARK_RESOURCE_DIR?.trim() || undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--port" && argv[i + 1]) {
      parsed.port = Number(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      parsed.port = Number(arg.slice("--port=".length));
    } else if ((arg === "--data-dir" || arg === "--data_dir") && argv[i + 1]) {
      parsed.dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      parsed.dataDir = arg.slice("--data-dir=".length);
    } else if (arg.startsWith("--data_dir=")) {
      parsed.dataDir = arg.slice("--data_dir=".length);
    } else if (arg === "--web-dir" && argv[i + 1]) {
      parsed.webDir = argv[++i];
    } else if (arg.startsWith("--web-dir=")) {
      parsed.webDir = arg.slice("--web-dir=".length);
    } else if ((arg === "--resource-dir" || arg === "--resource_dir") && argv[i + 1]) {
      parsed.resourceDir = argv[++i];
    } else if (arg.startsWith("--resource-dir=")) {
      parsed.resourceDir = arg.slice("--resource-dir=".length);
    } else if (arg.startsWith("--resource_dir=")) {
      parsed.resourceDir = arg.slice("--resource_dir=".length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65_535) {
    throw new Error(`Invalid port: ${parsed.port}`);
  }

  return parsed;
}

export async function startCliServer(options = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(options.pkgRoot ?? resolve(here, ".."));
  const dataDir = resolve(options.dataDir ?? join(homedir(), ".easytshark", "data"));
  const webRoot = resolve(
    options.webDir ??
      (existsSync(join(pkgRoot, "dist", "web"))
        ? join(pkgRoot, "dist", "web")
        : join(pkgRoot, "..", "..", "easytshark-frontend", "build")),
  );
  const resourceDir =
    options.resourceDir ??
    (existsSync(join(pkgRoot, "resources")) ? join(pkgRoot, "resources") : undefined);

  mkdirSync(dataDir, { recursive: true });

  const resolvedBinary = resolveCliBinary({
    pkgRoot,
    ...options.binaryOptions,
  });

  const args = ["--port=0", `--data_dir=${dataDir}`];
  if (resourceDir) {
    args.push(`--resource_dir=${resolve(resourceDir)}`);
  }

  let upstreamPort = null;
  let childExited = false;
  let childExitDetail = null;

  const child = spawn(resolvedBinary.binaryPath, args, {
    cwd: dataDir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const upstreamReady = new Promise((resolvePort, rejectPort) => {
    const timer = setTimeout(() => {
      rejectPort(new Error(`Timed out waiting for EASYTSHARK_PORT from ${resolvedBinary.binaryPath}`));
    }, options.upstreamTimeoutMs ?? 15_000);
    timer.unref();

    let stdoutBuffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const match = EASYTSHARK_PORT_RE.exec(line.trim());
        if (match?.[1]) {
          const parsedPort = Number(match[1]);
          if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65_535) {
            upstreamPort = parsedPort;
            clearTimeout(timer);
            resolvePort(parsedPort);
          }
        }
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          console.error(`[tshark_server] ${line}`);
        }
      }
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      childExited = true;
      childExitDetail = err.message;
      rejectPort(err);
    });

    child.once("exit", (code, signal) => {
      childExited = true;
      childExitDetail = `code=${String(code)} signal=${String(signal)}`;
      if (upstreamPort === null) {
        clearTimeout(timer);
        rejectPort(new Error(`tshark_server exited before reporting port (${childExitDetail})`));
      }
    });
  });

  const server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    if (parsedUrl.pathname === "/__ready" && (method === "GET" || method === "HEAD")) {
      if (upstreamPort !== null && !childExited) {
        if (method === "HEAD") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end();
        } else {
          sendJson(res, 200, { ok: true, upstreamReady: true, port: upstreamPort });
        }
      } else {
        sendJson(res, childExited ? 500 : 503, { ok: false, upstreamReady: false, detail: childExitDetail });
      }
      return;
    }

    if (parsedUrl.pathname === "/api" || parsedUrl.pathname.startsWith("/api/")) {
      if (upstreamPort === null || childExited) {
        sendJson(res, 503, { error: "Upstream tshark_server is not ready", detail: childExitDetail });
        return;
      }
      proxyToUpstream(req, res, upstreamPort);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const staticResult = resolveSafeStaticPath(webRoot, parsedUrl.pathname);
    if (!staticResult.ok) {
      sendJson(res, staticResult.status, {
        error: staticResult.status === 403 ? "Forbidden" : staticResult.status === 400 ? "Bad request" : "Not found",
      });
      return;
    }

    const ext = extname(staticResult.filePath).toLowerCase();
    res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
    if (method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(staticResult.filePath);
    stream.on("error", (err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Failed to read static asset" });
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(() => resolveClose()));
    if (!childExited && child.pid !== undefined) {
      await new Promise((resolveChild) => {
        const killTimer = setTimeout(() => {
          if (!childExited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
          resolveChild();
        }, 2_000);
        killTimer.unref();
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolveChild();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(killTimer);
          resolveChild();
        }
      });
    }
  };

  try {
    await upstreamReady;
  } catch (err) {
    await close();
    throw err;
  }

  return {
    server,
    port: actualPort,
    upstreamPort,
    resolvedBinary,
    close,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        "Usage: easytshark [options]",
        "",
        "Options:",
        "  --port <port>            HTTP port to bind on 127.0.0.1 (default: 0)",
        "  --data-dir <path>        Directory for EasyTshark DB and uploads",
        "  --web-dir <path>         Directory containing built frontend assets",
        "  --resource-dir <path>    Directory containing tshark_fields.db & ip2region.xdb",
        "  -h, --help               Show this help message",
      ].join("\n"),
    );
    return;
  }

  const instance = await startCliServer(args);
  console.log(
    `[easytshark] listening on http://127.0.0.1:${instance.port} (tshark_server=${instance.upstreamPort}, source=${instance.resolvedBinary.source})`,
  );

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[easytshark] shutting down (${signal})`);
    const force = setTimeout(() => process.exit(0), 2_500);
    force.unref();
    void instance.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })();

if (isMain) {
  main().catch((err) => {
    console.error("[easytshark] fatal error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
