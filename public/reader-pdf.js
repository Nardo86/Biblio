// PDF reader: one page at a time (plus a light prefetch of the neighbour),
// driven by Pointer Events — pinch zoom, pan, swipe, and a double tap that
// re-applies the last zoom level around the tapped point. A new page always
// opens whole and from its top; the reader can lock the zoom level so it
// carries over between pages. The zoom level is remembered per book.
const pdfjsLib = await import('/vendor/pdfjs/pdf.mjs');
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';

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
const SLIDE_MS = 180;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function mount(container, { book, savePosition }) {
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
    <div class="reader pdf-reader">
      <div class="reader-bar">
        <a class="btn" href="#/book/${book.id}" style="border:0;background:transparent;color:#ddd">← Scheda</a>
        <span class="title">${escapeHtml(book.title || 'PDF')}</span>
        <span class="spacer"></span>
        <button type="button" data-act="prev" title="Pagina precedente">◀</button>
        <input class="page-input" type="text" inputmode="numeric" value="${startPage}" aria-label="Pagina">
        <span class="page-total">/ —</span>
        <button type="button" data-act="next" title="Pagina successiva">▶</button>
        <button type="button" data-act="zoom-out" title="Riduci">−</button>
        <span class="zoom-label">100%</span>
        <button type="button" data-act="zoom-in" title="Ingrandisci">+</button>
        <button type="button" data-act="fit" title="Adatta alla pagina">Adatta</button>
        <button type="button" class="zoom-lock" data-act="lock-zoom" aria-pressed="false"
          title="Mantieni lo zoom tra le pagine">Mantieni zoom</button>
      </div>
      <div class="pdf-viewport" id="pdf-viewport">
        <div class="pdf-stage" id="pdf-stage"></div>
        <div class="reader-loading" id="pdf-loading" role="status" aria-live="polite">
          <span class="spinner"></span><span class="loading-text">Apro il libro…</span>
        </div>
      </div>
    </div>`;

  const viewportEl = container.querySelector('#pdf-viewport');
  const stageEl = container.querySelector('#pdf-stage');
  const loadingEl = container.querySelector('#pdf-loading');
  const loadingText = container.querySelector('#pdf-loading .loading-text');
  const pageInput = container.querySelector('.page-input');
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
    doc: null,
    numPages: 0,
    page: startPage,
    // A book always opens on the whole page; a double tap brings back the
    // remembered zoom level.
    zoom: MIN_ZOOM,
    lastZoom: rememberedZoom,
    lockZoom: position.lockZoom === true,
    tx: 0,
    ty: 0,
    fit: { w: 600, h: 800 },
    canvas: null,
    renderTask: null,
    prefetchTask: null,
    renderToken: 0,
    prefetched: new Map(),
    // The adjacent page, rendered ahead: a swipe then turns the page instantly.
    neighbour: null,
    destroyed: false,
    saveTimer: null,
    settleTimer: null,
    resizeTimer: null,
    wheelTimer: null,
    wheelAccum: 0,
  };

  let doc;
  try {
    doc = await pdfjsLib.getDocument({
      url: `/api/books/${book.id}/file`,
      standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
      cMapUrl: '/vendor/pdfjs/cmaps/',
      cMapPacked: true,
      // Only fetch the byte ranges pdf.js actually needs. disableStream must be
      // true too: with streaming on, pdf.js keeps a full-file GET open next to
      // the range requests and downloads the whole PDF before drawing page 1
      // (measured on an 80-page / 72 MB scan: 80 MB pulled for the first page).
      disableAutoFetch: true,
      disableStream: true,
      // Larger range chunks mean one request per scanned page image (~900 KB)
      // instead of a dozen 64 KB round trips.
      rangeChunkSize: 1024 * 1024,
    }).promise;
  } catch (err) {
    console.warn('cannot open pdf', err);
    showLoadingError('Impossibile aprire questo PDF.');
    return () => {};
  }

  state.doc = doc;
  state.numPages = doc.numPages;
  if (state.destroyed) {
    try { doc.destroy(); } catch { /* ignore */ }
    return () => {};
  }
  state.page = clamp(startPage, 1, state.numPages);
  pageTotal.textContent = `/ ${state.numPages}`;

  async function getPage(num) {
    const cached = state.prefetched.get(num);
    if (cached) {
      state.prefetched.delete(num);
      return cached;
    }
    return state.doc.getPage(num);
  }

  /** Fit the first page inside the viewport; every page shares this box. */
  async function computeFit() {
    const first = await state.doc.getPage(1);
    const base = first.getViewport({ scale: 1 });
    const vw = viewportEl.clientWidth || 600;
    const vh = viewportEl.clientHeight || 800;
    const pad = 16;
    const scale = Math.min((vw - pad * 2) / base.width, (vh - pad * 2) / base.height);
    state.fit = {
      w: Math.max(80, Math.round(base.width * scale)),
      h: Math.max(80, Math.round(base.height * scale)),
    };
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

  function applyTransform(animate = false) {
    stageEl.style.transition = animate ? `transform ${SLIDE_MS}ms ease-out` : 'none';
    stageEl.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0) scale(${state.zoom})`;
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
  function renderScaleFor(baseWidth, baseHeight, budgetFactor = 1) {
    const cssScale = state.fit.w / baseWidth;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const wanted = cssScale * dpr * Math.min(state.zoom, MAX_ZOOM);
    const cap = Math.sqrt(canvasBudget(budgetFactor) / (baseWidth * baseHeight));
    return Math.max(0.2, Math.min(wanted, cap));
  }

  /**
   * Render one page into a canvas. The canvas is displayed at the fitted size
   * and the stage transform does the zooming; the backing store is rendered
   * larger — the higher the zoom, the larger the budget — so text stays sharp
   * at 1000% instead of being a CSS-scaled thumbnail.
   */
  async function renderPageInto(canvas, num, { slot = 'main', budgetFactor = 1 } = {}) {
    const page = await getPage(num);
    const base = page.getViewport({ scale: 1 });
    const cssScale = state.fit.w / base.width;
    const cssViewport = page.getViewport({ scale: cssScale });
    const renderScale = renderScaleFor(base.width, base.height, budgetFactor);
    const renderViewport = page.getViewport({ scale: renderScale });

    canvas.width = Math.max(1, Math.floor(renderViewport.width));
    canvas.height = Math.max(1, Math.floor(renderViewport.height));
    canvas.style.width = `${Math.round(cssViewport.width)}px`;
    canvas.style.height = `${Math.round(cssViewport.height)}px`;
    canvas.style.top = `${Math.max(0, Math.round((state.fit.h - cssViewport.height) / 2))}px`;
    // Remembered so a reused prefetched page can be re-rendered sharper when
    // the scale it was drawn at is no longer enough.
    canvas.dataset.renderScale = String(renderScale);
    canvas.dataset.baseW = String(base.width);
    canvas.dataset.baseH = String(base.height);

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const task = page.render({ canvasContext: ctx, viewport: renderViewport });
    if (slot === 'prefetch') state.prefetchTask = task;
    else state.renderTask = task;
    try {
      await task.promise;
    } catch (err) {
      if (err && err.name !== 'RenderingCancelledException') console.warn(`page ${num} failed`, err);
      return false;
    } finally {
      if (slot === 'prefetch' && state.prefetchTask === task) state.prefetchTask = null;
      if (slot !== 'prefetch' && state.renderTask === task) state.renderTask = null;
    }
    // Free the decoded page data: only the canvas stays.
    page.cleanup();
    return true;
  }

  function cancelRender() {
    if (state.renderTask) {
      try { state.renderTask.cancel(); } catch { /* ignore */ }
      state.renderTask = null;
    }
  }

  function dropNeighbour() {
    if (state.prefetchTask) {
      try { state.prefetchTask.cancel(); } catch { /* ignore */ }
      state.prefetchTask = null;
    }
    state.neighbour = null;
  }

  function prefetch(num) {
    for (const key of [...state.prefetched.keys()]) {
      if (key !== num) state.prefetched.delete(key);
    }
    const next = num + 1;
    if (next > state.numPages) return;
    // One adjacent page only, rendered off-screen at half the pixel budget (the
    // tab never holds two full-size pages) and thrown away as soon as the reader
    // moves somewhere else. If it turns out too soft for the zoom, the current
    // page is re-rendered sharper once the turn has settled.
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-canvas';
    renderPageInto(canvas, next, { slot: 'prefetch', budgetFactor: 0.5 }).then((ok) => {
      if (!ok || state.destroyed || state.page !== num) return;
      state.neighbour = { num: next, canvas };
    });
  }

  async function goToPage(num, { direction = 0 } = {}) {
    const target = clamp(Math.round(num), 1, state.numPages);
    if (target === state.page && state.canvas) {
      updateBar();
      return;
    }
    const dir = direction || (target > state.page ? 1 : -1);
    state.page = target;
    // A new page always opens whole and from its top; the reader can ask to
    // keep the zoom level between pages ("Mantieni zoom").
    if (!state.lockZoom) state.zoom = MIN_ZOOM;
    state.tx = 0;
    state.ty = 0;
    updateBar();
    scheduleSave();
    cancelRender();

    const token = ++state.renderToken;
    // Slow pages get an indicator; a turn that finishes under ~150 ms never
    // flashes it.
    let loadingShown = false;
    const loadingTimer = setTimeout(() => {
      loadingShown = true;
      showLoading(`Carico pagina ${target}…`);
    }, LOADING_DELAY_MS);
    const stopLoading = () => {
      clearTimeout(loadingTimer);
      if (loadingShown) hideLoading();
    };

    let incoming;
    let reused = false;
    if (state.neighbour && state.neighbour.num === target) {
      incoming = state.neighbour.canvas;
      reused = true;
      state.neighbour = null;
    } else {
      dropNeighbour();
      incoming = document.createElement('canvas');
      incoming.className = 'pdf-canvas';
      const ok = await renderPageInto(incoming, target);
      if (!ok || state.destroyed || token !== state.renderToken) {
        stopLoading();
        if (!state.destroyed && token === state.renderToken) {
          showLoadingError(`Impossibile caricare la pagina ${target}.`);
        }
        return;
      }
    }

    clampOffsets();
    const outgoing = state.canvas;
    if (!outgoing || !outgoing.isConnected) {
      stageEl.replaceChildren(incoming);
      state.canvas = incoming;
      applyTransform();
      stopLoading();
      prefetch(target);
      return;
    }

    // Slide the new page in from the side it came from; the old one leaves at
    // the same time, so there is never an empty frame between pages.
    const shift = (dir > 0 ? 1 : -1) * (viewportEl.clientWidth / state.zoom);
    incoming.style.left = `${shift}px`;
    stageEl.appendChild(incoming);
    void incoming.offsetWidth; // flush styles so the transition has a start
    incoming.style.transition = `transform ${SLIDE_MS}ms ease-out`;
    incoming.style.transform = `translateX(${-shift}px)`;
    outgoing.style.transition = `transform ${SLIDE_MS}ms ease-out`;
    outgoing.style.transform = `translateX(${-shift}px)`;
    await wait(SLIDE_MS + 20);
    if (state.destroyed) return;
    outgoing.remove();
    incoming.style.transition = 'none';
    incoming.style.transform = '';
    incoming.style.left = '0px';
    state.canvas = incoming;
    applyTransform();
    stopLoading();
    prefetch(target);
    if (reused && needsSharpRender(incoming)) scheduleSharpRender();
  }

  /** True when a reused prefetched page was drawn at too low a resolution. */
  function needsSharpRender(canvas) {
    const baseW = Number(canvas.dataset.baseW);
    const baseH = Number(canvas.dataset.baseH);
    const drawn = Number(canvas.dataset.renderScale);
    if (!baseW || !baseH || !drawn) return false;
    return drawn < renderScaleFor(baseW, baseH) * 0.85;
  }

  /** Re-render the current page at the resolution the new zoom level needs. */
  async function rerenderSharp() {
    if (state.destroyed || !state.canvas) return;
    const token = ++state.renderToken;
    const fresh = document.createElement('canvas');
    fresh.className = 'pdf-canvas';
    const ok = await renderPageInto(fresh, state.page);
    if (!ok || state.destroyed || token !== state.renderToken) return;
    const old = state.canvas;
    stageEl.replaceChildren(fresh);
    state.canvas = fresh;
    old.remove();
  }

  function scheduleSharpRender() {
    clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(rerenderSharp, 240);
  }

  function updateBar() {
    pageInput.value = String(state.page);
    pageTotal.textContent = `/ ${state.numPages || '—'}`;
    zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
    lockButton.classList.toggle('active', state.lockZoom);
    lockButton.setAttribute('aria-pressed', state.lockZoom ? 'true' : 'false');
  }

  function saveNow() {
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

  function handleTap(x, y) {
    const now = performance.now();
    if (now - lastTap.time < DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP_PX) {
      lastTap = { time: 0, x: 0, y: 0 };
      toggleZoomAt(x, y);
      return;
    }
    lastTap = { time: now, x, y };
  }

  function snapBack() {
    if (state.zoom <= MIN_ZOOM + 0.01) state.zoom = MIN_ZOOM;
    clampOffsets();
    applyTransform(true);
  }

  function flip(dir) {
    const target = state.page + dir;
    if (target < 1 || target > state.numPages) {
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
          state.tx = gesture.startTx + dx * (atStart || atEnd ? 0.25 : 0.85);
          applyTransform();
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
        if (!cancelled) handleTap(g.startX, g.startY);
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
      if (!cancelled) handleTap(g.startX, g.startY);
      finishZoom();
      return;
    }
    if (g.overscroll < -EDGE_OVERSHOOT_PX) {
      flip(1);
      return;
    }
    if (g.overscroll > EDGE_OVERSHOOT_PX) {
      flip(-1);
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
      flip(delta > 0 ? 1 : -1);
    }, 90);
  };
  viewportEl.addEventListener('wheel', onWheel, { passive: false });

  // ---------- chrome ----------

  container.querySelector('.reader-bar').addEventListener('click', (event) => {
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

  pageInput.addEventListener('change', () => goToPage(Number(pageInput.value) || 1));
  pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      goToPage(Number(pageInput.value) || 1);
    }
  });

  const onKey = (event) => {
    if (event.target.matches('input, textarea')) return;
    const cx = viewportEl.clientWidth / 2;
    const cy = viewportEl.clientHeight / 2;
    if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ') {
      event.preventDefault();
      flip(1);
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

  const onResize = () => {
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(async () => {
      if (state.destroyed) return;
      await computeFit();
      clampOffsets();
      applyTransform();
      rerenderSharp();
    }, 200);
  };
  window.addEventListener('resize', onResize);

  const onUnload = () => saveNow();
  window.addEventListener('beforeunload', onUnload);

  await computeFit();
  showLoading(`Carico pagina ${state.page}…`);
  await goToPage(state.page);
  if (state.destroyed) return () => {};
  clampOffsets();
  applyTransform();
  updateBar();
  hideLoading();
  if (state.zoom > MIN_ZOOM + 0.01) scheduleSharpRender();

  return () => {
    state.destroyed = true;
    clearTimeout(state.saveTimer);
    clearTimeout(state.settleTimer);
    clearTimeout(state.resizeTimer);
    clearTimeout(state.wheelTimer);
    cancelRender();
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('beforeunload', onUnload);
    viewportEl.removeEventListener('wheel', onWheel);
    dropNeighbour();
    state.prefetched.clear();
    try { state.doc.destroy(); } catch { /* ignore */ }
  };
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
