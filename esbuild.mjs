import { build, context } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const watch = process.argv.includes("--watch");
const root = process.cwd();

const copyStatic = () => {
  fs.mkdirSync(path.join(root, "media"), { recursive: true });
  fs.copyFileSync(path.join(root, "webview-src", "styles.css"), path.join(root, "media", "styles.css"));
};

const extensionConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  external: ["vscode"],
  outfile: "dist/extension.js",
  sourcemap: true,
  logLevel: "info"
};

const webviewConfig = {
  entryPoints: ["webview-src/main.tsx"],
  bundle: true,
  platform: "browser",
  target: "es2022",
  format: "iife",
  sourcemap: true,
  outfile: "media/webview.js",
  loader: {
    ".ts": "ts",
    ".tsx": "tsx"
  },
  jsx: "automatic",
  logLevel: "info"
};

if (watch) {
  const extensionCtx = await context(extensionConfig);
  const webviewCtx = await context(webviewConfig);
  await extensionCtx.watch();
  await webviewCtx.watch();
  copyStatic();
  console.log("Watching extension and webview bundles...");
} else {
  await Promise.all([build(extensionConfig), build(webviewConfig)]);
  copyStatic();
  console.log("Build complete.");
}
