// One-shot backfill for the title/author cleanup.
//
// The incremental scan skips files whose size and mtime did not change, so a
// database filled by an older release would keep its dirty titles forever.
// This rewrites the existing rows once (keyed in the meta table) using the
// same deterministic cleaners the scan uses, and never touches a field a user
// edited by hand.
import { getMeta, setMeta } from './db.js';
import { cleanTitle, cleanAuthor, shortTitle } from './metadata/clean.js';

export const CLEAN_BACKFILL_KEY = 'clean_backfill_v1';

/**
 * @returns {{ran: boolean, updated: number}}
 */
export function runCleanBackfill(db) {
  if (getMeta(db, CLEAN_BACKFILL_KEY)) return { ran: false, updated: 0 };

  const rows = db
    .prepare(`SELECT id, title, title_raw, title_short, author, author_raw, edited_title, edited_author
      FROM books`)
    .all();
  const update = db.prepare(`UPDATE books
    SET title = @title, title_short = @title_short, title_raw = @title_raw,
        author = @author, author_raw = @author_raw
    WHERE id = @id`);

  let updated = 0;
  const work = db.transaction(() => {
    for (const row of rows) {
      const rawTitle = row.title_raw || row.title;
      const rawAuthor = row.author_raw || row.author;
      const title = row.edited_title ? row.title : cleanTitle(rawTitle);
      const author = row.edited_author ? row.author : cleanAuthor(rawAuthor);

      update.run({
        id: row.id,
        // An edited field is left exactly as the user typed it; its raw
        // columns stay as they were so the original value is never lost.
        title: row.edited_title ? row.title : title,
        title_raw: row.edited_title ? row.title_raw : rawTitle,
        title_short: shortTitle(row.edited_title ? row.title : title),
        author: row.edited_author ? row.author : author,
        author_raw: row.edited_author ? row.author_raw : rawAuthor,
      });
      updated += 1;
    }
    setMeta(db, CLEAN_BACKFILL_KEY, String(Date.now()));
  });
  work();

  if (updated) console.log(`[db] cleaned titles and authors of ${updated} existing book(s)`);
  return { ran: true, updated };
}
