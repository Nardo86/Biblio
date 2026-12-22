// Small helpers shared by the library and the readers.

export const esc = (value) =>
  String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

const PATHS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  minus: '<path d="M5 12h14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  full: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  open: '<path d="M12 6.5C10 5 7 4.5 3.5 4.5v13c3.5 0 6.5.5 8.5 2 2-1.5 5-2 8.5-2v-13C17 4.5 14 5 12 6.5zM12 6.5v13"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  restart: '<path d="M4 5v5h5M4.6 10a8 8 0 1 1-.4 4.5"/>',
};

export function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;
}

/** Full screen button; empty where the browser has no such mode (iPhone). */
export function fullscreenButton() {
  if (!document.fullscreenEnabled) return '';
  return `<button type="button" class="tool" data-act="fullscreen" aria-pressed="false"
    title="Schermo intero" aria-label="Schermo intero">${icon('full')}</button>`;
}

/**
 * Shows and hides the reader's bars, and drives the full screen mode, which
 * hides them too: a tap on the page (or F) brings them back. On a phone held sideways they would take
 * a third of the screen, so there they start hidden; turning the phone goes
 * back to the default for the new orientation.
 */
export function readerChrome(readerEl, { toast }) {
  const compact = matchMedia('(max-height: 480px) and (pointer: coarse)');
  const set = (visible) => readerEl.classList.toggle('chrome-hidden', !visible);
  const hint = () => toast('Tocca la pagina per mostrare i comandi');
  const reset = () => {
    // The on-screen keyboard also shrinks the page: leave the field alone.
    if (readerEl.contains(document.activeElement) && document.activeElement.matches('input, select')) return;
    set(!compact.matches && !document.fullscreenElement);
    if (compact.matches && !localStorage.getItem('biblio.tapHint')) {
      localStorage.setItem('biblio.tapHint', '1');
      hint();
    }
  };

  const button = readerEl.querySelector('[data-act="fullscreen"]');
  const onFullscreen = () => {
    const active = Boolean(document.fullscreenElement);
    button.setAttribute('aria-pressed', String(active));
    if (active) {
      set(false);
      if (matchMedia('(pointer: coarse)').matches) hint();
      else toast('Premi F o Esc per uscire dallo schermo intero');
    } else {
      set(!compact.matches);
    }
  };
  const toggleFullscreen = () => {
    if (!button) return;
    const change = document.fullscreenElement
      ? document.exitFullscreen()
      : document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    change.catch(() => toast('Schermo intero non disponibile'));
  };
  const onKey = (event) => {
    if (event.key.toLowerCase() !== 'f' || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!event.target.matches('input, select, textarea')) toggleFullscreen();
  };
  if (button) {
    button.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', onFullscreen);
    window.addEventListener('keydown', onKey);
    if (document.fullscreenElement) onFullscreen();
  }

  compact.addEventListener('change', reset);
  reset();
  return {
    toggle: () => set(readerEl.classList.contains('chrome-hidden')),
    destroy: () => {
      compact.removeEventListener('change', reset);
      document.removeEventListener('fullscreenchange', onFullscreen);
      window.removeEventListener('keydown', onKey);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    },
  };
}

/** Panel shown past the last page: start again, or go back to the book card. */
export function endPanel(readerEl, { label, bookId, onRestart }) {
  const panel = document.createElement('div');
  panel.className = 'reader-end';
  panel.setAttribute('role', 'status');
  panel.hidden = true;
  panel.innerHTML = `<strong>Fine!</strong>
    <button type="button" class="again">${icon('restart')}${esc(label)}</button>
    <a href="#/book/${bookId}">Torna alla scheda</a>`;
  readerEl.append(panel);
  const hide = () => { panel.hidden = true; };
  const restart = () => {
    hide();
    onRestart();
  };
  panel.querySelector('.again').addEventListener('click', restart);
  return { show: () => { panel.hidden = false; }, hide, restart, visible: () => !panel.hidden };
}
