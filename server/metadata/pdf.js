// PDF metadata extraction and first-page rendering, using pdf.js in Node.
// pdf.js expects a handful of DOM globals; @napi-rs/canvas provides them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, DOMMatrix, ImageData, Path2D } from '@napi-rs/canvas';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STANDARD_FONTS = path.join(ROOT, 'public', 'vendor', 'pdfjs', 'standard_fonts') + path.sep;

if (!globalThis.DOMMatrix) globalThis.DOMMatrix = DOMMatrix;
if (!globalThis.ImageData) globalThis.ImageData = ImageData;
if (!globalThis.Path2D) globalThis.Path2D = Path2D;

let pdfjsPromise = null;
export function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

function clean(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text || null;
}

/** Extract a 4-digit year from PDF dates (D:YYYYMMDDHHmmSS...) or free text. */
export function yearFromDate(value) {
  if (!value) return null;
  const m = String(value).match(/(1[5-9]\d{2}|20\d{2}|21\d{2})/);
  return m ? m[1] : null;
}

async function openDocument(filePath) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(fs.readFileSync(filePath));
  const options = {
    data,
    verbosity: 0,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
  };
  if (fs.existsSync(STANDARD_FONTS)) options.standardFontDataUrl = STANDARD_FONTS;
  return pdfjs.getDocument(options).promise;
}

async function extractMetadata(doc) {
  let info = {};
  let xmp = null;
  try {
    const meta = await doc.getMetadata();
    info = meta.info || {};
    xmp = meta.metadata || null;
  } catch {
    info = {};
  }
  const xmpGet = (key) => {
    try {
      return xmp && typeof xmp.get === 'function' ? clean(xmp.get(key)) : null;
    } catch {
      return null;
    }
  };
  return {
    title: clean(info.Title) || xmpGet('dc:title') || null,
    author: clean(info.Author) || xmpGet('dc:creator') || null,
    year: yearFromDate(info.CreationDate) || yearFromDate(xmpGet('xmp:createdate')) || yearFromDate(xmpGet('dc:date')),
    language: xmpGet('dc:language'),
    description: clean(info.Subject) || xmpGet('dc:description') || null,
    publisher: xmpGet('dc:publisher') || null,
  };
}

/**
 * Render a single page to a JPEG buffer at (about) targetWidth pixels wide.
 * Scanned pages can be huge, so the scale is capped by the target width instead
 * of being floored at a large value.
 * @returns {Promise<Buffer>} jpeg bytes
 */
async function renderPageToJpeg(doc, pageNumber = 1, targetWidth = 600) {
  const page = await doc.getPage(Math.min(Math.max(pageNumber, 1), doc.numPages));
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(Math.max(targetWidth / base.width, 0.02), 3);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, intent: 'display' }).promise;
  page.cleanup();
  return canvas.encode('jpeg', 82);
}

export async function readPdfMetadata(filePath) {
  const doc = await openDocument(filePath);
  try {
    return { metadata: await extractMetadata(doc), pageCount: doc.numPages };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

export async function renderPdfPage(filePath, pageNumber = 1, targetWidth = 600) {
  const doc = await openDocument(filePath);
  try {
    return await renderPageToJpeg(doc, pageNumber, targetWidth);
  } finally {
    await doc.destroy().catch(() => {});
  }
}

/**
 * Metadata plus a cover rendered from the first page only, opening the file
 * once. Used by the cover worker child process.
 */
export async function inspectPdf(filePath, { coverWidth = 600, withCover = true } = {}) {
  const doc = await openDocument(filePath);
  try {
    const metadata = await extractMetadata(doc);
    const cover = withCover ? await renderPageToJpeg(doc, 1, coverWidth) : null;
    return { metadata, pageCount: doc.numPages, cover };
  } finally {
    await doc.destroy().catch(() => {});
  }
}
