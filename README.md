# Biblioteca

Self-hosted library for EPUB, PDF, comic (CBR, CBZ) and DjVu files: it indexes the folders you point it at, shows the
covers and lets you read the books right in the browser. It runs in a single Docker container
with an embedded SQLite database: no external services, no network calls at runtime.

> **Status:** personal project, under development. It works, but it has not been tested on
> libraries and devices other than the author's. Issues and PRs welcome.

- Source: <https://github.com/Nardo86/Biblio>
- Docker image: <https://hub.docker.com/r/nardo86/biblioteca> (`linux/amd64`, `linux/arm64`)

The user interface is in Italian.

## Features

- **Scanning**: recursive scan of the library folders (`LIBRARY_PATHS`), run at startup and on
  demand from the *Scansiona* (Scan) button. It is incremental: files already indexed with the
  same size and modification time are skipped, files gone from disk are marked as missing.
- **Metadata** from EPUB (title, author, year, language, description, publisher) and PDF (Info
  dictionary and XMP), comics (`ComicInfo.xml`) and DjVu. When missing, the title is derived from the file name.
- **Covers**: the EPUB cover image when there is one, otherwise **only the first page** of the
  PDF, comic or DjVu at reduced scale (600 px wide) or the first text page of the EPUB rendered as an image.
  Books with no cover get a deterministic coloured card with their initials. Everything is
  generated locally; PDF metadata and covers are extracted in a separate process, so a 30 MB
  scan does not block the rest of the app.
- **Title and author cleanup** during the scan, with deterministic rules: inverted authors
  ("Carroll, Lewis, 1832-1898" → "Lewis Carroll"), birth and death dates, bracketed suffixes,
  multiple authors, trailing punctuation, ALL CAPS titles. The grid shows a short title without
  the subtitle when it is long ("…; or, The whale" is always cut). The original values stay
  visible on the book page.
- **Folder browsing**: the home page shows the folders of each library with a 2×2 composite
  cover and the number of books they contain (subfolders included); inside a folder you get its
  subfolders, its books and a clickable breadcrumb. The tree is rebuilt on every scan and the
  composite covers are cached, so opening a page never walks the whole library.
- **Library**: grid or list view of all the works, search on title and author (always global),
  filters by author and format, sorting. Book page with all the details and manual editing of
  title/author/year/description (manual edits are never overwritten by later scans).
- **Page reader** for PDFs, comics and DjVu: one page at a time, always fitted to the screen as it
  is at that moment (turning the phone included). Pointer Events gestures: pinch zoom
  (100%–1000%), two-finger pan, swipe to turn the page, double tap to reapply the last zoom level
  centred on the tapped point, single tap to show or hide the bars. **Full screen** button (or the
  `F` key) where the browser supports it; on a phone held sideways the bars start hidden. Arrow
  keys, mouse wheel, page slider and toolbar work on desktop too. Going past the last page offers
  to start again from the first.
  - PDFs are drawn in the browser by pdf.js, bundled in the app (no CDN), and downloaded in pieces
    (HTTP range requests): opening a 60 MB scan takes about 5 MB, next page included.
  - Comics are CBR (RAR 4 and 5, solid archives included) and CBZ; the container is recognised from
    its content, so a `.cbr` that is really a ZIP works. Password-protected archives do not.
  - DjVu pages are rendered on the server by DjVuLibre.
- **EPUB reader** served by the app, with chapters in an isolated iframe, text size control and
  zoom. The reading position (page + zoom level, EPUB chapter + scroll) is saved and restored
  when you reopen the book; the home page shows *Continua a leggere* (Continue reading).

## Quick start with Docker

With the published image, a `docker-compose.yml` like this is all you need:

```yaml
services:
  biblioteca:
    image: nardo86/biblioteca:latest
    container_name: biblioteca
    ports:
      - "8080:3000"
    environment:
      LIBRARY_PATHS: "/books"
    volumes:
      - "/home/you/Books:/books:ro"   # your book folder, read-only
      - biblioteca-data:/data         # database and generated covers
    restart: unless-stopped

volumes:
  biblioteca-data:
```

```bash
docker compose up -d
```

Then open <http://localhost:8080>: the first scan starts on its own.

To try it without touching your books, clone the repository and use the bundled
`docker-compose.yml`, which mounts the sample library (`sample-library/`, seven books with
covers):

```bash
git clone https://github.com/Nardo86/Biblio.git && cd Biblio
docker compose up            # uses the published image
docker compose up --build    # or builds it from source
```

### Image tags

| Tag | Content |
|---|---|
| `latest` | latest build from `main` |
| `YYYY.MM` | automatic monthly build (on the 1st, with an up-to-date Node/Debian base) |
| `X.Y.Z`, `X.Y` | releases, from `vX.Y.Z` git tags |

### Using your own folders

In the repository's `docker-compose.yml`, change the left side of the library volume:

```yaml
volumes:
  - "/home/you/Books:/books:ro"
```

For more folders, mount each one and separate the paths with colons:

```yaml
environment:
  LIBRARY_PATHS: "/books:/more-books"
volumes:
  - "/home/you/Books:/books:ro"
  - "/home/you/MoreBooks:/more-books:ro"
```

The folders are mounted **read-only**: the app never modifies your files.
The published port is set with the `BIBLIOTECA_PORT` variable (default `8080`).

### Running without Docker

Requires Node.js 20 or newer (the image uses Node 24). DjVu files also need the DjVuLibre
command line tools (`apt install djvulibre-bin`); everything else works without them.

```bash
npm install
LIBRARY_PATHS="/path/to/books:/another/path" npm start
```

Open <http://localhost:3000>. `DATA_DIR` (default `./data`) sets where the database and covers
are stored.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LIBRARY_PATHS` | `./sample-library` | Folders to index, separated by `:` |
| `DATA_DIR` | `./data` (`/data` in the container) | SQLite database and generated covers |
| `PORT` | `3000` | Internal HTTP port |
| `HOST` | `0.0.0.0` | Listening interface |
| `RESCAN_ON_START` | `true` | Automatic scan at startup |
| `BIBLIOTECA_CONFIG` | `$DATA_DIR/config.json` | Path to a JSON configuration file |

Optional configuration file (`data/config.json`), handy if you'd rather not use environment
variables:

```json
{ "libraryPaths": ["/books", "/more-books"], "port": 3000 }
```

Environment variables take precedence over the file.

## Where the data lives

Everything the app produces lives in the data folder (`/data` in the container, Docker volume
`biblioteca-data`):

```
/data
├── biblioteca.db        # SQLite database: books, metadata, reading positions
└── covers/              # generated covers (JPEG)
```

The book folders are **not** touched: no writes, no temporary files.

### Backup

With Docker:

```bash
# stop the container for a consistent copy of the database
docker compose stop
docker run --rm -v biblioteca_biblioteca-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/biblioteca-backup.tar.gz -C /data .
docker compose start
```

Without Docker, just copy the `DATA_DIR` folder (database + covers). To restore, put the folder
back and restart: the next scan finds the files again and keeps manual edits and reading
positions.

## Development

```
server/            Express + SQLite
  index.js         HTTP API and static file server
  config.js        environment variables and configuration file
  db.js            database schema and opening
  scanner.js       incremental scan, covers, per-file error handling
  folders.js       folder tree and 2x2 composite covers
  backfill.js      one-shot cleanup of rows written by older releases
  covers.js        covers: normalisation, text cards, SVG placeholders
  formats.js       supported formats, by file extension
  metadata/epub.js OPF, spine, chapters, resources inside the EPUB
  metadata/pdf.js  metadata and first-page rendering with pdf.js
  metadata/comic.js  CBR/CBZ archives: page list, pages, ComicInfo.xml
  metadata/djvu.js   DjVu metadata and pages, through DjVuLibre
  metadata/clean.js  deterministic title and author cleanup
  pdf-cover.js     spawns the worker that extracts PDF metadata and cover
  pdf-cover-worker.js  separate process: first page -> 600 px JPEG
  pages.js         client of the worker that opens comics and DjVu files
  pages-worker.js  separate process: metadata, covers and pages as pictures
public/            vanilla JS frontend (no bundler)
  app.js           routing, library, book page
  ui.js            icons, reader bars, full screen
  reader-pages.js  page reader: one page at a time, Pointer Events gestures
  source-pdf.js    its pages for PDFs (pdf.js)
  source-images.js its pages for comics and DjVu (pictures from the server)
  reader-epub.js   EPUB reader (isolated iframe)
tools/             helper scripts (pdf.js and font vendoring, sample library, tests)
.github/workflows/ Docker image build and publishing (see below)
sample-library/    two sample EPUBs, two PDFs, two comics and one DjVu
```

Useful commands:

```bash
npm start                      # start the app
node tools/make-samples.mjs    # regenerate the sample library (the DjVu one needs djvulibre-bin)
node tools/smoke-test.mjs      # check metadata parsing and cover rendering
node tools/clean-test.mjs      # check title and author cleanup
node tools/vendor.mjs          # copy pdf.js and the font into public/vendor (run by npm start)
```

### Docker image and CI

- **Pull requests**: the image is built on amd64 and arm64 (native runners), then the smoke
  tests run inside it and the container is checked to start, index the sample library and turn
  `healthy`. Nothing is published.
- **Push to `main`**: multi-arch build, published to Docker Hub as `latest` and `YYYY.MM`; the
  Docker Hub description is updated from this README.
- **`vX.Y.Z` tags**: also publish `X.Y.Z` and `X.Y`.
- **On the 1st of every month**: automatic rebuild on the latest `node:24-bookworm-slim` base,
  to pick up security fixes even without new commits.

The repository needs the `DOCKER_HUB_USERNAME` and `DOCKER_HUB_ACCESS_TOKEN` secrets.

## Known limitations

Online metadata enrichment (Open Library / Google Books), collections and tags, multi-user
accounts, annotations and full-text search inside the books are not implemented.

The EPUB reader does not run JavaScript embedded in books (sandboxed iframe): books that rely on
scripts for their layout may look less faithful, but text and images are shown correctly.

## Notes

- **No authentication.** Anyone who can reach the port can browse and download the books and
  edit their details. Use it on your LAN, or behind a reverse proxy with login (Authelia, basic
  auth, VPN…) if you expose it outside your home.
- **Built with help from Claude (Anthropic).** Review the configuration before relying on it.
  No warranty: the book folders are mounted read-only, but back up the data folder anyway.
- Book contents, covers and metadata belong to their respective authors and publishers: the app
  only reads files you already own.

## Support

⭐ Star • 🐛 Issue • 🔧 PR • ☕ <https://paypal.me/ErosNardi>

## License

MIT — see [LICENSE](LICENSE).
