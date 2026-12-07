#!/usr/bin/env node
import { createServer } from "node:http";

let requestedPort = 0;
let dataDir = "";
let resourceDir = "";

for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--port=")) {
    requestedPort = Number(arg.slice("--port=".length));
  } else if (arg.startsWith("--data_dir=")) {
    dataDir = arg.slice("--data_dir=".length);
  } else if (arg.startsWith("--resource_dir=")) {
    resourceDir = arg.slice("--resource_dir=".length);
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/api/getWorkStatus") {
    const body = JSON.stringify({
      code: 0,
      msg: "success",
      data: {
        workStatus: 0,
        dataDir,
        resourceDir,
        hasSidecarSecretInEnv: "KUNKUN_SIDECAR_SECRET" in process.env,
      },
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/uploadAndAnalysis") {
    let bytesReceived = 0;
    req.on("data", (chunk) => {
      bytesReceived += chunk.length;
    });
    req.on("end", () => {
      const body = JSON.stringify({
        code: 0,
        bytesReceived,
        contentType: req.headers["content-type"] ?? "",
        forwardedAuthHeader: req.headers["x-kunkun-sidecar-auth"] ?? null,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/echoHeaders") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, headers: req.headers }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/slow") {
    const delayMs = Number(url.searchParams.get("delayMs") ?? "300");
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, delayed: true }));
      }
    }, delayMs);
    res.on("close", () => clearTimeout(timer));
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 404, msg: "not found" }));
});

server.listen(requestedPort, "127.0.0.1", () => {
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  process.stdout.write(`EASYTSHARK_PORT=${boundPort}\n`);
});

const shutdown = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
