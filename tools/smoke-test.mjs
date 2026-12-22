// Smoke test for the parsing layer: metadata, chapters and cover rendering.
// Usage: node tools/smoke-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadImage } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import { readEpubMetadata, getEpubChapters, getEpubChapter, getEpubAsset, firstChapterText } from '../server/metadata/epub.js';
import { readPdfMetadata, renderPdfPage } from '../server/metadata/pdf.js';
import { renderTextCover, normalizeImage } from '../server/covers.js';
import { formatOf, kindOf } from '../server/formats.js';
import { inspectPages, readPage } from '../server/pages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'sample-library');

const files = fs.readdirSync(LIB).filter(formatOf).sort();
let failures = 0;

// What the comic and DjVu samples must contain (see make-samples.mjs). The
// third comic page is a landscape spread: it also proves the page order, since
// its name (9.jpg) sorts after 10.jpg as plain text.
const COMIC_SIZES = ['600x900', '600x900', '1200x900', '600x900'];
const EXPECTED = {
  'Il gatto e la luna.cbz': { title: 'Il gatto e la luna 1', author: 'Redazione Biblioteca', year: '2024', sizes: COMIC_SIZES },
  'fumetto_senza_metadati.cbr': { title: undefined, author: undefined, year: undefined, sizes: COMIC_SIZES },
  'Scansione di prova.djvu': { title: 'Scansione di prova', author: 'Redazione Biblioteca', year: '1998', sizes: ['600x900', '600x900'] },
};

for (const name of files) {
  const full = path.join(LIB, name);
  try {
    if (kindOf(formatOf(name)) === 'images') {
      const coverPath = path.join(os.tmpdir(), `biblioteca-smoke-${process.pid}.jpg`);
      const { metadata, pageCount, cover } = await inspectPages(full, { coverPath });
      const sizes = [];
      for (let number = 1; number <= pageCount; number += 1) {
        const image = await loadImage(Buffer.from((await readPage(full, number)).data));
        sizes.push(`${image.width}x${image.height}`);
      }
      console.log(`${formatOf(name).toUpperCase()} ${name}`);
      console.log(`  title=${metadata.title} author=${metadata.author} year=${metadata.year} pages=${sizes.join(' ')}`);
      const { title, author, year } = metadata;
      assert.deepEqual({ title, author, year, sizes }, EXPECTED[name]);
      assert.ok(cover && fs.statSync(coverPath).size > 0, 'no cover');
      fs.rmSync(coverPath);
      await assert.rejects(readPage(full, pageCount + 1));
    } else if (name.toLowerCase().endsWith('.epub')) {
      const { metadata, coverData } = readEpubMetadata(full);
      const chapters = getEpubChapters(full);
      const chapter = getEpubChapter(full, 1);
      const first = firstChapterText(full);
      console.log(`EPUB ${name}`);
      console.log(`  title=${metadata.title} author=${metadata.author} year=${metadata.year} lang=${metadata.language}`);
      console.log(`  chapters=${chapters.length} coverBytes=${coverData ? coverData.length : 0} firstText=${first.text.length}`);
      if (coverData) {
        const jpeg = await normalizeImage(coverData);
        console.log(`  normalized cover jpeg bytes=${jpeg.length}`);
      } else {
        const jpeg = await renderTextCover({ title: metadata.title, author: metadata.author, text: first.text });
        console.log(`  generated text cover bytes=${jpeg.length}`);
      }
      console.log(`  chapter1 html=${chapter.html.length} baseDir=${chapter.baseDir}`);
      if (name.includes('sentiero')) {
        const asset = getEpubAsset(full, 'OEBPS/images/illustration.png');
        console.log(`  asset illustration=${asset ? asset.contentType + ' ' + asset.data.length : 'MISSING'}`);
        if (!asset) failures += 1;
      }
    } else {
      const { metadata, pageCount } = await readPdfMetadata(full);
      const jpeg = await renderPdfPage(full, 1, 600);
      console.log(`PDF ${name}`);
      console.log(`  title=${metadata.title} author=${metadata.author} year=${metadata.year} pages=${pageCount}`);
      console.log(`  rendered page1 jpeg bytes=${jpeg.length}`);
      fs.writeFileSync(`/tmp/cover-${name.replace(/\W+/g, '_')}.jpg`, jpeg);
    }
  } catch (err) {
    failures += 1;
    console.error(`FAILED ${name}: ${err.stack}`);
  }
}

console.log(failures ? `\n${failures} failure(s)` : '\nall good');
process.exit(failures ? 1 : 0);
