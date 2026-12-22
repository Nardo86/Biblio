// Supported book formats, keyed by file extension.
//
// `kind` picks the reader and the scan path:
//   epub    chapters in an iframe
//   pdf     pages drawn in the browser by pdf.js
//   images  pages served as pictures by the pages worker (comics, DjVu)
import path from 'node:path';

export const FORMATS = {
  epub: { kind: 'epub', extensions: ['.epub'], mime: 'application/epub+zip' },
  pdf: { kind: 'pdf', extensions: ['.pdf'], mime: 'application/pdf' },
  cbr: { kind: 'images', extensions: ['.cbr'], mime: 'application/vnd.comicbook-rar' },
  cbz: { kind: 'images', extensions: ['.cbz'], mime: 'application/vnd.comicbook+zip' },
  djvu: { kind: 'images', extensions: ['.djvu', '.djv'], mime: 'image/vnd.djvu' },
};

const BY_EXTENSION = new Map(
  Object.entries(FORMATS).flatMap(([format, info]) => info.extensions.map((ext) => [ext, format])),
);

/** Format of a file from its extension, or null when it is not a book. */
export function formatOf(filePath) {
  return BY_EXTENSION.get(path.extname(String(filePath)).toLowerCase()) || null;
}

export function kindOf(format) {
  return FORMATS[format]?.kind || null;
}

/** File name without the extension, when the extension is a book format. */
export function stripBookExtension(fileName) {
  const base = path.basename(String(fileName));
  return formatOf(base) ? base.slice(0, -path.extname(base).length) : base;
}
