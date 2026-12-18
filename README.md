# Biblioteca

Libreria self-hosted per EPUB e PDF: indicizza le cartelle che le indichi, mostra le copertine e
ti lascia leggere i libri direttamente nel browser. Gira in un solo container Docker con database
SQLite interno: nessun servizio esterno, nessuna chiamata di rete a runtime.

> **Stato:** progetto personale, in sviluppo. Funziona, ma non è testato su librerie e
> dispositivi diversi da quelli dell'autore. Issue e PR benvenute.

- Sorgenti: <https://github.com/Nardo86/Biblio>
- Immagine Docker: <https://hub.docker.com/r/nardo86/biblioteca> (`linux/amd64`, `linux/arm64`)

## Cosa fa

- **Scansione** ricorsiva delle cartelle di libreria (`LIBRARY_PATHS`), avviata all'avvio e
  ripetibile dal pulsante *Scansiona*. È incrementale: i file già indicizzati con stessa dimensione
  e data di modifica vengono saltati, quelli spariti dal disco vengono segnati come mancanti.
- **Metadati** da EPUB (titolo, autore, anno, lingua, descrizione, editore) e da PDF (dizionario
  Info e XMP). Se mancano, il titolo viene ricavato dal nome del file.
- **Copertine**: immagine di copertina dell'EPUB se presente, altrimenti la **sola prima pagina**
  del PDF a scala ridotta (600 px di larghezza) o la prima pagina di testo dell'EPUB resa come
  immagine. Chi non ha copertina riceve una card colorata deterministica con le iniziali. Tutto
  generato in locale; per i PDF metadati e copertina si ricavano in un processo separato, così una
  scansione da 30 MB non blocca il resto dell'app.
- **Pulizia di titoli e autori** durante la scansione, con regole deterministiche: autori
  invertiti ("Carroll, Lewis, 1832-1898" → "Lewis Carroll"), date di nascita e morte, suffissi
  tra parentesi, più autori, punteggiatura finale, titoli TUTTO MAIUSCOLO. Per la griglia c'è un
  titolo breve, senza il sottotitolo quando è lungo ("…; or, The whale" si taglia sempre). I valori
  originali restano visibili nella scheda del libro.
- **Navigazione per cartelle**: la home mostra le cartelle di ogni libreria con una copertina
  composta 2×2 e il numero di libri contenuti (anche nelle sottocartelle); dentro una cartella ci
  sono le sottocartelle, i suoi libri e il percorso cliccabile. L'albero si ricostruisce a ogni
  scansione e le copertine composte restano in cache, quindi aprire una pagina non riattraversa
  la libreria.
- **Libreria**: vista griglia o elenco di tutte le opere, ricerca su titolo e autore (sempre
  globale), filtri per autore e formato, ordinamento. Scheda libro con tutti i dati e modifica manuale di titolo/autore/anno/descrizione
  (le modifiche manuali non vengono mai sovrascritte dalle scansioni successive).
- **Lettore PDF** con pdf.js incluso nell'app (nessuna CDN): una pagina per volta, resa nel
  browser e liberata appena esci dalla pagina, così anche un PDF scansionato di centinaia di
  pagine resta leggero. Il file viene scaricato a pezzi (richieste HTTP a range), solo le parti
  che servono alla pagina aperta. Gesti con Pointer Events: pinch zoom (100%–1000%), pan a due dita, swipe
  per cambiare pagina, doppio tap che riapplica l'ultimo zoom usato centrandolo sul punto toccato.
  Frecce, rotella e barra dei pulsanti funzionano anche da desktop.
- **Lettore EPUB** servito dall'app con capitoli in iframe isolato, controllo dimensione testo e zoom.
  La posizione di lettura (pagina PDF + livello di zoom, capitolo+scroll EPUB) viene salvata e
  ripristinata alla riapertura; la home mostra "Continua a leggere".

## Avvio rapido con Docker

Con l'immagine pubblicata basta un `docker-compose.yml` come questo:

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
      - "/home/mario/Libri:/books:ro"   # la tua cartella di libri, in sola lettura
      - biblioteca-data:/data           # database e copertine generate
    restart: unless-stopped

volumes:
  biblioteca-data:
```

```bash
docker compose up -d
```

Poi apri <http://localhost:8080>: la prima scansione parte da sola.

Per provarla senza toccare i tuoi libri, clona il repository e usa il `docker-compose.yml`
incluso, che monta la libreria di esempio (`sample-library/`, quattro libri con copertine):

```bash
git clone https://github.com/Nardo86/Biblio.git && cd Biblio
docker compose up            # usa l'immagine pubblicata
docker compose up --build    # oppure la costruisce dai sorgenti
```

### Tag dell'immagine

| Tag | Contenuto |
|---|---|
| `latest` | ultima build da `main` |
| `YYYY.MM` | build mensile automatica (il 1° del mese, con la base Node/Debian aggiornata) |
| `X.Y.Z`, `X.Y` | release, da tag git `vX.Y.Z` |

### Usare le tue cartelle

Nel `docker-compose.yml` del repository cambia il lato sinistro del volume della libreria:

```yaml
volumes:
  - "/home/mario/Libri:/books:ro"
```

Per più cartelle, montale e separa i percorsi con i due punti:

```yaml
environment:
  LIBRARY_PATHS: "/books:/more-books"
volumes:
  - "/home/mario/Libri:/books:ro"
  - "/home/mario/AltriLibri:/more-books:ro"
```

Le cartelle sono montate **in sola lettura**: l'app non modifica mai i tuoi file.
La porta pubblicata si cambia con la variabile `BIBLIOTECA_PORT` (default `8080`).

### Avvio senza Docker

Serve Node.js 20 o più recente (l'immagine usa Node 24).

```bash
npm install
LIBRARY_PATHS="/percorso/libri:/altro/percorso" npm start
```

Apri <http://localhost:3000>. `DATA_DIR` (default `./data`) indica dove stanno database e copertine.

## Configurazione

| Variabile | Default | Significato |
|---|---|---|
| `LIBRARY_PATHS` | `./sample-library` | Cartelle da indicizzare, separate da `:` |
| `DATA_DIR` | `./data` (`/data` nel container) | Database SQLite e copertine generate |
| `PORT` | `3000` | Porta HTTP interna |
| `HOST` | `0.0.0.0` | Interfaccia di ascolto |
| `RESCAN_ON_START` | `true` | Scansione automatica all'avvio |
| `BIBLIOTECA_CONFIG` | `$DATA_DIR/config.json` | Percorso di un file di configurazione JSON |

File di configurazione opzionale (`data/config.json`), utile se non vuoi usare vari d'ambiente:

```json
{ "libraryPaths": ["/books", "/more-books"], "port": 3000 }
```

Le variabili d'ambiente hanno la precedenza sul file.

## Dove stanno i dati

Tutto ciò che l'app produce sta nella cartella dati (`/data` nel container, volume Docker
`biblioteca-data`):

```
/data
├── biblioteca.db        # database SQLite: libri, metadati, posizioni di lettura
└── covers/              # copertine generate (JPEG)
```

Le cartelle dei libri **non** vengono toccate: nessuna scrittura, nessun file temporaneo.

### Backup

Con Docker:

```bash
# ferma il container per una copia coerente del database
docker compose stop
docker run --rm -v biblioteca_biblioteca-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/biblioteca-backup.tar.gz -C /data .
docker compose start
```

Senza Docker basta copiare la cartella `DATA_DIR` (database + copertine). Per ripristinare,
rimetti la cartella al suo posto e riavvia: la scansione successiva ritrova i file e conserva
le modifiche manuali e le posizioni di lettura.

## Sviluppo

```
server/            Express + SQLite
  index.js         API HTTP e server dei file statici
  config.js        variabili d'ambiente e file di configurazione
  db.js            schema e apertura del database
  scanner.js       scansione incrementale, copertine, gestione errori per file
  folders.js       albero delle cartelle e copertine composte 2x2
  backfill.js      ripulisce una volta sola i record scritti da versioni precedenti
  covers.js        copertine: normalizzazione, card di testo, segnaposto SVG
  metadata/epub.js OPF, spine, capitoli, risorse interne all'EPUB
  metadata/pdf.js  metadati e rendering della prima pagina con pdf.js
  metadata/clean.js  pulizia deterministica di titoli e autori
  pdf-cover.js     lancia il worker che estrae metadati e copertina del PDF
  pdf-cover-worker.js  processo separato: prima pagina -> JPEG 600 px
public/            frontend vanilla JS (nessun bundler)
  app.js           routing, libreria, scheda libro
  reader-pdf.js    lettore PDF: una pagina per volta, gesti Pointer Events
  reader-epub.js   lettore EPUB (iframe isolato)
tools/             script di supporto (vendor pdf.js, libreria di esempio, test)
.github/workflows/ build e pubblicazione dell'immagine Docker (vedi sotto)
sample-library/    due EPUB e due PDF di esempio
```

Comandi utili:

```bash
npm start                      # avvia l'app
node tools/make-samples.mjs    # rigenera la libreria di esempio
node tools/smoke-test.mjs      # verifica parsing metadati e rendering copertine
node tools/clean-test.mjs      # verifica la pulizia di titoli e autori
node tools/vendor.mjs          # ricopia pdf.js in public/vendor (eseguito da npm start)
```

### Immagine Docker e CI

- **Pull request**: l'immagine viene costruita su amd64 e arm64 (runner nativi), poi dentro il
  container girano gli smoke test e si verifica che parta, indicizzi la libreria di esempio e
  risulti `healthy`. Non viene pubblicato nulla.
- **Push su `main`**: build multi-arch e pubblicazione su Docker Hub come `latest` e `YYYY.MM`;
  la descrizione su Docker Hub viene aggiornata da questo README.
- **Tag `vX.Y.Z`**: pubblica anche `X.Y.Z` e `X.Y`.
- **Ogni 1° del mese**: ricostruzione automatica con l'ultima base `node:24-bookworm-slim`, per
  avere le patch di sicurezza anche senza nuovi commit.

Il repository deve avere i secret `DOCKER_HUB_USERNAME` e `DOCKER_HUB_ACCESS_TOKEN`.

## Limiti noti

Arricchimento online delle schede (Open Library / Google Books), collezioni e tag, account
multiutente, annotazioni e ricerca full-text nel testo non sono implementati.

Il lettore EPUB non esegue JavaScript contenuto nei libri (iframe con sandbox): i libri che
dipendono da script per impaginare potrebbero risultare meno fedeli, ma i contenuti testuali
e le immagini vengono mostrati correttamente.

## Note

- **Nessuna autenticazione.** Chiunque raggiunga la porta può sfogliare e scaricare i libri e
  modificare le schede. Usala in LAN, oppure dietro un reverse proxy con login (Authelia, basic
  auth, VPN…) se la esponi fuori casa.
- **Realizzata con l'aiuto di Claude (Anthropic).** Controlla la configurazione prima di usarla
  sul serio. Nessuna garanzia: le cartelle dei libri sono montate in sola lettura, ma fai
  comunque un backup della cartella dati.
- Contenuti dei libri, copertine e metadati appartengono ai rispettivi autori ed editori:
  l'app serve solo a leggere file che possiedi già.

## Supporto

⭐ Star • 🐛 Issue • 🔧 PR • ☕ <https://paypal.me/ErosNardi>

## Licenza

MIT, vedi [LICENSE](LICENSE).
