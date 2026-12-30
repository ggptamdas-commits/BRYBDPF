// Copy only publishable static assets into dist/ (allowlist).
// Everything else in the repo (schema, source, migrations, audit docs,
// android project) stays unpublished. functions/ is uploaded separately
// by Pages and must NOT be copied here.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";

const ALLOW = [
  "index.html",
  "admin.html",
  "service-worker.js",
  "manifest.webmanifest",
  "branding",
  "icons",
  "downloads",
  ".well-known",
  "_headers",
  "_redirects",
];

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
for (const item of ALLOW) {
  if (!existsSync(item)) continue;
  cpSync(item, `dist/${item}`, { recursive: true });
  console.log("copied", item);
}
