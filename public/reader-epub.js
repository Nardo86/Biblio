// EPUB reader: chapters are served by the app and rendered in a sandboxed
// same-origin iframe, with font-size / zoom controls and a saved position
// (chapter index + scroll offset).
import { endPanel, esc, fullscreenButton, icon, readerChrome } from './ui.js';

export async function mount(container, { book, savePosition, toast }) {
  const response = await fetch(`/api/books/${book.id}/epub`);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'EPUB non leggibile');
  const chapters = data.chapters || [];
  if (!chapters.length) throw new Error('Nessun capitolo leggibile in questo EPUB');

  const position = book.position || {};
  let chapterIndex = Math.min(Math.max(Number(position.chapter) || 0, 0), chapters.length - 1);
  let pendingScroll = Number(position.scroll) || 0;
  let fontSize = Number(localStorage.getItem('biblio.epubFontSize')) || 19;
  let zoom = 1;
  let saveTimer = null;
  let destroyed = false;

  container.innerHTML = `
    <div class="reader">
      <div class="reader-bar">
        <a class="tool" href="#/book/${book.id}" title="Torna alla scheda" aria-label="Torna alla scheda">${icon('back')}</a>
        <span class="title">${esc(book.titleShort || book.title || 'EPUB')}</span>
        <button type="button" class="tool" data-act="font-minus" title="Testo più piccolo" aria-label="Testo più piccolo">A−</button>
        <button type="button" class="tool" data-act="font-plus" title="Testo più grande" aria-label="Testo più grande">A+</button>
        <div class="tools zoom-tools">
          <button type="button" class="tool" data-act="zoom-out" title="Riduci" aria-label="Riduci">${icon('minus')}</button>
          <span class="zoom-label">100%</span>
          <button type="button" class="tool" data-act="zoom-in" title="Ingrandisci" aria-label="Ingrandisci">${icon('plus')}</button>
        </div>
        ${fullscreenButton()}
      </div>
      <div class="epub-frame-wrap">
        <iframe class="epub-frame" title="Contenuto del libro" sandbox="allow-same-origin"></iframe>
      </div>
      <div class="reader-bar reader-foot">
        <button type="button" class="tool" data-act="prev-ch" title="Capitolo precedente" aria-label="Capitolo precedente">${icon('back')}</button>
        <select class="chapter-select" aria-label="Capitolo">
          ${chapters.map((c) => `<option value="${c.index}">${esc(c.title || `Capitolo ${c.index + 1}`)}</option>`).join('')}
        </select>
        <button type="button" class="tool" data-act="next-ch" title="Capitolo successivo" aria-label="Capitolo successivo">${icon('next')}</button>
      </div>
    </div>`;

  const readerEl = container.querySelector('.reader');
  const selectEl = container.querySelector('.chapter-select');
  const zoomLabel = container.querySelector('.zoom-label');
  const iframe = container.querySelector('.epub-frame');
  selectEl.value = String(chapterIndex);
  const chrome = readerChrome(readerEl, { toast });
  // Last scroll position as a fraction of the chapter: turning the phone
  // reflows the text, so the pixel offset would land somewhere else.
  let readFraction = 0;

  function frameDocument() {
    try {
      return iframe.contentDocument;
    } catch {
      return null;
    }
  }

  function applyTypography() {
    const doc = frameDocument();
    if (!doc || !doc.documentElement) return;
    doc.documentElement.style.setProperty('--biblio-font-size', `${fontSize}px`);
    iframe.style.zoom = String(zoom);
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  }

  function currentScroll() {
    try {
      return Math.round(iframe.contentWindow.scrollY || 0);
    } catch {
      return 0;
    }
  }

  function scrollFraction() {
    try {
      const win = iframe.contentWindow;
      const doc = frameDocument();
      const total = (doc.documentElement.scrollHeight || 0) - win.innerHeight;
      return total > 0 ? Math.min(Math.max(win.scrollY / total, 0), 1) : 0;
    } catch {
      return 0;
    }
  }

  function saveNow() {
    const progress = Math.min(Math.max((chapterIndex + scrollFraction()) / chapters.length, 0), 1);
    savePosition(
      { chapter: chapterIndex, scroll: currentScroll(), chapterTitle: chapters[chapterIndex]?.title || null },
      progress,
    );
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 700);
  }

  let area = '';
  function onScroll() {
    // A reflow also fires scroll events: they must not overwrite the fraction.
    if (area === areaNow()) readFraction = scrollFraction();
    scheduleSave();
  }

  function areaNow() {
    return `${iframe.clientWidth}x${iframe.clientHeight}`;
  }

  const resizeObserver = new ResizeObserver(() => {
    const doc = frameDocument();
    if (area && area !== areaNow() && doc?.documentElement) {
      const win = iframe.contentWindow;
      win.scrollTo(0, readFraction * (doc.documentElement.scrollHeight - win.innerHeight));
    }
    area = areaNow();
  });
  resizeObserver.observe(iframe);

  function attachFrameHandlers() {
    const doc = frameDocument();
    if (!doc) return;
    applyTypography();
    try {
      iframe.contentWindow.addEventListener('scroll', onScroll, { passive: true });
    } catch { /* ignore */ }
    // Links inside the book would leave the sandboxed chapter; keep the reader in control.
    doc.addEventListener('click', (event) => {
      const link = event.target.closest && event.target.closest('a');
      if (!link) {
        // A tap on the text shows or hides the bars; a mouse click does not.
        if (event.pointerType && event.pointerType !== 'mouse') chrome.toggle();
        return;
      }
      const href = link.getAttribute('href') || '';
      if (href.startsWith('#')) return; // in-page anchor: let it scroll
      event.preventDefault();
      if (/^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
    });
    if (pendingScroll > 0) {
      try {
        iframe.contentWindow.scrollTo(0, pendingScroll);
      } catch { /* ignore */ }
      pendingScroll = 0;
    }
    readFraction = scrollFraction();
  }

  const end = endPanel(readerEl, {
    label: 'Ricomincia dall\'inizio',
    bookId: book.id,
    onRestart: () => loadChapter(0),
  });

  /** Next chapter; past the last one, a panel offers to start again. */
  function nextChapter({ wrap = true } = {}) {
    if (chapterIndex < chapters.length - 1) loadChapter(chapterIndex + 1);
    else if (!end.visible()) end.show();
    else if (wrap) end.restart();
  }

  function loadChapter(index, { scroll = 0 } = {}) {
    end.hide();
    chapterIndex = Math.min(Math.max(index, 0), chapters.length - 1);
    selectEl.value = String(chapterIndex);
    pendingScroll = scroll;
    iframe.src = `/api/books/${book.id}/epub/chapter/${chapterIndex}`;
  }

  iframe.addEventListener('load', () => {
    // Let images/fonts settle before restoring the offset.
    setTimeout(() => {
      if (!destroyed) attachFrameHandlers();
    }, 60);
  });

  readerEl.addEventListener('click', (event) => {
    const action = event.target.closest('button')?.dataset.act;
    if (!action) return;
    if (action === 'prev-ch') loadChapter(chapterIndex - 1);
    if (action === 'next-ch') nextChapter();
    if (action === 'font-plus' || action === 'font-minus') {
      fontSize = Math.min(Math.max(fontSize + (action === 'font-plus' ? 1 : -1), 12), 32);
      localStorage.setItem('biblio.epubFontSize', String(fontSize));
      applyTypography();
    }
    if (action === 'zoom-in' || action === 'zoom-out') {
      zoom = Math.min(Math.max(zoom + (action === 'zoom-in' ? 0.1 : -0.1), 0.6), 2.4);
      applyTypography();
    }
  });

  selectEl.addEventListener('change', () => loadChapter(Number(selectEl.value) || 0));

  const onKey = (event) => {
    if (event.target.matches('input, textarea, select')) return;
    if (event.key === 'ArrowRight' || event.key === 'PageDown') nextChapter({ wrap: !event.repeat });
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') loadChapter(chapterIndex - 1);
  };
  window.addEventListener('keydown', onKey);
  const onUnload = () => saveNow();
  window.addEventListener('beforeunload', onUnload);

  loadChapter(chapterIndex, { scroll: pendingScroll });

  return () => {
    destroyed = true;
    clearTimeout(saveTimer);
    chrome.destroy();
    resizeObserver.disconnect();
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onUnload);
    saveNow();
  };
}
