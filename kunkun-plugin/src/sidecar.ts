import { spawn, type ChildProcess } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveResourceDir,
  resolveTsharkServerBinary,
  type ResolveBinaryOptions,
} from "./binary-resolver.js";

export const SIDECAR_AUTH_HEADER = "x-kunkun-sidecar-auth";
export const SIDECAR_SECRET_ENV = "KUNKUN_SIDECAR_SECRET";
export const EASYTSHARK_PORT_RE = /^EASYTSHARK_PORT=(\d+)\s*$/;
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024 * 1024;
export const DEFAULT_PROXY_TIMEOUT_MS = 60_000;

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailers",
  "upgrade",
] as const;

const MIME_TYPES: Record<string, string> = {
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

export interface SidecarOptions {
  port: number;
  secret: string;
  dataDir: string;
  pluginRoot?: string;
  webRoot?: string;
  resourceDir?: string;
  parentPid?: number;
  binaryOptions?: ResolveBinaryOptions;
  upstreamTimeoutMs?: number;
  maxBodyBytes?: number;
  proxyTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface SidecarInstance {
  server: Server;
  port: number;
  getUpstreamPort: () => number | null;
  close: () => Promise<void>;
}

export function verifySidecarAuth(req: IncomingMessage, secret: string): { ok: true } | { ok: false; status: 401 | 403 } {
  if (!secret) {
    return { ok: false, status: 401 };
  }
  const raw = req.headers[SIDECAR_AUTH_HEADER];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (typeof provided !== "string" || provided.length === 0) {
    return { ok: false, status: 401 };
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 403 };
  }
  return { ok: true };
}

export function resolveSafeStaticPath(
  webRoot: string,
  urlPath: string,
): { ok: true; filePath: string } | { ok: false; status: 400 | 403 | 404 } {
  if (urlPath.includes("\0")) {
    return { ok: false, status: 400 };
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch {
    return { ok: false, status: 400 };
  }
  if (decodedPath.includes("\0")) {
    return { ok: false, status: 400 };
  }

  // Reject explicit traversal segments before resolution.
  const normalizedSegments = decodedPath.split(/[/\\]+/);
  if (normalizedSegments.includes("..")) {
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

  const serveTarget = (target: string): { ok: true; filePath: string } | { ok: false; status: 403 | 404 } => {
    if (!existsSync(target)) {
      return { ok: false, status: 404 };
    }
    const realTarget = realpathSync(target);
    if (realTarget !== realWebRoot && !realTarget.startsWith(realWebRoot + sep)) {
      return { ok: false, status: 403 };
    }
    const stat = lstatSync(realTarget);
    if (stat.isDirectory()) {
      const indexFile = join(realTarget, "index.html");
      return serveTarget(indexFile);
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

  // SPA fallback for extensionless client-side routes.
  if (!extname(relPath)) {
    return serveTarget(join(realWebRoot, "index.html"));
  }
  return { ok: false, status: 404 };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

interface ProxyOptions {
  maxBodyBytes: number;
  proxyTimeoutMs: number;
}

function buildUpstreamHeaders(
  incomingHeaders: IncomingMessage["headers"],
  upstreamPort: number,
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = { ...incomingHeaders };

  const rawConnection = headers["connection"];
  const connectionValues = Array.isArray(rawConnection) ? rawConnection : rawConnection ? [rawConnection] : [];
  for (const value of connectionValues) {
    for (const token of value.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) {
        delete headers[name];
      }
    }
  }

  delete headers[SIDECAR_AUTH_HEADER];
  delete headers["cookie"];
  delete headers["authorization"];
  for (const name of HOP_BY_HOP_HEADERS) {
    delete headers[name];
  }

  headers["host"] = `127.0.0.1:${upstreamPort}`;
  return headers;
}

function proxyToUpstream(
  req: IncomingMessage,
  res: ServerResponse,
  upstreamPort: number,
  proxyOptions: ProxyOptions,
): void {
  const { maxBodyBytes, proxyTimeoutMs } = proxyOptions;

  const rawContentLength = req.headers["content-length"];
  if (rawContentLength !== undefined) {
    const clValue = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
    const parsedLength = Number(clValue);
    if (Number.isFinite(parsedLength) && parsedLength > maxBodyBytes) {
      req.resume();
      sendJson(res, 413, { error: "Payload Too Large", maxBodyBytes });
      return;
    }
  }

  const headers = buildUpstreamHeaders(req.headers, upstreamPort);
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

  const failWithStatus = (status: number, body: Record<string, unknown>, destroyErr?: Error): void => {
    if (abortedOrRejected) return;
    abortedOrRejected = true;
    proxyReq.destroy(destroyErr);
    if (!res.headersSent) {
      sendJson(res, status, body);
    } else if (!res.writableEnded) {
      res.destroy(destroyErr);
    }
  };

  proxyReq.setTimeout(proxyTimeoutMs, () => {
    failWithStatus(504, { error: "Upstream tshark_server request timed out", timeoutMs: proxyTimeoutMs });
  });

  proxyReq.on("error", (err) => {
    if (abortedOrRejected) return;
    abortedOrRejected = true;
    if (!res.headersSent) {
      sendJson(res, 502, { error: "Upstream tshark_server unavailable", detail: err.message });
    } else {
      res.destroy(err);
    }
  });

  res.on("close", () => {
    if (!res.writableFinished && !abortedOrRejected) {
      abortedOrRejected = true;
      proxyReq.destroy();
    }
  });

  req.on("data", (chunk: Buffer) => {
    if (abortedOrRejected) return;
    receivedBytes += chunk.length;
    if (receivedBytes > maxBodyBytes) {
      req.pause();
      failWithStatus(413, { error: "Payload Too Large", maxBodyBytes });
      return;
    }
    if (!proxyReq.write(chunk)) {
      req.pause();
    }
  });

  proxyReq.on("drain", () => {
    if (!abortedOrRejected) {
      req.resume();
    }
  });

  req.on("end", () => {
    if (!abortedOrRejected) {
      proxyReq.end();
    }
  });

  req.on("error", (err) => {
    failWithStatus(400, { error: "Request stream error", detail: err.message }, err);
  });
}

export async function startSidecar(options: SidecarOptions): Promise<SidecarInstance> {
  const log = options.log ?? ((msg: string) => console.log(`[easytshark-sidecar] ${msg}`));
  const pluginRoot = resolve(options.pluginRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const webRoot = resolve(options.webRoot ?? join(pluginRoot, "dist", "web"));
  const resourceDir = options.resourceDir ?? resolveResourceDir(pluginRoot);

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const proxyTimeoutMs = options.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;

  mkdirSync(options.dataDir, { recursive: true });

  const effectiveEnv = options.binaryOptions?.env ?? process.env;
  const hasEnvOverride = Boolean(effectiveEnv["EASYTSHARK_SERVER_BIN"]?.trim());
  const requireChecksum = options.binaryOptions?.requireChecksum ?? !hasEnvOverride;

  const resolvedBinary = resolveTsharkServerBinary({
    pluginRoot,
    ...options.binaryOptions,
    requireChecksum,
  });

  const args = ["--port=0", `--data_dir=${options.dataDir}`];
  if (resourceDir) {
    args.push(`--resource_dir=${resourceDir}`);
  }

  // Strip sidecar secret from child environment.
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv[SIDECAR_SECRET_ENV];

  let upstreamPort: number | null = null;
  let childExited = false;
  let childExitDetail: string | null = null;

  const child: ChildProcess = spawn(resolvedBinary.binaryPath, args, {
    cwd: options.dataDir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const upstreamReady = new Promise<number>((resolvePort, rejectPort) => {
    const timeoutMs = options.upstreamTimeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      rejectPort(new Error(`Timed out waiting ${timeoutMs}ms for EASYTSHARK_PORT from ${resolvedBinary.binaryPath}`));
    }, timeoutMs);
    timer.unref();

    let stdoutBuffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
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
    child.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) {
          log(`tshark_server stderr: ${line}`);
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
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    // Health check endpoint is exempt from x-kunkun-sidecar-auth.
    if (parsedUrl.pathname === "/__ready" && (method === "GET" || method === "HEAD")) {
      if (upstreamPort !== null && !childExited) {
        if (method === "HEAD") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end();
        } else {
          sendJson(res, 200, { ok: true, upstreamReady: true, port: upstreamPort });
        }
      } else {
        const status = childExited ? 500 : 503;
        sendJson(res, status, { ok: false, upstreamReady: false, detail: childExitDetail });
      }
      return;
    }

    // Fail-closed authentication on all other routes.
    const auth = verifySidecarAuth(req, options.secret);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.status === 401 ? "Missing sidecar auth" : "Invalid sidecar auth" });
      return;
    }

    if (parsedUrl.pathname === "/api" || parsedUrl.pathname.startsWith("/api/")) {
      if (upstreamPort === null || childExited) {
        sendJson(res, 503, { error: "Upstream tshark_server is not ready", detail: childExitDetail });
        return;
      }
      proxyToUpstream(req, res, upstreamPort, { maxBodyBytes, proxyTimeoutMs });
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const rawPathname = (req.url ?? "/").split("?")[0] ?? "/";
    const staticResult = resolveSafeStaticPath(webRoot, rawPathname);
    if (!staticResult.ok) {
      sendJson(res, staticResult.status, {
        error: staticResult.status === 403 ? "Forbidden" : staticResult.status === 400 ? "Bad request" : "Not found",
      });
      return;
    }

    const ext = extname(staticResult.filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    res.writeHead(200, { "content-type": contentType });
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

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port, "127.0.0.1", () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : options.port;

  let closing = false;
  let parentWatcher: NodeJS.Timeout | null = null;

  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    if (parentWatcher) {
      clearInterval(parentWatcher);
      parentWatcher = null;
    }
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });

    if (!childExited && child.pid !== undefined) {
      await new Promise<void>((resolveChild) => {
        const killTimer = setTimeout(() => {
          if (!childExited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited.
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

  if (options.parentPid && Number.isInteger(options.parentPid) && options.parentPid > 1) {
    const pid = options.parentPid;
    parentWatcher = setInterval(() => {
      try {
        process.kill(pid, 0);
      } catch {
        log(`parent PID ${pid} exited; shutting down`);
        void close();
      }
    }, 2_000);
    parentWatcher.unref();
  }

  try {
    await upstreamReady;
  } catch (err) {
    await close();
    throw err;
  }

  return {
    server,
    port: actualPort,
    getUpstreamPort: () => upstreamPort,
    close,
  };
}

async function runCli(): Promise<void> {
  const secret = process.env[SIDECAR_SECRET_ENV] ?? "";
  delete process.env[SIDECAR_SECRET_ENV];

  if (!secret) {
    console.error(`[easytshark-sidecar] missing ${SIDECAR_SECRET_ENV}; start this through Kunkun`);
    process.exit(1);
  }

  const listenPort = Number(process.env["PORT"]);
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65_535) {
    console.error(`[easytshark-sidecar] PORT must be a valid TCP port, got ${JSON.stringify(process.env["PORT"])}`);
    process.exit(1);
  }

  const dataDir = process.env["KUNKUN_DATA_DIR"]?.trim();
  if (!dataDir) {
    console.error("[easytshark-sidecar] missing KUNKUN_DATA_DIR");
    process.exit(1);
  }

  const parentPidRaw = process.env["KUNKUN_PARENT_PID"];
  const parentPid = parentPidRaw ? Number(parentPidRaw) : undefined;
  const contentOrigin = process.env["KUNKUN_CONTENT_ORIGIN"];

  const here = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = resolve(here, "..");
  const log = (message: string): void => console.log(`[easytshark-sidecar] ${message}`);

  const instance = await startSidecar({
    port: listenPort,
    secret,
    dataDir,
    pluginRoot,
    ...(parentPid !== undefined && Number.isInteger(parentPid) ? { parentPid } : {}),
    log,
  });

  log(
    `listening on 127.0.0.1:${instance.port} (upstream tshark_server on ${String(instance.getUpstreamPort())}` +
      `${contentOrigin ? `, origin=${contentOrigin}` : ""})`,
  );

  let stopping = false;
  const shutdown = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    log(`shutting down (${reason})`);
    const force = setTimeout(() => process.exit(0), 2_500);
    force.unref();
    void instance.close().finally(() => process.exit(0));
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error("[easytshark-sidecar] fatal startup error:", err);
    process.exit(1);
  });
}
