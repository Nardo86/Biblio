// Checks for the title/author cleanup and for the one-shot backfill that
// rewrites rows already in an existing database.
// Usage: node tools/clean-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { cleanTitle, cleanAuthor, shortTitle } from '../server/metadata/clean.js';
import { openDatabase } from '../server/db.js';
import { runCleanBackfill } from '../server/backfill.js';

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures += 1;
    console.log(`FAIL ${name}: ${err.message}`);
  }
}

// ---------- authors ----------
const authors = [
  ['Carroll, Lewis, 1832-1898', 'Lewis Carroll'],
  ['CARROLL, LEWIS', 'Lewis Carroll'],
  ['Tenniel, John (1820-1914)', 'John Tenniel'],
  ['Melville, Herman, 1819-1891, author', 'Herman Melville'],
  ['Carroll, Lewis, 1832-1898; Tenniel, John, 1820-1914', 'Lewis Carroll; John Tenniel'],
  ['Herman Melville and John Smith', 'Herman Melville; John Smith'],
  ['de la Cruz, Juan, 1500-1560', 'Juan de la Cruz'],
  ['Smith, John, Jr.', 'John Smith'],
  ['  by   Dante   Alighieri  ', 'Dante Alighieri'],
  ['Lewis Carroll', 'Lewis Carroll'],
  ['1832-1898', null],
  ['[illustratore]', null],
  ['', null],
];
for (const [raw, expected] of authors) {
  check(`author ${JSON.stringify(raw)}`, () => assert.equal(cleanAuthor(raw), expected));
}

// ---------- titles ----------
const titles = [
  ['Moby-Dick; or, The whale', 'Moby-Dick; or, The whale'],
  ['Moby Dick; Or, The Whale', 'Moby Dick; Or, The Whale'],
  ['MOBY DICK; OR, THE WHALE', 'Moby Dick; or, the Whale'],
  ['  THE GREAT GATSBY.  ', 'The Great Gatsby'],
  ["Alice's adventures in Wonderland : and, Through the looking-glass ...",
    "Alice's adventures in Wonderland: and, Through the looking-glass"],
  ['Title , subtitle', 'Title, subtitle'],
  ['The Story of My Life / With her letters (1887-1901) and a supplementary account of her education',
    'The Story of My Life'],
  ['Dante / Inferno', 'Dante / Inferno'],
  ['***', null],
  ['', null],
];
for (const [raw, expected] of titles) {
  check(`title ${JSON.stringify(raw)}`, () => assert.equal(cleanTitle(raw), expected));
}

// ---------- short titles ----------
const shorts = [
  ["Alice's adventures in Wonderland : and, Through the looking-glass", "Alice's adventures in Wonderland"],
  ['Moby-Dick; or, The whale', 'Moby-Dick'],
  ['Star Wars: A New Hope', 'Star Wars: A New Hope'],
  ['Dante Alighieri', 'Dante Alighieri'],
];
for (const [raw, expected] of shorts) {
  check(`short ${JSON.stringify(raw)}`, () => assert.equal(shortTitle(raw), expected));
}
check('short title is capped', () => {
  const long = 'Una storia lunghissima senza sottotitolo che continua ancora e ancora per molte parole';
  const short = shortTitle(long);
  assert.ok(short.length <= 73, `too long: ${short.length}`);
  assert.ok(short.endsWith('…'));
});

// ---------- backfill of an existing database ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-clean-'));
const dbPath = path.join(dir, 'biblioteca.db');

// A database written by the previous release: no title_short/title_raw columns.
const legacy = new Database(dbPath);
legacy.exec(`
  CREATE TABLE books (
    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, rel_path TEXT,
    library_root TEXT, format TEXT NOT NULL, title TEXT, author TEXT, year TEXT,
    language TEXT, description TEXT, publisher TEXT, page_count INTEGER,
    cover_file TEXT, cover_source TEXT, size INTEGER, mtime INTEGER,
    missing INTEGER NOT NULL DEFAULT 0, scan_error TEXT, added_at INTEGER, updated_at INTEGER,
    edited_title INTEGER NOT NULL DEFAULT 0, edited_author INTEGER NOT NULL DEFAULT 0,
    edited_year INTEGER NOT NULL DEFAULT 0, edited_description INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
`);
const insert = legacy.prepare(`INSERT INTO books (path, format, title, author, edited_title, edited_author)
  VALUES (?, 'epub', ?, ?, ?, ?)`);
insert.run('/books/alice.epub', "Alice's adventures in Wonderland : and, Through the looking-glass ...", 'Carroll, Lewis, 1832-1898', 0, 0);
insert.run('/books/moby.epub', 'MOBY DICK; OR, THE WHALE', 'Melville, Herman, 1819-1891', 0, 0);
insert.run('/books/mine.epub', 'Mio titolo a mano', 'Mio autore', 1, 1);
legacy.close();

const db = openDatabase(dbPath);
const first = runCleanBackfill(db);
check('backfill ran once', () => assert.equal(first.ran, true));
check('backfill touched every row', () => assert.equal(first.updated, 3));

const row = (p) => db.prepare('SELECT * FROM books WHERE path = ?').get(p);
check('author inverted and dates dropped', () => assert.equal(row('/books/alice.epub').author, 'Lewis Carroll'));
check('original author kept', () => assert.equal(row('/books/alice.epub').author_raw, 'Carroll, Lewis, 1832-1898'));
check('trailing punctuation and subtitle kept in the title',
  () => assert.equal(row('/books/alice.epub').title, "Alice's adventures in Wonderland: and, Through the looking-glass"));
check('short title for the grid', () => assert.equal(row('/books/alice.epub').title_short, "Alice's adventures in Wonderland"));
check('all-caps title normalised', () => assert.equal(row('/books/moby.epub').title, 'Moby Dick; or, the Whale'));
check('manual title untouched', () => assert.equal(row('/books/mine.epub').title, 'Mio titolo a mano'));
check('manual author untouched', () => assert.equal(row('/books/mine.epub').author, 'Mio autore'));
check('manual row still gets a grid label', () => assert.equal(row('/books/mine.epub').title_short, 'Mio titolo a mano'));

const second = runCleanBackfill(db);
check('backfill does not run twice', () => assert.equal(second.ran, false));
db.close();
fs.rmSync(dir, { recursive: true, force: true });

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
