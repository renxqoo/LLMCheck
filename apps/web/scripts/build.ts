import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const webRoot = resolve(import.meta.dir, "..");
const outDir = resolve(webRoot, "dist");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [resolve(webRoot, "src/main.tsx")],
  outdir: outDir,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "external",
  splitting: true,
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

function fileHash(path: string): string {
  return createHash("sha256")
    .update(readFileSync(path))
    .digest("hex")
    .slice(0, 10);
}

const cssHash = fileHash(resolve(outDir, "main.css"));
const jsHash = fileHash(resolve(outDir, "main.js"));
const html = readFileSync(resolve(webRoot, "index.html"), "utf8")
  .replace('href="/main.css"', `href="/main.css?v=${cssHash}"`)
  .replace('src="/main.js"', `src="/main.js?v=${jsHash}"`);
writeFileSync(resolve(outDir, "index.html"), html, "utf8");
console.log(
  `Built apps/web/dist (${result.outputs.length} assets, css=${cssHash}, js=${jsHash})`,
);
