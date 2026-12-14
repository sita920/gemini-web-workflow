#!/usr/bin/env node
/**
 * Bundles src/panel-app.ts with esbuild (in memory) and injects it, together
 * with the styles from src/panel.template.html, into one self-contained
 * ui/panel.html. No external <script src> or <link rel="stylesheet"> is ever
 * emitted, so the resource stays valid under the MCP Apps default CSP.
 */
import { build } from "esbuild";
import { readFile, writeFile, stat } from "node:fs/promises";
import { watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.join(root, "src", "panel.template.html");
const entryPath = path.join(root, "src", "panel-app.ts");
const outPath = path.join(root, "panel.html");
const MAX_BYTES = 1024 * 1024;

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const stamp = `v${pkg.version} · ${new Date().toISOString().slice(0, 16).replace("T", " ")}Z`;

async function bundle() {
  const result = await build({
    entryPoints: [entryPath],
    absWorkingDir: root,
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
  });
  if (!result.outputFiles?.length) throw new Error("esbuild produced no output");
  return result.outputFiles[0].text;
}

function assertSelfContained(html) {
  const problems = [];
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) problems.push("external <script src>");
  if (/<link\b[^>]*\bhref\s*=/i.test(html)) problems.push("external <link href>");
  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(html)) problems.push("<link rel=stylesheet>");
  if (/@import\s+(?:url\()?["']?(?:https?:)?\/\//i.test(html)) problems.push("CSS @import of remote stylesheet");
  if (/url\(\s*["']?(?:https?:)?\/\//i.test(html)) problems.push("remote CSS url()");
  if (!/<script>[\s\S]{1000,}<\/script>/i.test(html)) problems.push("bundled inline script missing");
  if (!html.includes("data-theme")) problems.push("theme bootstrap missing");
  if (!html.includes("--color-background-primary")) problems.push("host style variables missing");
  if (problems.length) throw new Error(`panel.html is not self-contained: ${problems.join(", ")}`);
}

async function buildOnce() {
  const js = await bundle();
  if (Buffer.byteLength(js) > MAX_BYTES * 0.9) {
    throw new Error(`bundle too large: ${(Buffer.byteLength(js) / 1024).toFixed(0)} KiB`);
  }
  if (js.includes("</script")) throw new Error("bundle contains </script; cannot inline safely");
  if (js.includes("<!--")) throw new Error("bundle contains <!--; cannot inline safely");

  const template = await readFile(templatePath, "utf8");
  if (!template.includes("__PANEL_SCRIPT__")) throw new Error("template is missing __PANEL_SCRIPT__ placeholder");

  const html = template
    .replace("__BUILD_STAMP__", () => stamp)
    .replace("__PANEL_SCRIPT__", () => js.replace(/<\/script/gi, "<\\/script"));

  assertSelfContained(html);
  const bytes = Buffer.byteLength(html);
  if (bytes >= MAX_BYTES) throw new Error(`panel.html is ${(bytes / 1024).toFixed(0)} KiB (>= 1 MiB)`);
  await writeFile(outPath, html, "utf8");

  const info = await stat(outPath);
  console.log(
    `✔ panel.html  ${(info.size / 1024).toFixed(1)} KiB  (bundle ${(Buffer.byteLength(js) / 1024).toFixed(1)} KiB)  ${stamp}`,
  );
}

try {
  await buildOnce();
} catch (error) {
  console.error("✖ build failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}

if (process.argv.includes("--watch")) {
  let timer;
  console.log("👀 watching src/ …");
  watch(path.join(root, "src"), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      buildOnce().catch((error) => console.error("✖ rebuild failed:", error.message));
    }, 120);
  });
}
