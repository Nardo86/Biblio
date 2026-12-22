// Biblioteca frontend: hash-routed vanilla JS app (library, detail, reader).
import { esc, icon } from './ui.js';

const state = {
  layout: localStorage.getItem('biblio.layout') || 'grid',
  q: '',
  format: '',
  author: '',
  sort: 'title',
  facets: null,
  libraryPaths: [],
  scanPoll: null,
  scanning: false,
  readerCleanup: null,
};

const viewEl = document.getElementById('view');
const searchEl = document.getElementById('search');
const formatEl = document.getElementById('filter-format');
const authorEl = document.getElementById('filter-author');
const sortEl = document.getElementById('sort');
const rescanEl = document.getElementById('rescan');
const toolbarEl = document.getElementById('library-toolbar');
const toggleFiltersEl = document.getElementById('toggle-filters');

const scanStatusEl = document.createElement('span');
scanStatusEl.className = 'scan-status';
scanStatusEl.id = 'scan-status';
toolbarEl.appendChild(scanStatusEl);

// ---------- helpers ----------

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch { /* keep default */ }
    throw new Error(message);
  }
  return res.json();
}

let toastTimer = null;
function toast(message, ms = 3200) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = Number(bytes);
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return '—';
  }
}

function bookSubtitle(book) {
  const parts = [];
  if (book.author) parts.push(book.author);
  if (book.year) parts.push(book.year);
  return parts.join(' · ');
}

function readingLabel(book) {
  const pos = book.position;
  if (!pos) return null;
  if (book.kind !== 'epub' && pos.page) return `pagina ${pos.page}${book.pageCount ? ` di ${book.pageCount}` : ''}`;
  if (book.kind === 'epub' && typeof pos.chapter === 'number') return `capitolo ${pos.chapter + 1}`;
  return null;
}

// ---------- routing ----------

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const match = hash.match(/^\/(book|read|folder)\/(\d+)/);
  if (match) return { name: match[1], id: Number(match[2]) };
  if (/^\/books\b/.test(hash)) return { name: 'books' };
  return { name: 'home' };
}

// The app owns scrolling: the browser must not restore an old scroll offset
// when navigating back, or the book card opens at its bottom.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

async function route() {
  if (state.readerCleanup) {
    try { state.readerCleanup(); } catch { /* ignore */ }
    state.readerCleanup = null;
  }
  document.body.classList.remove('reading');
  const current = parseRoute();
  try {
    if (current.name === 'book') await renderDetail(current.id);
    else if (current.name === 'read') await renderReader(current.id);
    else if (current.name === 'folder') await renderFolder(current.id);
    else if (current.name === 'books') await renderFlat();
    else await renderHome();
  } catch (err) {
    viewEl.innerHTML = `<div class="empty"><h3>Errore</h3><p>${esc(err.message)}</p></div>`;
  }
  // Every page but the reader opens from the top: the book card must show its
  // "read" button, not the end of the page. The reading position is restored
  // inside the reader, never through the page scroll.
  if (current.name !== 'read') window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);

// ---------- library ----------

// Entries of the format filter: the two comic archives count as one.
const FORMAT_FILTERS = [
  { value: 'pdf', label: 'PDF', formats: ['pdf'] },
  { value: 'epub', label: 'EPUB', formats: ['epub'] },
  { value: 'comic', label: 'Fumetti (CBR, CBZ)', formats: ['cbr', 'cbz'] },
  { value: 'djvu', label: 'DjVu', formats: ['djvu'] },
];

function formatLabel(format) {
  return format === 'djvu' ? 'DjVu' : String(format).toUpperCase();
}

function updateFacetSelects() {
  const facets = state.facets || { authors: [], formats: [] };
  const counts = new Map(facets.formats.map((f) => [f.format, f.count]));
  formatEl.innerHTML = `<option value="">Tutti i formati (${facets.total || 0})</option>` +
    FORMAT_FILTERS.map(({ value, label, formats }) => {
      const count = formats.reduce((sum, format) => sum + (counts.get(format) || 0), 0);
      // Formats the library does not hold are left out, unless selected.
      return count || state.format === value ? `<option value="${value}">${label} (${count})</option>` : '';
    }).join('');
  toggleFiltersEl.classList.toggle('has-filters', Boolean(state.format || state.author));

  const previous = state.author;
  authorEl.innerHTML = '<option value="">Tutti gli autori</option>' +
    facets.authors.map((a) => `<option value="${esc(a.author)}">${esc(a.author)} (${a.count})</option>`).join('');
  authorEl.value = previous;
  if (authorEl.value !== previous) { state.author = ''; authorEl.value = ''; }
  formatEl.value = state.format;
  sortEl.value = state.sort;
}

function bookLabel(book) {
  // The grid shows the short title; the detail page shows the full one.
  return book.titleShort || book.title || 'Senza titolo';
}

/** Bookmark with the reading progress, on the covers of started books. */
function bookmark(book) {
  if (book.progress === null || book.progress === undefined || !book.position) return '';
  const percent = Math.round(book.progress * 100);
  const label = percent >= 100 ? 'Finito' : `Letto al ${percent}%`;
  return `<span class="bookmark" title="${label}" aria-label="${label}">${percent >= 100 ? '✓' : `${percent}%`}</span>`;
}

function bookCard(book) {
  const subtitle = bookSubtitle(book);
  return `<a class="card" href="#/book/${book.id}">
    <div class="cover-wrap">
      <img src="${book.coverUrl}" alt="Copertina di ${esc(bookLabel(book))}" loading="lazy">
      ${bookmark(book)}
      <span class="badge">${esc(formatLabel(book.format))}</span>
    </div>
    <div class="title">${esc(bookLabel(book))}</div>
    ${subtitle ? `<div class="author">${esc(subtitle)}</div>` : ''}
    ${book.missing ? '<div class="missing">File non trovato su disco</div>' : ''}
  </a>`;
}

function bookRow(book) {
  return `<a class="row" href="#/book/${book.id}">
    <img src="${book.coverUrl}" alt="" loading="lazy">
    <div class="t">${esc(bookLabel(book))}${book.missing ? ' <span class="missing">(mancante)</span>' : ''}</div>
    <div class="a">${esc(book.author || '—')}</div>
    <div class="y">${esc(book.year || '')}</div>
    <div class="f">${esc(formatLabel(book.format))}</div>
  </a>`;
}

function hasFilters() {
  return Boolean(state.q || state.format || state.author);
}

function filterSummary() {
  return [
    state.q ? `ricerca “${esc(state.q)}”` : null,
    state.format ? `formato ${FORMAT_FILTERS.find((f) => f.value === state.format).label}` : null,
    state.author ? `autore ${esc(state.author)}` : null,
  ].filter(Boolean).join(' · ');
}

function bookCollection(books) {
  return state.layout === 'grid'
    ? `<div class="grid">${books.map(bookCard).join('')}</div>`
    : `<div class="list">${books.map(bookRow).join('')}</div>`;
}

function emptyLibraryHtml() {
  return `<div class="empty">
      <h3>La libreria è vuota</h3>
      <p>Controlla la variabile <code>LIBRARY_PATHS</code> e premi <strong>Scansiona</strong>.</p>
    </div>`;
}

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function folderCard(folder) {
  // A folder whose files disappeared from disk stays visible and says so.
  const gone = folder.bookCount === 0 && folder.missingCount > 0;
  const details = gone
    ? `${plural(folder.missingCount, 'file non trovato', 'file non trovati')}`
    : `${plural(folder.bookCount, 'opera', 'opere')}${folder.missingCount ? ` · ${folder.missingCount} mancanti` : ''}`;
  // Name and count live in the caption below the cover: nothing is drawn on top
  // of the composite image, so the tiles stay readable at any card width.
  return `<a class="folder-card${gone ? ' gone' : ''}" href="#/folder/${folder.id}">
    <div class="cover-wrap">
      <img src="${folder.coverUrl}" alt="Copertina della cartella ${esc(folder.name)}" loading="lazy">
    </div>
    <div class="caption">
      <div class="title">${esc(folder.name)}</div>
      <div class="author">${esc(details)}</div>
    </div>
  </a>`;
}

function folderGrid(folders) {
  return `<div class="folder-grid">${folders.map(folderCard).join('')}</div>`;
}

/**
 * Breadcrumb of a folder: "Libreria / Salgari / Avventura". The first crumb
 * is the library root; with a single library path it reads "Libreria".
 */
function breadcrumbHtml(crumbs) {
  const items = [];
  const single = state.libraryPaths.length <= 1;
  crumbs.forEach((crumb, index) => {
    const last = index === crumbs.length - 1;
    const isRoot = index === 0;
    const label = isRoot && single ? 'Libreria' : crumb.name;
    const href = isRoot && single ? '#/' : `#/folder/${crumb.id}`;
    items.push(last ? `<span class="current">${esc(label)}</span>` : `<a href="${href}">${esc(label)}</a>`);
  });
  return `<nav class="breadcrumb" aria-label="Percorso">
    <span class="crumbs">${items.join('<span aria-hidden="true">/</span>')}</span>
    <a class="btn small" href="#/books">Tutte le opere</a>
  </nav>`;
}

function progressBar(book) {
  return `<div class="progress"><i style="width:${Math.round((book.progress || 0) * 100)}%"></i></div>`;
}

/** The last unfinished book in evidence, the other recent ones in a strip. */
function continueSection(books) {
  if (!books.length) return '';
  const main = books.find((b) => (b.progress || 0) < 1);
  const hero = main ? `<a class="hero" href="#/read/${main.id}">
      <span class="hero-bg" style="background-image:url('${main.coverUrl}')"></span>
      <img class="hero-cover" src="${main.coverUrl}" alt="">
      <div class="hero-text">
        <h2>Continua a leggere</h2>
        <div class="t">${esc(bookLabel(main))}</div>
        ${progressBar(main)}
        <div class="p">${esc(readingLabel(main) || 'in lettura')}</div>
        <span class="cta">${icon('open')}Riprendi</span>
      </div>
    </a>` : '<div class="section-title"><h2>Letti di recente</h2></div>';
  const others = books.filter((b) => b !== main);
  const strip = others.length ? `<div class="continue-list">
      ${others.map((b) => `<a class="continue-card" href="#/read/${b.id}">
        <img src="${b.coverUrl}" alt="">
        <div><div class="t">${esc(bookLabel(b))}</div>
          <div class="p">${esc(b.progress >= 1 ? 'finito' : readingLabel(b) || 'in lettura')}</div>
          ${progressBar(b)}</div>
      </a>`).join('')}
    </div>` : '';
  return `<section class="continue">${hero}${strip}</section>`;
}

/** Home: one shelf per library root, its folders and the books in the root. */
async function renderHome() {
  if (hasFilters()) return renderFlat();

  const [home, cont, facets] = await Promise.all([
    api('/api/folders/home'),
    api('/api/continue'),
    api('/api/facets'),
  ]);
  state.facets = facets;
  updateFacetSelects();

  const total = home.roots.reduce((sum, root) => sum + root.bookCount, 0);
  const multiple = home.roots.length > 1;
  const sections = home.roots.map((root) => {
    const heading = multiple
      ? `<div class="section-title"><h2>${esc(root.name)}</h2><span class="meta">${esc(root.libraryRoot)}</span></div>`
      : '';
    const folders = root.folders.length
      ? folderGrid(root.folders)
      : '';
    const books = root.books.length
      ? `<div class="subhead">Libri nella radice (${root.directCount})</div>${bookCollection(root.books)}`
      : '';
    return `<section class="root-section">${heading}${folders}${books}</section>`;
  }).join('');

  viewEl.innerHTML = `${continueSection(cont.books)}
    <div class="section-title">
      <h2>Cartelle</h2>
      <span class="meta">${plural(total, 'opera', 'opere')} in tutta la libreria</span>
      <a class="btn small" href="#/books">Tutte le opere</a>
    </div>
    ${home.roots.length ? sections : emptyLibraryHtml()}`;
}

/** One folder: breadcrumb, its subfolders and the books it holds directly. */
async function renderFolder(id) {
  if (hasFilters()) return renderFlat({ folderId: id });

  const [data, facets] = await Promise.all([api(`/api/folders/${id}`), api('/api/facets')]);
  state.facets = facets;
  updateFacetSelects();

  const folder = data.folder;
  const missing = folder.missingCount
    ? `<span class="missing"> · ${plural(folder.missingCount, 'file non trovato', 'file non trovati')}</span>`
    : '';
  const folders = data.folders.length
    ? `<div class="subhead">Sottocartelle (${data.folderCount})</div>${folderGrid(data.folders)}`
    : '';
  const books = data.books.length
    ? `<div class="subhead">Libri in questa cartella (${data.books.length})</div>${bookCollection(data.books)}`
    : '';
  const empty = !data.folders.length && !data.books.length
    ? '<div class="empty"><h3>Cartella vuota</h3><p>Nessun libro e nessuna sottocartella.</p></div>'
    : '';

  viewEl.innerHTML = `${breadcrumbHtml(data.breadcrumb)}
    <div class="section-title">
      <h2>${esc(folder.name)}</h2>
      <span class="meta">${plural(folder.bookCount, 'opera', 'opere')}${missing}</span>
    </div>
    ${folders}${books}${empty}`;
}

/**
 * Flat view of the works. Search and filters always run over the whole
 * library, from wherever they are used, and the header says so.
 */
async function renderFlat({ folderId = null } = {}) {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.format) params.set('format', state.format);
  if (state.author) params.set('author', state.author);
  params.set('sort', state.sort);

  const [list, facets] = await Promise.all([api(`/api/books?${params.toString()}`), api('/api/facets')]);
  state.facets = facets;
  updateFacetSelects();

  const filtered = hasFilters();
  const summary = filterSummary();
  const count = list.count;
  const heading = filtered
    ? `<h2>Risultati</h2><span class="meta">${plural(count, 'risultato', 'risultati')} in tutta la libreria</span>`
    : `<h2>Tutte le opere</h2><span class="meta">${plural(count, 'opera', 'opere')}</span>`;
  const scope = filtered
    ? `<p class="scope-note">Ricerca e filtri cercano in tutta la libreria, non solo nella cartella in cui ti trovi.</p>`
    : '';
  const clear = filtered
    ? '<button type="button" class="btn small" id="clear-filters">Azzera ricerca e filtri</button>'
    : '';
  const back = folderId
    ? `<a class="btn small" href="#/folder/${folderId}">← Torna alla cartella</a>`
    : '<a class="btn small" href="#/">← Cartelle</a>';
  const books = count
    ? bookCollection(list.books)
    : `<div class="empty">
        <h3>Nessun libro trovato</h3>
        <p>${summary ? `Nessun risultato per ${summary}.` : 'La libreria è vuota.'}</p>
      </div>`;

  viewEl.innerHTML = `<nav class="breadcrumb" aria-label="Percorso">
      <span class="crumbs">${filtered ? 'Tutta la libreria' : 'Tutte le opere'}</span>
      ${back}
    </nav>
    <div class="section-title">${heading}${clear}</div>
    ${scope}${books}`;

  const clearButton = document.getElementById('clear-filters');
  if (clearButton) {
    clearButton.addEventListener('click', () => {
      clearFilters();
      renderRoute();
    });
  }
}

function clearFilters() {
  state.q = '';
  state.format = '';
  state.author = '';
  searchEl.value = '';
}

function renderRoute() {
  const current = parseRoute();
  if (current.name === 'book' || current.name === 'read') return;
  route();
}

// ---------- detail ----------

async function renderDetail(id) {
  const book = await api(`/api/books/${id}`);
  const positionLabel = readingLabel(book);
  const readHref = `#/read/${book.id}`;
  // The original, uncleaned values stay visible when the cleanup changed them.
  const rawTitle = book.titleRaw && book.titleRaw !== book.title ? book.titleRaw : null;
  const rawAuthor = book.authorRaw && book.authorRaw !== book.author ? book.authorRaw : null;

  const edited = Object.values(book.edited).some(Boolean);
  const flag = (field) => (book.edited[field] ? '<span class="edited-flag">manuale</span>' : '');

  viewEl.innerHTML = `
    <div class="detail-bg" style="background-image:url('${book.coverUrl}')"></div>
    <div class="section-title"><a class="btn small" style="margin:0" href="#/">${icon('back')}Cartelle</a></div>
    <div class="detail">
      <div class="cover-col">
        <div class="cover-wrap">${bookmark(book)}<img src="${book.coverUrl}" alt="Copertina di ${esc(book.title)}"></div>
      </div>
      <div>
        <h1>${esc(book.title || 'Senza titolo')}</h1>
        <div class="byline">${esc(bookSubtitle(book) || 'Autore sconosciuto')}</div>
        <div class="actions">
          <a class="btn primary" href="${readHref}">${icon('open')}${positionLabel ? `Riprendi da ${esc(positionLabel)}` : 'Leggi'}</a>
          <a class="btn" href="/api/books/${book.id}/file" target="_blank" rel="noopener">${icon('download')}File originale</a>
        </div>
        ${book.missing ? '<p class="missing">Il file non è più presente nella cartella della libreria.</p>' : ''}
        ${book.scanError ? `<p class="missing">Errore di lettura: ${esc(book.scanError)}</p>` : ''}
        ${book.description ? `<div class="description">${esc(book.description)}</div>` : ''}
        <dl>
          <dt>Formato</dt><dd>${esc(formatLabel(book.format))}</dd>
          <dt>Anno</dt><dd>${esc(book.year || '—')}</dd>
          <dt>Lingua</dt><dd>${esc(book.language || '—')}</dd>
          <dt>Editore</dt><dd>${esc(book.publisher || '—')}</dd>
          <dt>Pagine</dt><dd>${book.pageCount ? esc(book.pageCount) : '—'}</dd>
          <dt>Percorso</dt><dd>${esc(book.relPath || '')}</dd>
          <dt>Dimensione</dt><dd>${formatBytes(book.size)}</dd>
          <dt>Aggiunto</dt><dd>${formatDate(book.addedAt)}</dd>
          ${rawTitle ? `<dt>Titolo originale</dt><dd>${esc(rawTitle)}</dd>` : ''}
          ${rawAuthor ? `<dt>Autore originale</dt><dd>${esc(rawAuthor)}</dd>` : ''}
        </dl>

        <details class="editor">
          <summary>Modifica i dati ${edited ? '<span class="edited-flag">modificato a mano</span>' : ''}</summary>
          <form id="edit-form">
            <div class="fields">
              <label>Titolo ${flag('title')}
                <input name="title" value="${esc(book.title || '')}"></label>
              <label>Autore ${flag('author')}
                <input name="author" value="${esc(book.author || '')}"></label>
              <label>Anno ${flag('year')}
                <input name="year" value="${esc(book.year || '')}"></label>
              <label class="wide">Descrizione ${flag('description')}
                <textarea name="description">${esc(book.description || '')}</textarea></label>
            </div>
            <div class="row-actions">
              <button class="btn primary" type="submit">Salva</button>
              <button class="btn" type="button" id="reset-fields">Ripristina valori</button>
            </div>
            <p class="hint">I campi modificati a mano non vengono sovrascritti dalle scansioni successive.</p>
          </form>
        </details>
      </div>
    </div>`;

  document.getElementById('reset-fields').addEventListener('click', () => renderDetail(id));
  document.getElementById('edit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const payload = {};
    for (const field of ['title', 'author', 'year', 'description']) {
      payload[field] = String(form.get(field) || '');
    }
    try {
      await api(`/api/books/${id}`, { method: 'PATCH', body: payload });
      toast('Dati aggiornati');
      await renderDetail(id);
    } catch (err) {
      toast(`Errore: ${err.message}`);
    }
  });
}

// ---------- reader ----------

async function renderReader(id) {
  // Something on screen straight away: opening a big scan takes a few seconds.
  document.body.classList.add('reading');
  viewEl.innerHTML = '<div class="reader-loading"><span class="spinner"></span><span>Apro il libro…</span></div>';

  const savePosition = async (position, progress) => {
    try {
      await api(`/api/books/${id}/position`, { method: 'PUT', body: { position, progress } });
    } catch (err) {
      console.warn('cannot save position', err);
    }
  };

  try {
    const book = await api(`/api/books/${id}`);
    if (book.missing) throw new Error('Il file non è più disponibile su disco.');
    const module = await import(book.kind === 'epub' ? './reader-epub.js' : './reader-pages.js');
    const cleanup = await module.mount(viewEl, { book, savePosition, toast });
    // Left while the book was still opening: close it, or it stays alive.
    const now = parseRoute();
    if (now.name === 'read' && now.id === id) state.readerCleanup = cleanup;
    else cleanup();
  } catch (err) {
    document.body.classList.remove('reading');
    viewEl.innerHTML = `<div class="empty"><h3>Impossibile aprire il libro</h3><p>${esc(err.message)}</p>
      <p><a class="btn" href="#/book/${id}">Torna alla scheda</a></p></div>`;
  }
}

// ---------- scanning ----------

async function pollScan() {
  try {
    const status = await api('/api/scan/status');
    if (status.running) {
      state.scanning = true;
      rescanEl.disabled = true;
      scanStatusEl.innerHTML = `<span class="spinner"></span>Scansione ${status.processed}/${status.total}`;
      state.scanPoll = setTimeout(pollScan, 800);
      return;
    }
    rescanEl.disabled = false;
    scanStatusEl.textContent = '';
    if (!state.scanning) return; // nothing was running: the page is up to date
    state.scanning = false;
    const result = status.lastResult;
    if (result) {
      const details = [
        [result.added, 'nuovi'], [result.updated, 'aggiornati'], [result.missing, 'mancanti'], [result.errors, 'errori'],
      ].filter(([count]) => count).map(([count, label]) => `${count} ${label}`);
      toast(`Scansione finita: ${details.join(', ') || 'nessuna novità'}`);
    }
    const current = parseRoute();
    if (current.name !== 'book' && current.name !== 'read') await route();
  } catch (err) {
    state.scanPoll = setTimeout(pollScan, 2000);
  }
}

async function startScan() {
  try {
    await api('/api/scan', { method: 'POST' });
    toast('Scansione avviata');
    state.scanning = true; // a quick scan may be over before the first poll
    clearTimeout(state.scanPoll);
    pollScan();
  } catch (err) {
    toast(`Errore: ${err.message}`);
  }
}

// ---------- wiring ----------

let searchTimer = null;
searchEl.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = searchEl.value.trim();
    renderRoute();
  }, 180);
});

formatEl.addEventListener('change', () => {
  state.format = formatEl.value;
  renderRoute();
});
authorEl.addEventListener('change', () => {
  state.author = authorEl.value;
  renderRoute();
});
sortEl.addEventListener('change', () => {
  state.sort = sortEl.value;
  renderRoute();
});
rescanEl.addEventListener('click', startScan);
toggleFiltersEl.addEventListener('click', () => {
  const open = toolbarEl.classList.toggle('open');
  toggleFiltersEl.setAttribute('aria-expanded', String(open));
});

for (const button of document.querySelectorAll('.view-toggle button')) {
  button.addEventListener('click', () => {
    state.layout = button.dataset.view;
    localStorage.setItem('biblio.layout', state.layout);
    for (const other of document.querySelectorAll('.view-toggle button')) {
      other.classList.toggle('active', other === button);
    }
    renderRoute();
  });
}

for (const button of document.querySelectorAll('.view-toggle button')) {
  button.classList.toggle('active', button.dataset.view === state.layout);
}

// Kick off: route + initial scan status.
api('/api/config')
  .then((config) => { state.libraryPaths = config.libraryPaths || []; })
  .catch(() => { /* the breadcrumb falls back to the folder names */ })
  .finally(() => {
    route();
    pollScan();
  });
