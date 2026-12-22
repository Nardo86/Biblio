// Copy the pdf.js browser build and the interface font into public/vendor, so
// the app never depends on a CDN at runtime. Runs before `npm start` and during docker build.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'node_modules', 'pdfjs-dist');
const TARGET = path.join(ROOT, 'public', 'vendor', 'pdfjs');

const FILES = ['build/pdf.mjs', 'build/pdf.worker.mjs'];
const DIRS = ['standard_fonts', 'cmaps'];

function copyRecursive(from, to) {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(to, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) count += copyRecursive(src, dest);
    else {
      fs.copyFileSync(src, dest);
      count += 1;
    }
  }
  return count;
}

if (!fs.existsSync(SOURCE)) {
  console.warn('[vendor] pdfjs-dist is not installed; skipping vendoring');
  process.exit(0);
}

fs.mkdirSync(TARGET, { recursive: true });
let copied = 0;
for (const rel of FILES) {
  const src = path.join(SOURCE, rel);
  if (!fs.existsSync(src)) {
    console.warn(`[vendor] missing ${rel} in pdfjs-dist`);
    continue;
  }
  fs.copyFileSync(src, path.join(TARGET, path.basename(rel)));
  copied += 1;
}

// pdf.js finds page N by reading the dictionary of every page before it, and
// it looks up the last page as soon as a file is opened. In scanned books those
// dictionaries sit next to the page images, so opening one downloaded the
// whole file (60 MB for 99 pages). When a node has as many kids as pages, each
// kid is one page: go straight to the wanted one.
const WORKER = path.join(TARGET, 'pdf.worker.mjs');
const KIDS_LOOP = '      for (let last = kids.length - 1; last >= 0; last--) {\n        const lastKid = kids[last];';
const DIRECT_PAGE = `      if (count === kids.length) {
        const pageRef = kids[pageIndex - currentPageIndex];
        if (pageRef instanceof Ref && !visitedNodes.has(pageRef)) {
          const pageDict = await (pageDictCache.get(pageRef) || xref.fetchAsync(pageRef));
          if (pageDict instanceof Dict && isName(pageDict.get("Type"), "Page")) {
            pageKidsCountCache.put(pageRef, 1);
            pageIndexCache.put(pageRef, pageIndex);
            return [pageDict, pageRef];
          }
        }
      }
`;
const workerParts = fs.readFileSync(WORKER, 'utf8').split(KIDS_LOOP);
if (workerParts.length !== 2) {
  console.error('[vendor] pdf.js changed: review the direct page lookup patch in tools/vendor.mjs');
  process.exit(1);
}
fs.writeFileSync(WORKER, workerParts.join(DIRECT_PAGE + KIDS_LOOP));

for (const dir of DIRS) copied += copyRecursive(path.join(SOURCE, dir), path.join(TARGET, dir));
console.log(`[vendor] pdf.js assets ready in public/vendor/pdfjs (${copied} files)`);

const FONT_SOURCE = path.join(ROOT, 'node_modules', '@fontsource-variable', 'bricolage-grotesque', 'files');
const FONT_TARGET = path.join(ROOT, 'public', 'vendor', 'fonts');
fs.mkdirSync(FONT_TARGET, { recursive: true });
for (const subset of ['latin', 'latin-ext']) {
  const name = `bricolage-grotesque-${subset}-wght-normal.woff2`;
  if (fs.existsSync(path.join(FONT_SOURCE, name))) {
    fs.copyFileSync(path.join(FONT_SOURCE, name), path.join(FONT_TARGET, name));
  } else {
    console.warn(`[vendor] missing font ${name}`);
  }
}
