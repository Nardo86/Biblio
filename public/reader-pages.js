// Page reader for PDFs, comics and DjVu: one page at a time (plus a light
// prefetch of the neighbour), driven by Pointer Events — pinch zoom, pan,
// swipe, a tap that shows or hides the bars and a double tap that re-applies
// the last zoom level around the tapped point. A new page always opens whole
// and from its top; the reader can lock the zoom level so it carries over
// between pages. The zoom level is remembered per book.
//
// Where the pages come from is up to a "source" (source-pdf.js,
// source-images.js): { numPages, getPage(n), destroy() }, each page being
// { width, height, maxScale, render(ctx, scale), release() }.
import { endPanel, esc, fullscreenButton, icon, readerChrome } from './ui.js';

const MIN_ZOOM = 1; // 1 = page fitted to the viewport
const MAX_ZOOM = 10; // 1000%: a portrait page fitted to the height needs it
const DEFAULT_TAP_ZOOM = 2;
// A single rendered page never needs more than this: it keeps a 400-page scan
// from ballooning the tab while the user zooms in and out. The budget grows
// with the zoom level (up to the hard ceiling) so text stays sharp well past
// the fitted size instead of being a CSS-scaled thumbnail.
const BASE_CANVAS_PIXELS = 6_000_000;
const MAX_CANVAS_PIXELS = 16_000_000;
// Fast page turns never flash the loading indicator.
const LOADING_DELAY_MS = 150;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const SWIPE_MIN_PX = 55;
const EDGE_OVERSHOOT_PX = 70;
// The page just left is kept for turning back only when it is this small.
const MAX_KEPT_PIXELS = 3_000_000;
const SLIDE_MS = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export async function mount(container, { book, savePosition, toast }) {
  const position = book.position || {};
  const startPage = Math.max(1, Number(position.page) || 1);
  // The zoom to re-apply on a double tap: the last level the reader used.
  const rememberedZoom = clamp(
    Number(position.lastZoom) > MIN_ZOOM + 0.01
      ? Number(position.lastZoom)
      : Number(position.zoom) || DEFAULT_TAP_ZOOM,
    MIN_ZOOM,
    MAX_ZOOM,
  );

  container.innerHTML = `
    <div class="reader pinch-zoom">
      <div class="reader-bar">
        <a class="tool" href="#/book/${book.id}" title="Torna alla scheda" aria-label="Torna alla scheda">${icon('back')}</a>
        <span class="title">${esc(book.titleShort || book.title || 'Libro')}</span>
        <div class="tools zoom-tools">
          <button type="button" class="tool" data-act="zoom-out" title="Riduci" aria-label="Riduci">${icon('minus')}</button>
          <span class="zoom-label">100%</span>
          <button type="button" class="tool" data-act="zoom-in" title="Ingrandisci" aria-label="Ingrandisci">${icon('plus')}</button>
        </div>
        <button type="button" class="tool" data-act="fit" title="Pagina intera" aria-label="Pagina intera">${icon('fit')}</button>
        <button type="button" class="tool zoom-lock" data-act="lock-zoom" aria-pressed="false"
          title="Mantieni lo zoom tra le pagine" aria-label="Mantieni lo zoom tra le pagine">${icon('lock')}</button>
        ${fullscreenButton()}
      </div>
      <div class="page-viewport">
        <div class="page-stage"></div>
        <div class="reader-loading" role="status" aria-live="polite">
          <span class="spinner"></span><span class="loading-text">Apro il libro…</span>
        </div>
      </div>
      <div class="reader-bar reader-foot">
        <button type="button" class="tool" data-act="prev" title="Pagina precedente" aria-label="Pagina precedente">${icon('back')}</button>
        <div class="slider-wrap">
          <input class="page-slider" type="range" min="1" max="${startPage}" value="${startPage}" aria-label="Scorri le pagine">
          <output class="slider-bubble" aria-hidden="true"></output>
        </div>
        <button type="button" class="tool" data-act="next" title="Pagina successiva" aria-label="Pagina successiva">${icon('next')}</button>
        <label class="page-count"><input class="page-input" type="text" inputmode="numeric" value="${startPage}" aria-label="Pagina">
          <span class="page-total">/ —</span></label>
      </div>
    </div>`;

  const readerEl = container.querySelector('.reader');
  const viewportEl = container.querySelector('.page-viewport');
  const stageEl = container.querySelector('.page-stage');
  const loadingEl = container.querySelector('.reader-loading');
  const loadingText = container.querySelector('.loading-text');
  const pageInput = container.querySelector('.page-input');
  const pageSlider = container.querySelector('.page-slider');
  const sliderWrap = container.querySelector('.slider-wrap');
  const sliderBubble = container.querySelector('.slider-bubble');
  const pageTotal = container.querySelector('.page-total');
  const zoomLabel = container.querySelector('.zoom-label');
  const lockButton = container.querySelector('.zoom-lock');

  function showLoading(text) {
    loadingEl.classList.remove('error');
    if (text) loadingText.textContent = text;
    loadingEl.hidden = false;
  }

  function hideLoading() {
    loadingEl.hidden = true;
  }

  /** A failed page stays on screen saying what happened, not a blank page. */
  function showLoadingError(text) {
    loadingEl.classList.add('error');
    loadingText.textContent = text;
    loadingEl.hidden = false;
  }

  const state = {
    source: null,
    numPages: 0,
    page: startPage,
    // A book always opens on the whole page; a double tap brings back the
    // remembered zoom level.
    zoom: MIN_ZOOM,
    lastZoom: rememberedZoom,
    lockZoom: position.lockZoom === true,
    tx: 0,
    ty: 0,
    // What is on screen: the target of a page turn is computed before it moves.
    shownTx: 0,
    shownTy: 0,
    shownZoom: MIN_ZOOM,
    // Size of the shown page at 100%, always derived from its own proportions
    // and from the viewport as it is now (see applyFit).
    fit: { w: 600, h: 800 },
    canvas: null,
    turning: false,
    renderTask: null,
    prefetchTask: null,
    renderToken: 0,
    // Drawn pages next to the shown one, by number: the following one is
    // rendered ahead, the one just left is kept. A swipe shows them moving
    // with the finger and turns the page instantly.
    near: new Map(),
    shownPage: 0,
    peek: null,
    destroyed: false,
    saveTimer: null,
    settleTimer: null,
    tapTimer: null,
    wheelTimer: null,
    wheelAccum: 0,
  };

  try {
    const { openSource } = await import(book.kind === 'pdf' ? './source-pdf.js' : './source-images.js');
    state.source = await openSource(book);
  } catch (err) {
    console.warn('cannot open the book', err);
    showLoadingError(book.kind === 'pdf' ? 'Impossibile aprire questo PDF.' : `Impossibile aprire il libro: ${err.message}`);
    return () => {};
  }

  const { source } = state;
  state.numPages = source.numPages;
  state.page = clamp(startPage, 1, state.numPages);
  pageSlider.max = String(state.numPages);
  pageSlider.disabled = state.numPages < 2;

  /** Size at which a whole page fits the viewport as it is right now. */
  function fitFor(baseWidth, baseHeight) {
    const vw = viewportEl.clientWidth || 600;
    const vh = viewportEl.clientHeight || 800;
    // With the bars hidden the page gets every pixel.
    const bare = readerEl.classList.contains('chrome-hidden');
    const pad = bare ? 0 : Math.min(vw, vh) < 500 ? 6 : 16;
    const scale = Math.min((vw - pad * 2) / baseWidth, (vh - pad * 2) / baseHeight);
    return {
      w: Math.max(40, Math.round(baseWidth * scale)),
      h: Math.max(40, Math.round(baseHeight * scale)),
    };
  }

  /**
   * Size the stage for the page it shows. The canvas fills the stage through
   * CSS, so a page drawn for another screen orientation can never keep the
   * old size.
   */
  function applyFit() {
    if (!state.canvas) return;
    state.fit = fitFor(Number(state.canvas.dataset.baseW), Number(state.canvas.dataset.baseH));
    stageEl.style.width = `${state.fit.w}px`;
    stageEl.style.height = `${state.fit.h}px`;
  }

  function clampPanX(tx) {
    const vw = viewportEl.clientWidth;
    const zw = state.fit.w * state.zoom;
    return zw <= vw ? (vw - zw) / 2 : clamp(tx, vw - zw, 0);
  }

  function clampPanY(ty) {
    const vh = viewportEl.clientHeight;
    const zh = state.fit.h * state.zoom;
    return zh <= vh ? (vh - zh) / 2 : clamp(ty, vh - zh, 0);
  }

  function clampOffsets() {
    state.tx = clampPanX(state.tx);
    state.ty = clampPanY(state.ty);
  }

  function transformOf(tx, ty, zoom) {
    return `translate3d(${tx}px, ${ty}px, 0) scale(${zoom})`;
  }

  function applyTransform(animate = false) {
    stageEl.style.transition = animate ? `transform ${SLIDE_MS}ms ease-out` : 'none';
    stageEl.style.transform = transformOf(state.tx, state.ty, state.zoom);
    state.shownTx = state.tx;
    state.shownTy = state.ty;
    state.shownZoom = state.zoom;
    zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
  }

  /**
   * Pixel budget for one rendered page: it grows with the zoom level up to a
   * hard ceiling, so a 400-page scan stays one canvas in memory.
   */
  function canvasBudget(budgetFactor = 1) {
    return Math.min(
      MAX_CANVAS_PIXELS,
      BASE_CANVAS_PIXELS * Math.max(1, Math.min(state.zoom, 4)),
    ) * budgetFactor;
  }

  /** Render scale a page of this base size needs for the current zoom. */
  function renderScaleFor(baseWidth, baseHeight, maxScale, budgetFactor = 1) {
    const cssScale = fitFor(baseWidth, baseHeight).w / baseWidth;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const wanted = Math.min(cssScale * dpr * Math.min(state.zoom, MAX_ZOOM), maxScale);
    const cap = Math.sqrt(canvasBudget(budgetFactor) / (baseWidth * baseHeight));
    return Math.max(0.05, Math.min(wanted, cap));
  }

  /**
   * Render one page into a new canvas; null when cancelled or failed. The
   * canvas fills the stage and the stage transform does the zooming; the
   * backing store is rendered larger — the higher the zoom, the larger the
   * budget — so text stays sharp at 1000% instead of being a CSS-scaled
   * thumbnail.
   */
  async function renderPage(num, { slot = 'renderTask', budgetFactor = 1 } = {}) {
    // The slot is taken before the page arrives, so a slow download can be
    // cancelled too.
    const job = { cancelled: false, task: null };
    state[slot] = job;
    let page = null;
    try {
      page = await source.getPage(num);
      if (job.cancelled || state.destroyed) return null;
      const scale = renderScaleFor(page.width, page.height, page.maxScale, budgetFactor);
      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.width = Math.max(1, Math.floor(page.width * scale));
      canvas.height = Math.max(1, Math.floor(page.height * scale));
      // Remembered to fit the page in the viewport, and to draw it again when
      // the scale it was drawn at is no longer right.
      canvas.dataset.baseW = String(page.width);
      canvas.dataset.baseH = String(page.height);
      canvas.dataset.maxScale = String(page.maxScale);
      canvas.dataset.renderScale = String(scale);

      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      job.task = page.render(ctx, scale);
      await job.task.promise;
      return job.cancelled ? null : canvas;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.warn(`page ${num} failed`, err);
      return null;
    } finally {
      page?.release();
      if (state[slot] === job) state[slot] = null;
    }
  }

  function cancelJob(slot) {
    const job = state[slot];
    if (!job) return;
    job.cancelled = true;
    try { job.task?.cancel(); } catch { /* ignore */ }
    state[slot] = null;
  }

  /** Keep only the pages next to the shown one, and draw the following one. */
  function prefetch(num) {
    cancelJob('prefetchTask');
    for (const key of state.near.keys()) {
      if (Math.abs(key - num) !== 1) state.near.delete(key);
    }
    const next = num + 1;
    if (next > state.numPages || state.near.has(next)) return;
    // Rendered off-screen at half the pixel budget. If it turns out too soft for
    // the zoom, the page is re-rendered sharper once the turn has settled.
    renderPage(next, { slot: 'prefetchTask', budgetFactor: 0.5 }).then((canvas) => {
      if (!canvas || state.destroyed || state.page !== num) return;
      state.near.set(next, canvas);
    });
  }

  function dropGhosts() {
    viewportEl.querySelectorAll('.page-ghost').forEach((el) => el.remove());
    state.peek = null;
  }

  /** Place the page at the side at `offset` px from its resting place there. */
  function placePeek(offset, animate) {
    const { el, dir, fit } = state.peek;
    const vw = viewportEl.clientWidth;
    el.style.transition = animate ? `transform ${SLIDE_MS}ms ease-out` : 'none';
    el.style.transform = transformOf((vw - fit.w) / 2 + dir * vw + offset, (viewportEl.clientHeight - fit.h) / 2, 1);
  }

  /** While the finger drags the page, the one behind it comes along. */
  function dragPeek(offset) {
    const dir = offset < 0 ? 1 : -1;
    if (state.peek?.dir !== dir) {
      dropGhosts();
      const canvas = state.near.get(state.page + dir);
      if (!canvas || state.turning) return;
      const el = document.createElement('div');
      el.className = 'page-stage page-ghost';
      const fit = fitFor(Number(canvas.dataset.baseW), Number(canvas.dataset.baseH));
      el.style.width = `${fit.w}px`;
      el.style.height = `${fit.h}px`;
      el.append(canvas);
      viewportEl.insertBefore(el, stageEl);
      state.peek = { el, dir, fit };
    }
    placePeek(offset, false);
  }

  /**
   * Slide the shown page out and the new one in, side by side, starting from
   * where the finger left them. The old page leaves on a copy of the stage:
   * the two may have different proportions, hence different sizes.
   */
  function swapPage(incoming, dir) {
    dropGhosts();
    const outgoing = state.canvas;
    let ghost = null;
    if (outgoing && SLIDE_MS) {
      ghost = stageEl.cloneNode(false);
      ghost.classList.add('page-ghost');
      ghost.replaceChildren(outgoing);
      viewportEl.insertBefore(ghost, stageEl);
    }
    if (outgoing && outgoing.width * outgoing.height <= MAX_KEPT_PIXELS) {
      state.near.set(state.shownPage, outgoing);
    }
    const from = { tx: state.shownTx, ty: state.shownTy, zoom: state.shownZoom };
    const dragged = from.zoom === MIN_ZOOM ? from.tx - (viewportEl.clientWidth - state.fit.w) / 2 : 0;

    state.near.delete(state.page);
    state.canvas = incoming;
    state.shownPage = state.page;
    stageEl.replaceChildren(incoming);
    applyFit();
    state.tx = 0;
    state.ty = 0;
    clampOffsets();
    if (!ghost) {
      applyTransform();
      return;
    }
    const shift = dir * viewportEl.clientWidth;
    stageEl.style.transition = 'none';
    stageEl.style.transform = transformOf(state.tx + shift + dragged, state.ty, state.zoom);
    void stageEl.offsetWidth; // flush styles so the transition has a start
    applyTransform(true);
    ghost.style.transition = stageEl.style.transition;
    ghost.style.transform = transformOf(from.tx - dragged - shift, from.ty, from.zoom);
    setTimeout(() => ghost.remove(), SLIDE_MS + 40);
  }

  async function goToPage(num, { direction = 0 } = {}) {
    const target = clamp(Math.round(num), 1, state.numPages);
    if (target === state.page && (state.canvas || state.turning)) {
      updateBar();
      return;
    }
    const dir = direction || (target > state.page ? 1 : -1);
    state.page = target;
    // A new page always opens whole and from its top; the reader can ask to
    // keep the zoom level between pages (the padlock).
    if (!state.lockZoom) state.zoom = MIN_ZOOM;
    end.hide();
    updateBar();
    scheduleSave();
    cancelJob('renderTask');
    clearTimeout(state.settleTimer);
    hideLoading();

    const token = ++state.renderToken;
    let incoming;
    if (state.near.has(target)) {
      incoming = state.near.get(target);
    } else {
      cancelJob('prefetchTask');
      // Slow pages get an indicator; a turn that finishes under ~150 ms never
      // flashes it.
      const loadingTimer = setTimeout(() => showLoading(`Carico pagina ${target}…`), LOADING_DELAY_MS);
      state.turning = true;
      incoming = await renderPage(target);
      clearTimeout(loadingTimer);
      if (state.destroyed || token !== state.renderToken) return;
      state.turning = false;
      if (!incoming) {
        // The old page must not pass for the one that failed.
        dropGhosts();
        stageEl.replaceChildren();
        state.canvas = null;
        showLoadingError(`Impossibile caricare la pagina ${target}.`);
        return;
      }
      hideLoading();
    }
    state.turning = false;
    swapPage(incoming, dir);
    prefetch(target);
    if (needsRedraw(incoming)) scheduleSharpRender();
  }

  /** True when a page was drawn too small, or far too large, for its size now. */
  function needsRedraw(canvas) {
    const { baseW, baseH, maxScale, renderScale } = canvas.dataset;
    const ideal = renderScaleFor(Number(baseW), Number(baseH), Number(maxScale));
    return Number(renderScale) < ideal * 0.85 || Number(renderScale) > ideal * 2;
  }

  /** Re-render the current page at the resolution the new zoom level needs. */
  async function rerenderSharp() {
    if (state.destroyed || state.turning || !state.canvas || !needsRedraw(state.canvas)) return;
    const token = ++state.renderToken;
    cancelJob('renderTask');
    const fresh = await renderPage(state.page);
    if (!fresh || state.destroyed || token !== state.renderToken) return;
    stageEl.replaceChildren(fresh);
    state.canvas = fresh;
  }

  function scheduleSharpRender() {
    clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(rerenderSharp, 240);
  }

  /** The filled part of the track and the bubble follow the thumb. */
  function paintSlider() {
    const fraction = state.numPages > 1 ? (pageSlider.value - 1) / (state.numPages - 1) : 1;
    sliderWrap.style.setProperty('--at', fraction);
    sliderBubble.textContent = pageSlider.value;
  }

  function updateBar() {
    pageInput.value = String(state.page);
    pageSlider.value = String(state.page);
    paintSlider();
    pageTotal.textContent = `/ ${state.numPages || '—'}`;
    zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
    lockButton.classList.toggle('active', state.lockZoom);
    lockButton.setAttribute('aria-pressed', state.lockZoom ? 'true' : 'false');
  }

  function saveNow() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    if (state.destroyed || !state.numPages) return;
    const progress = state.numPages > 1 ? (state.page - 1) / (state.numPages - 1) : 1;
    savePosition(
      {
        page: state.page,
        zoom: Number(state.zoom.toFixed(3)),
        lastZoom: Number(state.lastZoom.toFixed(3)),
        lockZoom: state.lockZoom,
        numPages: state.numPages,
      },
      clamp(progress, 0, 1),
    );
  }

  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveNow, 500);
  }

  // ---------- gestures ----------

  const chrome = readerChrome(readerEl, { toast });
  const pointers = new Map();
  let gesture = null;
  let lastTap = { time: 0, x: 0, y: 0 };

  function localPoint(event) {
    const rect = viewportEl.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function zoomAt(newZoom, sx, sy) {
    const z0 = state.zoom;
    const stageX = (sx - state.tx) / z0;
    const stageY = (sy - state.ty) / z0;
    state.zoom = clamp(newZoom, MIN_ZOOM, MAX_ZOOM);
    state.tx = sx - state.zoom * stageX;
    state.ty = sy - state.zoom * stageY;
    clampOffsets();
    applyTransform(true);
  }

  /** Called when a zoom gesture (pinch, double tap, buttons, wheel) ends. */
  function finishZoom() {
    if (state.zoom <= MIN_ZOOM + 0.01) state.zoom = MIN_ZOOM;
    if (state.zoom > MIN_ZOOM + 0.01) state.lastZoom = Number(state.zoom.toFixed(3));
    clampOffsets();
    applyTransform(true);
    updateBar();
    scheduleSharpRender();
    scheduleSave();
  }

  function toggleZoomAt(x, y) {
    const atRemembered = Math.abs(state.zoom - state.lastZoom) < 0.02;
    zoomAt(atRemembered ? MIN_ZOOM : state.lastZoom, x, y);
    finishZoom();
  }

  /** One tap shows or hides the bars (touch only), two taps zoom. */
  function handleTap(x, y, touch) {
    const now = performance.now();
    clearTimeout(state.tapTimer);
    if (now - lastTap.time < DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP_PX) {
      lastTap = { time: 0, x: 0, y: 0 };
      toggleZoomAt(x, y);
      return;
    }
    lastTap = { time: now, x, y };
    if (end.visible()) {
      end.hide();
      return;
    }
    if (touch) state.tapTimer = setTimeout(chrome.toggle, DOUBLE_TAP_MS);
  }

  function snapBack() {
    if (state.zoom <= MIN_ZOOM + 0.01) state.zoom = MIN_ZOOM;
    clampOffsets();
    applyTransform(true);
    if (state.peek) {
      const { el } = state.peek;
      placePeek(0, true);
      state.peek = null;
      setTimeout(() => el.remove(), SLIDE_MS + 40);
    }
  }

  const end = endPanel(readerEl, {
    label: 'Ricomincia da pagina 1',
    bookId: book.id,
    onRestart: () => goToPage(1, { direction: 1 }),
  });

  /**
   * Turn to the page before or after. Past the last one a panel offers to start
   * again; going forward once more accepts, unless `wrap` is false (the wheel
   * and a key held down would do it by accident).
   */
  function flip(dir, { wrap = true } = {}) {
    const target = state.page + dir;
    if (target > state.numPages) {
      snapBack();
      if (!end.visible()) end.show();
      else if (wrap) end.restart();
      return;
    }
    if (target < 1) {
      snapBack();
      return;
    }
    goToPage(target, { direction: dir });
  }

  viewportEl.addEventListener(
    'pointerdown',
    (event) => {
      if (state.destroyed) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      try { viewportEl.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      const p = localPoint(event);
      pointers.set(event.pointerId, { x: p.x, y: p.y, startX: p.x, startY: p.y });

      if (pointers.size === 1) {
        gesture = {
          kind: state.zoom > MIN_ZOOM + 0.01 ? 'pan' : 'swipe',
          startX: p.x,
          startY: p.y,
          startTx: state.tx,
          startTy: state.ty,
          startZoom: state.zoom,
          overscroll: 0,
          moved: false,
        };
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        gesture = {
          kind: 'pinch',
          startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          startZoom: state.zoom,
          anchor: { x: (mid.x - state.tx) / state.zoom, y: (mid.y - state.ty) / state.zoom },
          moved: true,
          overscroll: 0,
        };
        lastTap = { time: 0, x: 0, y: 0 };
      }
    },
    { passive: false },
  );

  viewportEl.addEventListener(
    'pointermove',
    (event) => {
      const rec = pointers.get(event.pointerId);
      if (!rec || !gesture) return;
      const p = localPoint(event);
      rec.x = p.x;
      rec.y = p.y;
      if (Math.hypot(p.x - rec.startX, p.y - rec.startY) > 8) gesture.moved = true;

      if (gesture.kind === 'pinch' && pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const nextZoom = clamp(gesture.startZoom * (dist / gesture.startDist), MIN_ZOOM, MAX_ZOOM);
        state.zoom = nextZoom;
        // Keep the point under the fingers pinned while zooming.
        state.tx = mid.x - nextZoom * gesture.anchor.x;
        state.ty = mid.y - nextZoom * gesture.anchor.y;
        clampOffsets();
        applyTransform();
        zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
        return;
      }

      if (gesture.kind === 'pan') {
        const rawX = gesture.startTx + (p.x - gesture.startX);
        const clampedX = clampPanX(rawX);
        gesture.overscroll = rawX - clampedX;
        state.tx = clampedX;
        state.ty = clampPanY(gesture.startTy + (p.y - gesture.startY));
        applyTransform();
        return;
      }

      if (gesture.kind === 'swipe') {
        const dx = p.x - gesture.startX;
        const dy = p.y - gesture.startY;
        if (Math.abs(dx) > Math.abs(dy)) {
          const atStart = state.page <= 1 && dx > 0;
          const atEnd = state.page >= state.numPages && dx < 0;
          const offset = dx * (atStart || atEnd ? 0.25 : 1);
          state.tx = clampPanX(0) + offset;
          applyTransform();
          dragPeek(offset);
        }
      }
    },
    { passive: false },
  );

  function endPointer(event, cancelled) {
    const rec = pointers.get(event.pointerId);
    if (!rec) return;
    pointers.delete(event.pointerId);
    try { viewportEl.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    if (!gesture) return;

    if (gesture.kind === 'pinch') {
      if (pointers.size >= 2) return;
      if (pointers.size === 1) {
        gesture = null; // wait until every finger is up before reading a tap
        return;
      }
      gesture = null;
      finishZoom();
      return;
    }
    if (pointers.size > 0) return;

    const g = gesture;
    gesture = null;
    const p = localPoint(event);
    const moved = g.moved && Math.hypot(p.x - g.startX, p.y - g.startY) > 10;

    if (g.kind === 'swipe') {
      const dx = p.x - g.startX;
      const dy = p.y - g.startY;
      if (!moved) {
        if (!cancelled) handleTap(g.startX, g.startY, event.pointerType !== 'mouse');
        snapBack();
        return;
      }
      if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy) * 1.2) {
        flip(dx < 0 ? 1 : -1);
      } else {
        snapBack();
      }
      return;
    }

    // Panning at zoom > 1: dragging past the page edge turns the page and
    // keeps the current zoom level.
    if (!moved) {
      if (!cancelled) handleTap(g.startX, g.startY, event.pointerType !== 'mouse');
      finishZoom();
      return;
    }
    // Only for a sideways drag: scrolling down a zoomed page drifts sideways
    // too, and on a page narrower than the screen all of it is overscroll.
    const sideways = Math.abs(p.x - g.startX) > Math.abs(p.y - g.startY) * 1.2;
    if (sideways && Math.abs(g.overscroll) > EDGE_OVERSHOOT_PX) {
      flip(g.overscroll < 0 ? 1 : -1);
      return;
    }
    finishZoom();
  }

  const onPointerUp = (event) => endPointer(event, false);
  const onPointerCancel = (event) => endPointer(event, true);
  viewportEl.addEventListener('pointerup', onPointerUp);
  viewportEl.addEventListener('pointercancel', onPointerCancel);
  viewportEl.addEventListener('dblclick', (event) => event.preventDefault());
  viewportEl.addEventListener('contextmenu', (event) => event.preventDefault());

  // Desktop: wheel turns pages, ctrl+wheel zooms.
  const onWheel = (event) => {
    if (state.destroyed) return;
    event.preventDefault();
    const p = localPoint(event);
    if (event.ctrlKey || event.metaKey) {
      const factor = Math.exp(-event.deltaY * 0.0025);
      zoomAt(state.zoom * factor, p.x, p.y);
      finishZoom();
      return;
    }
    state.wheelAccum += event.deltaY;
    clearTimeout(state.wheelTimer);
    state.wheelTimer = setTimeout(() => {
      const delta = state.wheelAccum;
      state.wheelAccum = 0;
      if (Math.abs(delta) < 10) return;
      flip(delta > 0 ? 1 : -1, { wrap: false });
    }, 90);
  };
  viewportEl.addEventListener('wheel', onWheel, { passive: false });

  // ---------- chrome ----------

  readerEl.addEventListener('click', (event) => {
    const action = event.target.closest('button')?.dataset.act;
    if (!action) return;
    const cx = viewportEl.clientWidth / 2;
    const cy = viewportEl.clientHeight / 2;
    if (action === 'prev') flip(-1);
    if (action === 'next') flip(1);
    if (action === 'zoom-in') { zoomAt(state.zoom * 1.25, cx, cy); finishZoom(); }
    if (action === 'zoom-out') { zoomAt(state.zoom / 1.25, cx, cy); finishZoom(); }
    if (action === 'fit') { zoomAt(MIN_ZOOM, cx, cy); finishZoom(); }
    if (action === 'lock-zoom') {
      state.lockZoom = !state.lockZoom;
      updateBar();
      scheduleSave();
    }
  });

  // Dragging the slider only updates the number; the page is loaded on release.
  pageSlider.addEventListener('input', () => {
    pageInput.value = pageSlider.value;
    sliderWrap.classList.add('dragging');
    paintSlider();
  });
  pageSlider.addEventListener('change', () => {
    sliderWrap.classList.remove('dragging');
    pageSlider.blur(); // give the arrow keys back to the page
    goToPage(Number(pageSlider.value));
  });

  pageInput.addEventListener('change', () => goToPage(Number(pageInput.value) || 1));
  pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      pageInput.blur(); // fires "change", and closes the phone's keyboard
    }
  });

  const onKey = (event) => {
    // The slider moves with the arrow keys on its own.
    if (event.target.matches('input, textarea')) return;
    const cx = viewportEl.clientWidth / 2;
    const cy = viewportEl.clientHeight / 2;
    if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
      event.preventDefault();
      flip(1, { wrap: !event.repeat });
    }
    if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
      event.preventDefault();
      flip(-1);
    }
    if (event.key === '+' || event.key === '=') { zoomAt(state.zoom * 1.25, cx, cy); finishZoom(); }
    if (event.key === '-' || event.key === '_') { zoomAt(state.zoom / 1.25, cx, cy); finishZoom(); }
    if (event.key === '0') { zoomAt(MIN_ZOOM, cx, cy); finishZoom(); }
  };
  window.addEventListener('keydown', onKey);

  // The observer watches the page area itself, so it covers a turned phone, a
  // browser bar sliding away and our own bars being shown or hidden.
  let area = { w: viewportEl.clientWidth, h: viewportEl.clientHeight };
  const resizeObserver = new ResizeObserver(() => {
    const now = { w: viewportEl.clientWidth, h: viewportEl.clientHeight };
    if (state.destroyed || !now.w || !now.h || (now.w === area.w && now.h === area.h)) return;
    // Keep the point at the centre of the screen where it is when zoomed in.
    const centerX = (area.w / 2 - state.tx) / (state.fit.w * state.zoom);
    const centerY = (area.h / 2 - state.ty) / (state.fit.h * state.zoom);
    area = now;
    gesture = null;
    dropGhosts();
    if (!state.canvas) return;
    applyFit();
    state.tx = now.w / 2 - centerX * state.fit.w * state.zoom;
    state.ty = now.h / 2 - centerY * state.fit.h * state.zoom;
    clampOffsets();
    applyTransform();
    scheduleSharpRender();
  });
  resizeObserver.observe(viewportEl);

  const onUnload = () => saveNow();
  window.addEventListener('beforeunload', onUnload);

  showLoading(`Carico pagina ${state.page}…`);
  updateBar();
  // Not awaited: leaving the reader while the first page is still loading must
  // find the cleanup function below.
  goToPage(state.page);

  return () => {
    if (state.saveTimer) saveNow(); // a page turned just before leaving
    state.destroyed = true;
    clearTimeout(state.saveTimer);
    clearTimeout(state.settleTimer);
    clearTimeout(state.tapTimer);
    clearTimeout(state.wheelTimer);
    cancelJob('renderTask');
    chrome.destroy();
    resizeObserver.disconnect();
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('beforeunload', onUnload);
    viewportEl.removeEventListener('wheel', onWheel);
    cancelJob('prefetchTask');
    state.near.clear();
    try { source.destroy(); } catch { /* ignore */ }
  };
}
