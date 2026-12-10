// Deterministic cleanup of dirty title/author strings coming from metadata or
// from filenames. No network, no locale database: the same input always gives
// the same output, which is what makes the one-shot backfill safe.
//
//   cleanAuthor('Carroll, Lewis, 1832-1898')          -> 'Lewis Carroll'
//   cleanAuthor('Tenniel, John (1820-1914); Carroll, Lewis, 1832-1898')
//                                                     -> 'John Tenniel; Lewis Carroll'
//   cleanTitle('MOBY DICK; OR, THE WHALE.')           -> 'Moby Dick; Or, the Whale'
//   shortTitle("Alice's adventures in Wonderland : and, Through the looking-glass ...")
//                                                     -> "Alice's adventures in Wonderland"

// Words kept lowercase inside a title when the original was ALL CAPS.
const TITLE_SMALL_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into', 'nor',
  'of', 'on', 'onto', 'or', 'over', 'per', 'the', 'to', 'up', 'via', 'with',
  'within', 'without',
  'di', 'del', 'della', 'dei', 'degli', 'delle', 'da', 'dal', 'dalla', 'e', 'ed',
  'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una', 'su', 'tra', 'fra',
  'con', 'nel', 'nella', 'nei', 'negli', 'nelle',
]);

// Particles kept lowercase inside a person name when the original was ALL CAPS.
const NAME_PARTICLES = new Set([
  'de', 'del', 'della', 'der', 'di', 'da', 'das', 'dos', 'du', 'la', 'le', 'van',
  'von', 'ten', 'ter', 'bin', 'ibn', 'al', 'el', 'y', 'e',
]);

const AUTHOR_ROLE_WORDS = /^(?:author|authors|autore|autori|editor|editors|curatore|traduttore|traduttrici|translator|illustrator|illustratore|illustratrice|n\/a|n\.a\.|s\.a\.|s\.d\.)$/i;
const NAME_SUFFIX = /^(?:jr|sr|ii|iii|iv|v|esq|ph\.?d|m\.?d)\.?$/i;

const MAX_SHORT_TITLE = 72;
// A subtitle is dropped from the grid label only when the whole title is long
// or the subtitle itself is: "Star Wars: A New Hope" must stay intact.
const SUBTITLE_CUT_MIN_FULL = 48;
const SUBTITLE_CUT_MIN_TAIL = 22;
const SUBTITLE_SPLIT = /\s*[:;]\s+|\s+[–—|]\s+|\s+\/\s+|\s+-{2,}\s+|\s+-\s+/;
// Subtitle markers for an alternative title: "Moby-Dick; or, The whale" is
// always cut, however short it is.
const ALTERNATIVE_TITLE = /^(?:or|ovvero|ossia|overo|aka|a\.k\.a\.)\b[\s,]/i;

// "Title / subtitle" is as common as "Title: subtitle" in exported metadata.
const SLASH_SUBTITLE = /\s+\/\s+/;

function squash(value) {
  return String(value).replace(/[\u00a0\u2007\u202f\u200b\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripMarkup(value) {
  return String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/_+/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** True when the string is written entirely in capitals ("MOBY DICK"). */
function isAllCaps(value) {
  const letters = value.replace(/[^\p{L}]/gu, '');
  if (letters.length < 6) return false;
  const upper = letters.replace(/[^\p{Lu}]/gu, '');
  return upper.length / letters.length >= 0.85;
}

function capitalizeWord(word) {
  return word.replace(/(^|[-–—])(\p{L})/gu, (match, separator, letter) => separator + letter.toUpperCase());
}

/** "MOBY DICK" -> "Moby Dick", "DE LA CRUZ" -> "De la Cruz". */
function toTitleCase(value, smallWords) {
  const lower = value.toLocaleLowerCase('it-IT');
  return lower.replace(/(?<![\p{L}'’\-])[\p{L}][\p{L}'’\-]*/gu, (word, offset) => {
    const before = lower.slice(0, offset);
    const previous = before.slice(-1);
    const startsPhrase = offset === 0 || /[-–—/(["“]/.test(previous);
    if (!startsPhrase && smallWords.has(word)) return word;
    return capitalizeWord(word);
  });
}

// ---------- titles ----------

/**
 * "The Story of My Life / With her letters (1887-1901) and a supplementary
 * account of her education..." -> "The Story of My Life".
 *
 * A long title whose tail after " / " is a real subtitle is cut at the
 * separator, with the same thresholds shortTitle() uses. Short titles and
 * short tails ("Dante / Inferno") are left alone, and the raw title is kept
 * in title_raw either way.
 */
function cutSlashSubtitle(value) {
  if (value.length <= SUBTITLE_CUT_MIN_FULL) return value;
  const match = SLASH_SUBTITLE.exec(value);
  if (!match) return value;
  const head = value.slice(0, match.index).trim();
  const tail = value.slice(match.index + match[0].length).trim();
  if (head.length < 6 || !tail) return value;
  if (tail.length < SUBTITLE_CUT_MIN_TAIL && !ALTERNATIVE_TITLE.test(tail)) return value;
  return head;
}

/**
 * Normalises a raw title: whitespace, stray markup, leading/trailing
 * punctuation and ALL-CAPS titles. Returns null for an empty result.
 */
export function cleanTitle(raw) {
  if (raw === null || raw === undefined) return null;
  let value = squash(stripMarkup(raw));
  if (!value) return null;

  value = value.replace(/^[\s.,;:/\-–—_=*#|·•]+/, '');
  value = value.replace(/[\s.,;:/\-–—_=*#|·•…]+$/u, '');
  // "Title , subtitle" -> "Title, subtitle"
  value = value.replace(/\s+([,;:])/g, '$1');
  value = squash(value);

  if (isAllCaps(value) && value.split(' ').length >= 2) {
    value = toTitleCase(value, TITLE_SMALL_WORDS);
    value = value.replace(/[\s.,;:/\-–—_=*#|·•…]+$/u, '');
  }

  value = cutSlashSubtitle(squash(value));
  value = squash(value);
  return value || null;
}

/**
 * Grid label for a title: the head of the title when the subtitle is
 * kilometric, otherwise the title itself, truncated at a word boundary.
 */
export function shortTitle(title) {
  const full = squash(title || '');
  if (!full) return full;

  let short = full;
  const match = SUBTITLE_SPLIT.exec(full);
  if (match) {
    const head = full.slice(0, match.index).replace(/[\s,;:.\-–—_]+$/, '').trim();
    const tail = full.slice(match.index + match[0].length).trim();
    if (head.length >= 6 && (full.length > SUBTITLE_CUT_MIN_FULL || tail.length > SUBTITLE_CUT_MIN_TAIL || ALTERNATIVE_TITLE.test(tail))) {
      short = head;
    }
  }

  if (short.length > MAX_SHORT_TITLE) {
    const cut = short.slice(0, MAX_SHORT_TITLE);
    const lastSpace = cut.lastIndexOf(' ');
    const body = (lastSpace > 24 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.\-–—_]+$/, '');
    short = `${body}…`;
  }
  return short || full;
}

// ---------- authors ----------

/** Splits a multi-author string; commas are kept because they mark inversion. */
function splitAuthors(value) {
  return value
    .split(/\s*(?:;|\||\s+&\s+|\s+and\s+|\s+\/\s+)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function cleanSingleAuthor(raw) {
  let value = squash(stripMarkup(raw));
  value = value.replace(/^(?:by|di|authors?|autore|autori|edited by|a cura di)\s*:?\s+/i, '');

  // Parenthesised or bracketed annotations: roles, dates, "illustrator".
  value = value.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ');
  // Life dates: "1832-1898", "1832-", "b. 1832", "d. 1898", "fl. 1850", "ca. 1832".
  value = value.replace(/\b(?:b|d|fl|ca|circa|n|r)\.?\s*\d{3,4}(?:\s*[-–—/]\s*\d{0,4})?\b/gi, ' ');
  value = value.replace(/\b\d{3,4}\s*[-–—/]\s*\d{0,4}\b/g, ' ');
  value = value.replace(/\b(?:1[0-9]{3}|20[0-9]{2})\b/g, ' ');
  value = squash(value);

  let parts = value
    .split(',')
    .map((part) => squash(part).replace(/^[\s.,;:/\-–—_]+/, '').replace(/[\s,;:/\-–—_]+$/, ''))
    .filter(Boolean)
    .filter((part) => !NAME_SUFFIX.test(part))
    .filter((part) => !AUTHOR_ROLE_WORDS.test(part))
    .filter((part) => !/^\d+$/.test(part));
  if (!parts.length) return null;

  // "Cognome, Nome" -> "Nome Cognome"; "Cognome, Nome, Secondo" -> "Nome Secondo Cognome".
  let name = parts.length >= 2 ? `${parts.slice(1).join(' ')} ${parts[0]}` : parts[0];
  name = squash(name).replace(/^[\s.,;:/\-–—_]+/, '').replace(/[\s,;:/\-–—_]+$/, '');
  if (!name) return null;
  if (isAllCaps(name)) name = toTitleCase(name, NAME_PARTICLES);
  return squash(name) || null;
}

/**
 * Normalises a raw author string: inversion, dates, parenthesised suffixes and
 * multiple authors. Returns null when nothing usable is left.
 */
export function cleanAuthor(raw) {
  if (raw === null || raw === undefined) return null;
  const value = squash(stripMarkup(raw));
  if (!value) return null;

  const seen = new Set();
  const authors = [];
  for (const part of splitAuthors(value)) {
    const name = cleanSingleAuthor(part);
    if (!name) continue;
    const key = name.toLocaleLowerCase('it-IT');
    if (seen.has(key)) continue;
    seen.add(key);
    authors.push(name);
  }
  return authors.length ? authors.join('; ') : null;
}

/** Raw title + cleaned title + grid label, in one call. */
export function describeTitle(raw) {
  const titleRaw = raw === null || raw === undefined ? null : squash(stripMarkup(raw)) || null;
  const title = cleanTitle(titleRaw);
  return { titleRaw, title, titleShort: shortTitle(title) };
}
