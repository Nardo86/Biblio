// DjVu documents, through the DjVuLibre command line tools (`ddjvu` and
// `djvused`): the Docker image ships them, elsewhere they must be installed.
import { execFile } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';
import { yearFromDate } from './pdf.js';

// Longest side of a rendered page: an A4 scan at 300 dpi stays at full
// resolution, 600 dpi ones are halved.
const MAX_SIDE = 3600;

function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve(stdout);
        return;
      }
      if (err.code === 'ENOENT') {
        reject(new Error('per i DjVu serve DjVuLibre (pacchetto djvulibre-bin)'));
        return;
      }
      reject(new Error(stderr.toString('utf8').trim().split('\n')[0] || err.message));
    });
  });
}

async function djvused(filePath, script) {
  return (await run('djvused', ['-u', '-e', script, filePath])).toString('utf8');
}

/** `key "value"` lines, as printed by djvused print-meta. */
export function parseDjvuMeta(text) {
  const meta = {};
  for (const match of text.matchAll(/^\s*(\S+)\s+"((?:[^"\\]|\\.)*)"/gm)) {
    meta[match[1].toLowerCase()] = match[2].replace(/\\(["\\])/g, '$1').trim();
  }
  return {
    title: meta.title || null,
    author: meta.author || null,
    year: yearFromDate(meta.year || meta.date || meta.creationdate),
    language: meta.language || null,
    description: meta.subject || meta.description || null,
    publisher: meta.publisher || null,
  };
}

export async function inspectDjvu(filePath) {
  const pageCount = parseInt(await djvused(filePath, 'n'), 10);
  if (!pageCount) throw new Error('nessuna pagina nel documento');
  return { metadata: parseDjvuMeta(await djvused(filePath, 'print-meta')), pageCount };
}

/** Decode a binary PPM (P6, 8 bit) into a canvas. */
function ppmToCanvas(ppm) {
  const header = ppm.subarray(0, 64).toString('latin1').match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
  if (!header) throw new Error('pagina DjVu non leggibile');
  const width = Number(header[1]);
  const height = Number(header[2]);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(width, height);
  const out = image.data;
  for (let from = header[0].length, to = 0; to < out.length; from += 3, to += 4) {
    out[to] = ppm[from];
    out[to + 1] = ppm[from + 1];
    out[to + 2] = ppm[from + 2];
    out[to + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/** One page rendered to JPEG. `number` starts from 1. */
export async function renderDjvuPage(filePath, number) {
  const size = await djvused(filePath, `select ${Number(number)}; size`);
  const width = Number(size.match(/width=(\d+)/)?.[1]);
  const height = Number(size.match(/height=(\d+)/)?.[1]);
  if (!width || !height) throw new Error(`pagina ${number} inesistente`);
  const subsample = Math.min(12, Math.ceil(Math.max(width, height) / MAX_SIDE));
  const ppm = await run('ddjvu', ['-format=ppm', `-page=${Number(number)}`, `-subsample=${subsample}`, filePath]);
  return { data: await ppmToCanvas(ppm).encode('jpeg', 86), contentType: 'image/jpeg' };
}
