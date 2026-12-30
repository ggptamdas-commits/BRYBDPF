// Copy only publishable static assets into dist/ (allowlist), build the
// static Tailwind CSS bundle, and optimize images for the deployed artifact.
// Everything else in the repo (schema, source, migrations, audit docs,
// android project) stays unpublished. functions/ is uploaded separately
// by Pages and must NOT be copied here.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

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

// --- Static Tailwind CSS (Phase 5) -------------------------------------
// Runs inside `npm install` (prepare), so the Pages dashboard build command
// needs no change. Output gets a content hash for immutable caching; the
// copied HTML in dist/ is rewritten to point at the hashed file.
mkdirSync("dist/assets", { recursive: true });
const tailwindBin = existsSync("node_modules/.bin/tailwindcss")
  ? "node_modules/.bin/tailwindcss"
  : "npx";
const tailwindArgs = tailwindBin === "npx"
  ? ["tailwindcss", "-i", "src/input.css", "-o", "dist/assets/app.css", "--minify"]
  : ["-i", "src/input.css", "-o", "dist/assets/app.css", "--minify"];
const tw = spawnSync(tailwindBin, tailwindArgs, { stdio: "inherit" });
if (tw.status !== 0) {
  console.error("Tailwind build failed");
  process.exit(tw.status || 1);
}
const css = readFileSync("dist/assets/app.css");
const hash = createHash("sha256").update(css).digest("hex").slice(0, 8);
const hashedName = `app.${hash}.css`;
writeFileSync(`dist/assets/${hashedName}`, css);
rmSync("dist/assets/app.css");
for (const page of ["dist/index.html", "dist/admin.html"]) {
  if (!existsSync(page)) continue;
  const html = readFileSync(page, "utf8").replaceAll("/assets/app.css", `/assets/${hashedName}`);
  writeFileSync(page, html);
}
console.log("built", `dist/assets/${hashedName}`, css.length, "bytes");

// --- Image optimization (deployed artifact only; repo originals stay) ---
try {
  const sharp = (await import("sharp")).default;
  const jobs = [
    // Logo is shown at 40-48px; 256px keeps retina sharpness.
    ["dist/branding/logo.png", 256],
    ["dist/icons/icon-192.png", 192],
    ["dist/icons/icon-512.png", 512],
  ];
  for (const [file, size] of jobs) {
    if (!existsSync(file)) continue;
    const before = readFileSync(file).length;
    const out = await sharp(file)
      .resize(size, size, { fit: "inside", withoutEnlargement: true })
      .png({ palette: true, quality: 80, compressionLevel: 9 })
      .toBuffer();
    if (out.length < before) writeFileSync(file, out);
    console.log("optimized", file, before, "->", Math.min(before, out.length));
  }

  // Self-host team photos (was postimg.cc hotlink): download at build time,
  // resize to 128px WebP, rewrite dist/index.html. Any failure keeps the
  // original hotlink so the build never breaks on a third-party outage.
  const team = [
    ["https://i.postimg.cc/rFHw07Q1/FB-IMG-1790600498901.jpg", "dist/branding/team-director.webp"],
    ["https://i.postimg.cc/LswWjBrm/FB-IMG-1790600933140.jpg", "dist/branding/team-developer.webp"],
  ];
  let indexHtml = existsSync("dist/index.html") ? readFileSync("dist/index.html", "utf8") : "";
  for (const [url, dest] of team) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const out = await sharp(buf)
        .resize(128, 128, { fit: "cover" })
        .webp({ quality: 80 })
        .toBuffer();
      writeFileSync(dest, out);
      indexHtml = indexHtml.replaceAll(url, `/${dest.replace("dist/", "")}`);
      console.log("self-hosted", dest, out.length, "bytes");
    } catch (err) {
      console.warn("team photo self-host skipped:", String(err?.message || err).slice(0, 120));
    }
  }
  if (indexHtml) writeFileSync("dist/index.html", indexHtml);
} catch (err) {
  console.warn("image optimization skipped:", String(err?.message || err).slice(0, 160));
}
