// Comic archives (CBR, CBZ): a RAR or ZIP file holding one picture per page.
//
// The container is recognised from its first bytes, not from the extension:
// ".cbr" files that are really ZIPs (and the other way round) are common.
// ZIP entries are read straight from the file; RAR ones go through the
// official unrar code compiled to WebAssembly, which writes to a temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import unrar from 'node-unrar-js';

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
// No real page is this large: it stops a crafted archive from filling memory.
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
// Open archives whose page list (and solid RAR contents) is kept around.
const MAX_OPEN = 2;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function isPage(name) {
  const parts = name.split(/[\\/]/);
  if (parts.some((part) => part.startsWith('.') || part === '__MACOSX')) return false;
  return path.extname(name).toLowerCase() in IMAGE_TYPES;
}

function containerOf(filePath) {
  const head = Buffer.alloc(8);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.subarray(0, 4).toString('latin1') === 'Rar!') return 'rar';
  if (head.subarray(0, 2).toString('latin1') === 'PK') return 'zip';
  throw new Error('archivio non riconosciuto (né RAR né ZIP)');
}

// ---------- ZIP ----------

function openZip(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) {
        reject(err);
        return;
      }
      const entries = new Map();
      zip.on('error', (error) => {
        zip.close();
        reject(error);
      });
      zip.on('entry', (entry) => {
        if (!entry.fileName.endsWith('/')) entries.set(entry.fileName, entry);
        zip.readEntry();
      });
      zip.on('end', () => {
        resolve({
          names: [...entries.keys()],
          read: (name) => readZipEntry(zip, entries.get(name)),
          close: () => zip.close(),
        });
      });
      zip.readEntry();
    });
  });
}

function readZipEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
      reject(new Error('pagina troppo grande'));
      return;
    }
    zip.openReadStream(entry, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  });
}

// ---------- RAR ----------

async function openRar(filePath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblioteca-rar-'));
  // Names inside the archive never reach the disk: every entry is written to
  // this one file, then read back or moved aside.
  const current = path.join(dir, 'current');
  const close = () => fs.rmSync(dir, { recursive: true, force: true });
  const extractor = () => unrar.createExtractorFromFile({
    filepath: filePath,
    targetPath: dir,
    filenameTransform: () => 'current',
  });

  try {
    const list = (await extractor()).getFileList();
    const headers = [...list.fileHeaders].filter((header) => !header.flags.directory);
    if (list.arcHeader.flags.headerEncrypted || headers.some((header) => header.flags.encrypted)) {
      throw new Error('archivio protetto da password');
    }
    const sizes = new Map(headers.map((header) => [header.name, header.unpSize]));
    const solid = list.arcHeader.flags.solid;
    let unpacked = null;

    // In a solid archive reaching a page means decompressing all the previous
    // ones, so everything is unpacked once and kept until the book is closed.
    const unpackAll = async () => {
      const files = new Map();
      const wanted = ({ name }) => sizes.has(name) && sizes.get(name) <= MAX_ENTRY_BYTES;
      for (const { fileHeader } of (await extractor()).extract({ files: wanted }).files) {
        const target = path.join(dir, String(files.size));
        fs.renameSync(current, target);
        files.set(fileHeader.name, target);
      }
      return files;
    };

    return {
      names: [...sizes.keys()],
      close,
      read: async (name) => {
        if (sizes.get(name) > MAX_ENTRY_BYTES) throw new Error('pagina troppo grande');
        if (solid) {
          unpacked ||= await unpackAll();
          return fs.readFileSync(unpacked.get(name));
        }
        const { files } = (await extractor()).extract({ files: [name] });
        if (![...files].length) throw new Error('pagina non trovata nell\'archivio');
        const data = fs.readFileSync(current);
        fs.rmSync(current);
        return data;
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}

// ---------- archives ----------

const openArchives = new Map(); // key -> { names, pages, read, close }

export function closeComics() {
  for (const archive of openArchives.values()) archive.close();
  openArchives.clear();
}

async function openComic(filePath) {
  const stat = fs.statSync(filePath);
  const key = `${filePath}\u0000${stat.size}\u0000${stat.mtimeMs}`;
  let archive = openArchives.get(key);
  if (archive) {
    openArchives.delete(key); // most recently used goes last
  } else {
    archive = containerOf(filePath) === 'rar' ? await openRar(filePath) : await openZip(filePath);
    archive.pages = archive.names.filter(isPage).sort(collator.compare);
    while (openArchives.size >= MAX_OPEN) {
      const [oldest, value] = openArchives.entries().next().value;
      openArchives.delete(oldest);
      value.close();
    }
  }
  openArchives.set(key, archive);
  if (!archive.pages.length) throw new Error('nessuna immagine nell\'archivio');
  return archive;
}

function decodeXml(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

/** Metadata from ComicInfo.xml, the de facto standard of comic taggers. */
export function parseComicInfo(xml) {
  const get = (tag) => {
    const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
    return (match && decodeXml(match[1])) || null;
  };
  const series = get('Series');
  const number = get('Number');
  const name = get('Title');
  const issue = series && number ? `${series} ${number}` : series;
  return {
    title: issue && name && issue !== name ? `${issue} - ${name}` : name || issue,
    author: get('Writer') || get('Penciller'),
    year: get('Year'),
    language: get('LanguageISO'),
    description: get('Summary'),
    publisher: get('Publisher'),
  };
}

export async function inspectComic(filePath) {
  const archive = await openComic(filePath);
  let metadata = {};
  const info = archive.names.find((name) => /(^|[\\/])ComicInfo\.xml$/i.test(name));
  if (info) {
    try {
      metadata = parseComicInfo((await archive.read(info)).toString('utf8'));
    } catch {
      metadata = {}; // broken tags must not hide the comic
    }
  }
  return { metadata, pageCount: archive.pages.length };
}

/** One page, exactly as stored in the archive. `number` starts from 1. */
export async function readComicPage(filePath, number) {
  const { pages, read } = await openComic(filePath);
  const name = pages[number - 1];
  if (!name) throw new Error(`pagina ${number} inesistente`);
  return { data: await read(name), contentType: IMAGE_TYPES[path.extname(name).toLowerCase()] };
}
