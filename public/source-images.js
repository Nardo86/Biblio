// Page source for comics and DjVu: every page is a picture sent by the server.
// A page is fetched again when it is redrawn sharper; the browser cache makes
// that free, and no decoded picture stays in memory.
export async function openSource(book) {
  if (!book.pageCount) throw new Error(book.scanError || 'Nessuna pagina leggibile');

  return {
    numPages: book.pageCount,
    async getPage(num) {
      const response = await fetch(`/api/books/${book.id}/pages/${num}?v=${book.mtime}`);
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || response.statusText);
      const bitmap = await createImageBitmap(await response.blob());
      return {
        width: bitmap.width,
        height: bitmap.height,
        maxScale: 1, // nothing to gain past the picture's own pixels
        render(ctx, scale) {
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bitmap, 0, 0, Math.floor(bitmap.width * scale), Math.floor(bitmap.height * scale));
          return { promise: Promise.resolve(), cancel() {} };
        },
        release: () => bitmap.close(),
      };
    },
    destroy() {},
  };
}
