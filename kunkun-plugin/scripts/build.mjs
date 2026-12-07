import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(here, "..");
const outDir = resolve(rootDir, "dist");

mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [resolve(rootDir, "src/sidecar.ts")],
  outfile: resolve(outDir, "sidecar.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  minify: false,
  banner: {
    js: "// Bundled EasyTshark Kunkun sidecar (zero external runtime dependencies).",
  },
});

console.log("[easytshark-sidecar] built dist/sidecar.mjs");
