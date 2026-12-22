// Pages worker: opens comics and DjVu files in a process of its own, so that
// neither slow archives nor a crash in a decoder can touch the HTTP server.
// Requests are handled one at a time, in order.
import fs from 'node:fs';
import { formatOf } from './formats.js';
import { closeComics, inspectComic, readComicPage } from './metadata/comic.js';
import { inspectDjvu, renderDjvuPage } from './metadata/djvu.js';
import { pageToCover } from './covers.js';

function inspect(file) {
  return formatOf(file) === 'djvu' ? inspectDjvu(file) : inspectComic(file);
}

function readPage(file, number) {
  return formatOf(file) === 'djvu' ? renderDjvuPage(file, number) : readComicPage(file, number);
}

/** Metadata, page count and, when coverPath is given, the first page as cover. */
async function inspectWithCover({ file, coverPath }) {
  const result = { ...(await inspect(file)), cover: false };
  if (coverPath) {
    try {
      const jpeg = await pageToCover((await readPage(file, 1)).data);
      const tmp = `${coverPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, jpeg);
      fs.renameSync(tmp, coverPath);
      result.cover = true;
    } catch (err) {
      console.warn(`[cover] cannot use the first page of ${file}: ${err.message}`);
    }
  }
  return result;
}

const OPERATIONS = {
  inspect: inspectWithCover,
  page: ({ file, number }) => readPage(file, number),
};

let queue = Promise.resolve();
process.on('message', ({ id, operation, args }) => {
  queue = queue.then(async () => {
    try {
      const result = await OPERATIONS[operation](args);
      process.send({ id, result });
    } catch (err) {
      process.send({ id, error: err?.message || String(err) });
    }
  });
});

process.on('exit', closeComics);
process.on('disconnect', () => process.exit(0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
