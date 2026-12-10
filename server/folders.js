// Folder tree for the library browser.
//
// The tree is derived from the scanned books and rebuilt once per scan. Each
// row carries the recursive book counts and the four covers used for the
// composite image, so opening a page reads one row per folder instead of
// walking the library. Composite images are rendered lazily, once per folder
// content change, and cached on disk next to the book covers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { COVER_WIDTH, COVER_HEIGHT } from './covers.js';

const MAX_COMPOSITE = 4;
const GAP = 6;

/** Stable id of a folder inside a library root, used for the cached image. */
export function folderKey(libraryRoot, relPath) {
  return crypto.createHash('sha1').update(`${libraryRoot}\u0000${relPath}`).digest('hex').slice(0, 16);
}

/** Directory part of a book's relative path ('' for books in the root). */
export function relDirOf(relPath) {
  const dir = path.dirname(String(relPath || ''));
  return dir === '.' || dir === '' ? '' : dir;
}

export function folderDisplayName(libraryRoot, relPath) {
  if (relPath) return path.posix.basename(relPath);
  const base = path.basename(String(libraryRoot || ''));
  return base || String(libraryRoot || 'Libreria');
}

/** Ancestor relative paths, deepest first, root ('') last. */
export function ancestorPaths(relPath) {
  const chain = [relPath];
  let current = relPath;
  while (current) {
    const cut = current.lastIndexOf('/');
    current = cut === -1 ? '' : current.slice(0, cut);
    chain.push(current);
  }
  return chain;
}

function byTitle(a, b) {
  return String(a.title || '').localeCompare(String(b.title || ''), 'it', { sensitivity: 'base' });
}

/**
 * Rebuild the folder rows from the books table. Runs after every scan: a
 * couple of aggregate queries plus one row per folder, never per request.
 */
export function rebuildFolders(db) {
  const epoch = Date.now();
  const groups = db
    .prepare(`SELECT library_root AS root, IFNULL(dir_rel, '') AS dir,
        SUM(CASE WHEN missing = 0 THEN 1 ELSE 0 END) AS live,
        SUM(CASE WHEN missing = 1 THEN 1 ELSE 0 END) AS gone
      FROM books
      WHERE library_root IS NOT NULL AND library_root <> ''
      GROUP BY library_root, IFNULL(dir_rel, '')`)
    .all();

  const folders = new Map();
  const entry = (root, dir) => {
    const key = `${root}\u0000${dir}`;
    let folder = folders.get(key);
    if (!folder) {
      folder = {
        root,
        dir,
        depth: dir ? dir.split('/').length : 0,
        live: 0,
        gone: 0,
        direct: 0,
        directGone: 0,
      };
      folders.set(key, folder);
    }
    return folder;
  };

  for (const group of groups) {
    // A book counts for its own folder and for every ancestor.
    for (const dir of ancestorPaths(group.dir)) {
      const folder = entry(group.root, dir);
      folder.live += group.live;
      folder.gone += group.gone;
    }
    const own = entry(group.root, group.dir);
    own.direct += group.live;
    own.directGone += group.gone;
  }

  const upsert = db.prepare(`INSERT INTO folders (
      library_root, rel_path, parent_rel_path, name, depth,
      book_count, missing_count, direct_count, scan_epoch, updated_at
    ) VALUES (
      @library_root, @rel_path, @parent_rel_path, @name, @depth,
      @book_count, @missing_count, @direct_count, @scan_epoch, @updated_at
    )
    ON CONFLICT(library_root, rel_path) DO UPDATE SET
      parent_rel_path = excluded.parent_rel_path,
      name = excluded.name,
      depth = excluded.depth,
      book_count = excluded.book_count,
      missing_count = excluded.missing_count,
      direct_count = excluded.direct_count,
      scan_epoch = excluded.scan_epoch,
      updated_at = excluded.updated_at`);

  const selectDirect = db.prepare(`SELECT id, title, cover_file, updated_at FROM books
    WHERE folder_id = ? AND missing = 0 AND cover_file IS NOT NULL
    ORDER BY LOWER(IFNULL(title, '')) LIMIT ${MAX_COMPOSITE}`);

  const rows = db.transaction(() => {
    for (const folder of folders.values()) {
      upsert.run({
        library_root: folder.root,
        rel_path: folder.dir,
        parent_rel_path: folder.dir === '' ? null : relDirOf(folder.dir),
        name: folderDisplayName(folder.root, folder.dir),
        depth: folder.depth,
        book_count: folder.live,
        missing_count: folder.gone,
        direct_count: folder.direct,
        scan_epoch: epoch,
        updated_at: epoch,
      });
    }

    // Books point at their folder, so a folder page is one indexed query and
    // the cover pass below can read the direct books of each folder.
    db.prepare(`UPDATE books SET folder_id = (
        SELECT f.id FROM folders f
        WHERE f.library_root = books.library_root AND f.rel_path = IFNULL(books.dir_rel, ''))
      WHERE library_root IS NOT NULL AND library_root <> ''`).run();

    // Parent ids, then drop folders whose books are gone from the scan.
    db.prepare(`UPDATE folders SET parent_id = (
        SELECT p.id FROM folders p
        WHERE p.library_root = folders.library_root AND p.rel_path = folders.parent_rel_path)
      WHERE parent_rel_path IS NOT NULL`).run();
    db.prepare('DELETE FROM folders WHERE scan_epoch IS NULL OR scan_epoch <> ?').run(epoch);

    const stored = db
      .prepare('SELECT id, parent_id, depth FROM folders WHERE scan_epoch = ?')
      .all(epoch);

    const children = new Map();
    for (const row of stored) {
      if (!row.parent_id) continue;
      if (!children.has(row.parent_id)) children.set(row.parent_id, []);
      children.get(row.parent_id).push(row);
    }

    // Deepest first: a folder only needs its own books plus the top four of
    // each child, so the whole tree costs four rows per folder.
    const top = new Map();
    const updateCover = db.prepare('UPDATE folders SET cover_sig = ?, cover_books = ? WHERE id = ?');
    for (const row of stored.sort((a, b) => b.depth - a.depth)) {
      const candidates = selectDirect.all(row.id);
      for (const child of children.get(row.id) || []) candidates.push(...(top.get(child.id) || []));
      candidates.sort(byTitle);
      const picked = [];
      const seen = new Set();
      for (const book of candidates) {
        if (seen.has(book.id)) continue;
        seen.add(book.id);
        picked.push(book);
        if (picked.length === MAX_COMPOSITE) break;
      }
      top.set(row.id, picked);
      const sig = picked.length
        ? crypto.createHash('sha1')
          .update(picked.map((b) => `${b.id}:${b.cover_file}:${b.updated_at}`).join('|'))
          .digest('hex')
          .slice(0, 12)
        : null;
      updateCover.run(sig, picked.length ? JSON.stringify(picked.map((b) => b.id)) : null, row.id);
    }

    return folders.size;
  })();

  return { folders: rows };
}

/**
 * Databases written before the folder tree existed have no dir_rel: fill it
 * once and rebuild the tree, so the first page after an upgrade is correct
 * without waiting for a scan.
 */
export function runFolderBackfill(db) {
  const rows = db.prepare('SELECT id, rel_path FROM books WHERE dir_rel IS NULL').all();
  if (rows.length) {
    const update = db.prepare('UPDATE books SET dir_rel = ? WHERE id = ?');
    db.transaction(() => {
      for (const row of rows) update.run(relDirOf(row.rel_path), row.id);
    })();
  }
  const folderCount = db.prepare('SELECT COUNT(*) AS n FROM folders').get().n;
  if (rows.length || !folderCount) {
    const bookCount = db.prepare('SELECT COUNT(*) AS n FROM books').get().n;
    if (bookCount) rebuildFolders(db);
  }
  return { books: rows.length };
}

/** Folder row plus its children and its own books, for the folder page. */
export function getFolder(db, id) {
  return db.prepare('SELECT * FROM folders WHERE id = ?').get(Number(id));
}

export function getBreadcrumb(db, folder) {
  const paths = ancestorPaths(folder.rel_path);
  const placeholders = paths.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT * FROM folders WHERE library_root = ? AND rel_path IN (${placeholders})`)
    .all(folder.library_root, ...paths);
  const byPath = new Map(rows.map((row) => [row.rel_path, row]));
  return paths
    .slice()
    .reverse()
    .map((p) => byPath.get(p))
    .filter(Boolean);
}

function drawCell(ctx, image, x, y, width, height) {
  // Cover-fit: fill the cell, keep the proportions, crop what overflows.
  const scale = Math.max(width / image.width, height / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.drawImage(image, x + (width - w) / 2, y + (height - h) / 2, w, h);
  ctx.restore();
}

/** Cell layout for 1..4 covers: 2 side by side, 3 with the first larger. */
export function compositeLayout(count) {
  const W = COVER_WIDTH;
  const H = COVER_HEIGHT;
  const halfW = Math.round((W - GAP) / 2);
  const halfH = Math.round((H - GAP) / 2);
  if (count <= 1) return [[0, 0, W, H]];
  if (count === 2) return [[0, 0, halfW, H], [halfW + GAP, 0, W - halfW - GAP, H]];
  if (count === 3) {
    return [
      [0, 0, halfW, H],
      [halfW + GAP, 0, W - halfW - GAP, halfH],
      [halfW + GAP, halfH + GAP, W - halfW - GAP, H - halfH - GAP],
    ];
  }
  return [
    [0, 0, halfW, halfH],
    [halfW + GAP, 0, W - halfW - GAP, halfH],
    [0, halfH + GAP, halfW, H - halfH - GAP],
    [halfW + GAP, halfH + GAP, W - halfW - GAP, H - halfH - GAP],
  ];
}

/** JPEG composite of the first covers of a folder; null when none is usable. */
export async function renderFolderCover({ coversDir, books }) {
  const images = [];
  for (const row of books) {
    if (!row || !row.cover_file) continue;
    const file = path.join(coversDir, row.cover_file);
    try {
      if (!fs.existsSync(file)) continue;
      images.push(await loadImage(fs.readFileSync(file)));
    } catch {
      // A broken cover must not break the folder card.
    }
  }
  if (!images.length) return null;

  const canvas = createCanvas(COVER_WIDTH, COVER_HEIGHT);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#eae5da';
  ctx.fillRect(0, 0, COVER_WIDTH, COVER_HEIGHT);
  const cells = compositeLayout(images.length);
  images.forEach((image, index) => {
    const [x, y, w, h] = cells[index];
    drawCell(ctx, image, x, y, w, h);
  });
  return canvas.encode('jpeg', 84);
}

export function compositeFileName(folder) {
  if (!folder.cover_sig) return null;
  return `${folderKey(folder.library_root, folder.rel_path)}-${folder.cover_sig}.jpg`;
}
