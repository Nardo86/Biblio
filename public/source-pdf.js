// Page source for PDFs: pages are drawn in the browser by pdf.js.
const pdfjsLib = await import('/vendor/pdfjs/pdf.mjs');
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';

export async function openSource(book) {
  const doc = await pdfjsLib.getDocument({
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

  return {
    numPages: doc.numPages,
    async getPage(num) {
      const page = await doc.getPage(num);
      const base = page.getViewport({ scale: 1 });
      return {
        width: base.width,
        height: base.height,
        maxScale: Infinity, // vector content: sharp at any zoom
        render(canvasContext, scale) {
          const task = page.render({ canvasContext, viewport: page.getViewport({ scale }) });
          return { promise: task.promise, cancel: () => task.cancel() };
        },
        // Free the decoded page data: only the canvas stays.
        release: () => page.cleanup(),
      };
    },
    destroy: () => doc.destroy(),
  };
}
