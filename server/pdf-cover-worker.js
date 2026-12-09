// Cover worker: renders metadata and the first page of one PDF in a separate
// process, so a large scan can never block the HTTP server's event loop.
import fs from 'node:fs';
import path from 'node:path';
import { inspectPdf } from './metadata/pdf.js';

const RESULT_MARK = '@@PDF_RESULT@@';
const [filePath, coverPathArg, widthArg] = process.argv.slice(2);
const coverPath = coverPathArg && coverPathArg !== '-' ? coverPathArg : null;
const coverWidth = Number(widthArg) || 600;

try {
  const { metadata, pageCount, cover } = await inspectPdf(filePath, {
    coverWidth,
    withCover: Boolean(coverPath),
  });
  if (cover && coverPath) {
    fs.mkdirSync(path.dirname(coverPath), { recursive: true });
    const tmp = `${coverPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, cover);
    fs.renameSync(tmp, coverPath);
  }
  const payload = RESULT_MARK + JSON.stringify({ metadata, pageCount, cover: Boolean(cover) }) + '\n';
  process.stdout.write(payload, () => process.exit(0));
} catch (err) {
  process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
}
