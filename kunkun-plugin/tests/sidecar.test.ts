import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SIDECAR_AUTH_HEADER, startSidecar, type SidecarInstance } from "../src/sidecar.js";

const here = dirname(fileURLToPath(import.meta.url));
const mockBinary = resolve(here, "fixtures", "mock-tshark-server.mjs");
chmodSync(mockBinary, 0o755);

const tempDirs: string[] = [];
const runningSidecars: SidecarInstance[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "easytshark-sidecar-"));
  tempDirs.push(dir);
  return dir;
}

function rawHttpGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

afterEach(async () => {
  while (runningSidecars.length > 0) {
    const instance = runningSidecars.pop();
    if (instance) await instance.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("EasyTshark Kunkun sidecar", () => {
  it("serves /__ready without auth, enforces x-kunkun-sidecar-auth, and proxies /api/*", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const webRoot = join(root, "dist", "web");
    const resourceDir = join(root, "resources");
    mkdirSync(webRoot, { recursive: true });
    mkdirSync(resourceDir, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>EasyTshark</body></html>");

    const secret = "test-secret-token-123456";
    const instance = await startSidecar({
      port: 0,
      secret,
      dataDir,
      pluginRoot: root,
      webRoot,
      resourceDir,
      binaryOptions: {
        env: { EASYTSHARK_SERVER_BIN: mockBinary },
      },
      log: () => {},
    });
    runningSidecars.push(instance);

    // 1. /__ready succeeds without auth header
    const readyRes = await fetch(`http://127.0.0.1:${instance.port}/__ready`);
    expect(readyRes.status).toBe(200);
    const readyJson = (await readyRes.json()) as { ok: boolean; upstreamReady: boolean; port: number };
    expect(readyJson.ok).toBe(true);
    expect(readyJson.upstreamReady).toBe(true);
    expect(readyJson.port).toBe(instance.getUpstreamPort());

    // 2. Missing auth header -> 401 on /api/* and /
    const unauthApi = await fetch(`http://127.0.0.1:${instance.port}/api/getWorkStatus`);
    expect(unauthApi.status).toBe(401);
    const unauthStatic = await fetch(`http://127.0.0.1:${instance.port}/`);
    expect(unauthStatic.status).toBe(401);

    // 3. Wrong auth header -> 403
    const wrongAuth = await fetch(`http://127.0.0.1:${instance.port}/api/getWorkStatus`, {
      headers: { [SIDECAR_AUTH_HEADER]: "wrong-secret" },
    });
    expect(wrongAuth.status).toBe(403);

    // 4. Valid auth header -> proxies /api/getWorkStatus to child tshark_server
    const okApi = await fetch(`http://127.0.0.1:${instance.port}/api/getWorkStatus`, {
      headers: { [SIDECAR_AUTH_HEADER]: secret },
    });
    expect(okApi.status).toBe(200);
    const statusJson = (await okApi.json()) as {
      code: number;
      data: { dataDir: string; resourceDir: string; hasSidecarSecretInEnv: boolean };
    };
    expect(statusJson.code).toBe(0);
    expect(statusJson.data.dataDir).toBe(dataDir);
    expect(statusJson.data.resourceDir).toBe(resourceDir);
    expect(statusJson.data.hasSidecarSecretInEnv).toBe(false);

    // 5. Valid auth header -> streams multipart upload to /api/uploadAndAnalysis and strips auth header
    const form = new FormData();
    form.append("file", new Blob(["pcap-bytes-payload"]), "capture.pcap");
    const uploadRes = await fetch(`http://127.0.0.1:${instance.port}/api/uploadAndAnalysis`, {
      method: "POST",
      headers: { [SIDECAR_AUTH_HEADER]: secret },
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    const uploadJson = (await uploadRes.json()) as {
      code: number;
      bytesReceived: number;
      contentType: string;
      forwardedAuthHeader: string | null;
    };
    expect(uploadJson.code).toBe(0);
    expect(uploadJson.bytesReceived).toBeGreaterThan(20);
    expect(uploadJson.contentType).toContain("multipart/form-data");
    expect(uploadJson.forwardedAuthHeader).toBeNull();
  });

  it("rejects path traversal and symlink escapes on static files", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const webRoot = join(root, "dist", "web");
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<html>ok</html>");
    const outsideSecret = join(root, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET");
    symlinkSync(outsideSecret, join(webRoot, "leak.txt"));

    const secret = "static-test-secret";
    const instance = await startSidecar({
      port: 0,
      secret,
      dataDir,
      pluginRoot: root,
      webRoot,
      binaryOptions: {
        env: { EASYTSHARK_SERVER_BIN: mockBinary },
      },
      log: () => {},
    });
    runningSidecars.push(instance);

    const okIndex = await rawHttpGet(instance.port, "/", { [SIDECAR_AUTH_HEADER]: secret });
    expect(okIndex.status).toBe(200);
    expect(okIndex.body).toBe("<html>ok</html>");

    // Raw HTTP request preserves /../ without fetch URL normalization
    const dotDot = await rawHttpGet(instance.port, "/../outside-secret.txt", { [SIDECAR_AUTH_HEADER]: secret });
    expect(dotDot.status).toBe(403);

    const encodedDotDot = await rawHttpGet(instance.port, "/%2e%2e/outside-secret.txt", {
      [SIDECAR_AUTH_HEADER]: secret,
    });
    expect(encodedDotDot.status).toBe(403);

    const symlinkEscape = await rawHttpGet(instance.port, "/leak.txt", { [SIDECAR_AUTH_HEADER]: secret });
    expect(symlinkEscape.status).toBe(403);
  });

  it("fails closed when KUNKUN_SIDECAR_SECRET is empty", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const webRoot = join(root, "dist", "web");
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<html>ok</html>");

    const instance = await startSidecar({
      port: 0,
      secret: "",
      dataDir,
      pluginRoot: root,
      webRoot,
      binaryOptions: {
        env: { EASYTSHARK_SERVER_BIN: mockBinary },
      },
      log: () => {},
    });
    runningSidecars.push(instance);

    const res = await fetch(`http://127.0.0.1:${instance.port}/api/getWorkStatus`, {
      headers: { [SIDECAR_AUTH_HEADER]: "" },
    });
    expect(res.status).toBe(401);
  });

  it("runs bundled dist/sidecar.mjs CLI, serves /__ready, and shuts down cleanly on SIGTERM", async () => {
    const root = makeTempDir();
    const dataDir = join(root, "data");
    const webRoot = join(root, "dist", "web");
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, "index.html"), "<html>cli</html>");

    const builtEntry = resolve(here, "..", "dist", "sidecar.mjs");
    const secret = "cli-secret-999";

    // Pick an ephemeral port by binding 0, or let sidecar bind a random free port?
    // Note: sidecar CLI reads PORT; use a high ephemeral test port.
    const testPort = 43921;
    const child = spawn(process.execPath, [builtEntry], {
      env: {
        ...process.env,
        PORT: String(testPort),
        KUNKUN_DATA_DIR: dataDir,
        KUNKUN_SIDECAR_SECRET: secret,
        KUNKUN_PARENT_PID: String(process.pid),
        EASYTSHARK_SERVER_BIN: mockBinary,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("CLI sidecar did not become ready")), 10_000);
        let out = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          out += chunk;
          if (out.includes("listening on 127.0.0.1:")) {
            clearTimeout(timer);
            resolveReady();
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`CLI sidecar exited early with code ${String(code)}`));
        });
      });

      const readyRes = await fetch(`http://127.0.0.1:${testPort}/__ready`);
      expect(readyRes.status).toBe(200);

      const apiRes = await fetch(`http://127.0.0.1:${testPort}/api/getWorkStatus`, {
        headers: { [SIDECAR_AUTH_HEADER]: secret },
      });
      expect(apiRes.status).toBe(200);

      const exitCode = await new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
        child.kill("SIGTERM");
      });
      expect(exitCode).toBe(0);
    } finally {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
