# Anna's Archive API

> [!WARNING]
> Anna's Archive has closed permanently. Any copycat mirror that appears in its place may be unsafe.

A self-contained [Anna's Archive](https://annas-archive.org) search API and
fast-download proxy with a built-in web UI. It scrapes the search page into
JSON, fills in live download counts, and proxies fast-download requests.

Both endpoints need your Anna's Archive account secret key, which you supply per
request — searching requires it because Anna's Archive challenges anonymous
requests. Nothing is stored server-side.

Node 20+, no build step, no database.

```
┌──────────────────────────────────────────────────────────┐
│              Browser  —  public/index.html               │
│    search UI + settings panel  (vanilla JS, no build)    │
└──────────────────────────────────────────────────────────┘
                              │
                                 HTTP  ·  JSON
                              ▼
┌──────────────────────────────────────────────────────────┐
│                Express server  —  server.mjs             │
│                                                          │
│         api/search.js            api/download.js         │
│          validate + shape          key + proxy           │
│                                                          │
│      lib/annas.js  —  scrape core + download proxy       │
│        search · parseSearchResults · fastDownload        │
└──────────────────────────────────────────────────────────┘
                              │
                                 HTTPS  ·  signed-in session
                              ▼
┌──────────────────────────────────────────────────────────┐
│        Anna's Archive mirror   (annas-archive.gd)        │
│            /search   ·   /dyn/md5/inline_info            │
│               /dyn/api/fast_download.json                │
└──────────────────────────────────────────────────────────┘
```

## Why I built this

I do all of my reading on a Kobo running [KOReader](https://github.com/koreader/koreader), and getting books onto the device was always a hassle. Either I would go through the process of downloading a book, uploading to dropbox, and then moving the file to my KOReader library, or doing the same with a manual wired file transfer. Either way, I would always need a second device just to get a new book on my Kobo.

Anna's Archive exposes a download API, however this API only accepts an MD5 hash, and there is no public search api provided to easily access this hash. This project aims to bridge this gap. By scraping search page results into JSON and passing the MD5 hash to the existing download API, this project provides an all-in-one solution to searching and downloading books from Anna's Archive. A companion [KOReader plugin](https://github.com/bitesized/annasarchive.koplugin/) can be installed to allow for both searching and downloading directly from the reading device itself, removing the need for manual file transfers.

This project served as a very useful exercise in both development and learning about important security considerations:

* **Handling secrets** - A key requirement of the project is the passing of an account secret key to the download API. This key also serves as the login to the Anna's Archive website, and as such needs to be handled with care. An important part of this project was ensuring that the key doesn't persist anywhere server-side.
* **Browser-like UA** - In order to avoid bot detection/captcha that Anna's Archive employs, the scraper uses a realistic user agent header.
* **Reverse-engineering search results** - Anna's Archive doesn't expose a search API, so the search results need to be scraped from the rendered HTML from the search results page. The core of the JSONified search results is the MD5 hash that's taken from the URL of the linked books from the search page, as I determined it was the least likely to change. Once this is located the parser walks up levels to find the rest of the required information within the search result card. This per-card method prevents one malformed result from poisoning others.
* **Isolation of live download counts** - The live download counts for each search result do not appear in the raw HTML, instead they are fetched per result on the client side. As such they had to be isolated via the developer tools' network tab to identify the endpoint being hit.
* **Untrusted third-party content** - the search results are built from user-submitted data outside of my control. This means that a lot of the scraped data should be treated as untrusted. As such, all the scraped data is passed through an escaping function first, treating it as a potential XSS vector rather than assuming safe text.
* **Containerised deployment** - I explored and learned about both Docker and LXC deployment for this project, as my personal instance is hosted on a Proxmox server

### Legal and ethical considerations

Anna's Archive is a shadow library that indexes copyrighted materials. This tool automates requests against a public mirror that is specified by the user, and downloading any copyrighted materials requires an account secret key that is required to be provided by the user. I don't endorse or promote the use of this tool to access any material you don't have the legal right to access - it was built purely to overcome a personal issue in my reading setup.

## Quick start

```bash
npm install
npm run dev            # http://localhost:3000
PORT=4020 npm run dev  # if 3000 is taken
npm test               # offline tests, no network
npm run lint           # ESLint
```

Open the app, then **paste your Anna's Archive account secret key into ⚙ Settings
before searching** — it's the key from your account page, the same one that
authorises fast downloads. Searches without it fail (see
[Authentication](#get-apisearch)).

## Run with Docker

Builds on `node:24.22.1-alpine`, production dependencies only, runs as the non-root
`node` user under `tini` (so `docker stop` shuts it down promptly). A
`HEALTHCHECK` polls `/api/health`.

```bash
docker build -t annas-archive-api .
docker run --rm -p 3000:3000 annas-archive-api
```

`PORT` is `3000` inside the container — remap the host side to move it
(`-p 8080:3000`). Pass config with `-e`:

```bash
docker run --rm -p 3000:3000 \
  -e ANNAS_BASE_URL=https://annas-archive.gd \
  annas-archive-api
```

## Deploy to Proxmox (LXC)

`deploy/` holds two scripts that create and destroy an unprivileged LXC running
the app as a systemd service. No secrets, no hard-coded addresses — auth is via
your SSH agent and every setting has a flag.

You need SSH access to the Proxmox node with your key loaded (`ssh-add -l`) and
a host alias in `~/.ssh/config` (default: `proxmox`). The newest
`debian-13-standard` template on the node is used, and downloaded with `pveam`
if there isn't one.

```bash
./deploy/deploy-lxc.sh                                    # create and start
./deploy/deploy-lxc.sh --port 9000 --memory 1024          # override defaults
./deploy/deploy-lxc.sh --update                           # ship a new version
./deploy/deploy-lxc.sh --help                             # all flags
./deploy/undeploy-lxc.sh                                  # stop and destroy
```

Deploy picks a free VMID, creates a Debian 13 container on DHCP, installs Node
24 from NodeSource and the app, registers the service, smoke-tests
`/api/health`, and prints the container's IP. Flags: `--host`, `--vmid`,
`--hostname`, `--template`, `--storage`, `--disk`, `--cores`, `--memory`,
`--swap`, `--bridge`, `--mac`, `--port`, `--base-url`, `--timezone`, `--tags`.

Only **committed** files are deployed (`git archive HEAD`); the script warns if
the working tree is dirty.

The service runs as a `DynamicUser` with no capabilities, a read-only
filesystem (`ProtectSystem=strict`) and no home directory. Its settings live in
`/etc/annas-archive-api.env` inside the container — edit that file and run
`systemctl restart annas-archive-api` to change one.

**Updating.** `--update` redeploys HEAD into the existing container (found by
`--vmid` or `--hostname`): it builds the new version beside the old one, runs
`npm ci`, swaps them, restarts, and smoke-tests. A failed install leaves the
running version untouched, and the env file is never overwritten. No need to
undeploy first.

Undeploy finds the container by hostname, shows what it will remove, and asks
before destroying it. `--vmid` targets a specific one, `--yes` skips the prompt.

**Keeping a fixed IP.** Proxmox generates a new MAC per container, so a
redeploy breaks any DHCP reservation. Pass the old MAC back in:

```bash
./deploy/deploy-lxc.sh --mac <container-mac>   # from /etc/pve/lxc/<vmid>.conf
```

---

## API

Three `GET` endpoints, all returning JSON — errors included, as
`{ "error": "...", "code"?: "..." }`. `server.mjs` serves `public/` and mounts
each file in `api/` as a handler; the handlers are framework-agnostic
(`req.query` in, `res.status().json()` out) and all real logic lives in
`lib/annas.js`.

### `GET /api/search`

**Authentication** — required in practice. Anna's Archive puts unauthenticated
`/search` requests behind a DDoS-Guard JavaScript challenge that an HTTP client
can't solve. The server will still attempt an anonymous search, so this header is
technically optional and would start working again if the upstream stopped
challenging — but today a call without it returns `401`. A signed-in session
skips the check, and the key is the same one `/api/download` uses:

```
Authorization: Bearer <your-account-secret-key>
```

The server trades it for a session cookie via `POST /account/` and caches only
that cookie in memory, keyed by a hash of the key. The key itself is never
stored, and an expired session triggers one silent re-login.

**Query parameters**

| Param       | Type    | Default | Notes |
| ----------- | ------- | ------- | ----- |
| `query`     | string  | —       | **Required.** Title, author, ISBN, DOI, or MD5. |
| `limit`     | integer | `20`    | Clamped to `1`–`50`. |
| `page`      | integer | `1`     | Upstream results page, clamped to `1`–`100`. |
| `downloads` | string  | `true`  | `false` skips download-count lookups (faster). |
| `tld`       | string  | —       | Mirror TLD, e.g. `gd`, `pk`, `gl`. See [Mirrors](#mirrors). |

**Response `200`**

```json
{
  "query": "clean code",
  "page": 1,
  "count": 2,
  "results": [
    {
      "title": "Clean Code: A Handbook of Agile Software Craftsmanship",
      "author": "Robert C. Martin",
      "format": "pdf",
      "year": "2008",
      "language": "English [en]",
      "size": "3.6MB",
      "publisher": "Prentice Hall",
      "downloads": 15432,
      "cover_url": "https://covers.z-lib.sk/covers400/.../cover.jpg",
      "url": "https://annas-archive.gd/md5/abc123...",
      "md5": "abc123..."
    }
  ]
}
```

| Field       | Type           | Notes |
| ----------- | -------------- | ----- |
| `title`     | string         | Whitespace-normalised. |
| `author`    | string         | Empty if the card has no author. |
| `format`    | string \| null | Lowercased: `pdf`, `epub`, `mobi`, `djvu`, … |
| `year`      | string \| null | Publication year from the metadata line. |
| `language`  | string \| null | As shown upstream, e.g. `English [en]`. |
| `size`      | string \| null | File size, e.g. `3.6MB`. |
| `publisher` | string \| null | Publisher line, often with edition and year. |
| `downloads` | number \| null | `null` if not fetched or the lookup failed. |
| `cover_url` | string \| null | Absolute URL, `null` when there's no cover. |
| `url`       | string         | Anna's Archive detail page. |
| `md5`       | string         | File hash — the identifier `/api/download` takes. |

**Errors**

| Status | Condition |
| ------ | --------- |
| `400`  | `query` missing, empty or over 256 characters; or `tld` not on the allowlist (`code: "UNKNOWN_MIRROR"`). |
| `401`  | Upstream served a bot check (`code: "CHALLENGE"`), or the key was rejected (`code: "BAD_KEY"`). |
| `429`  | Rate limit hit — see `RATE_LIMIT_PER_MINUTE`. Comes with `Retry-After`. |
| `502`  | Upstream unreachable or returned a non-OK status. |
| `500`  | Anything else (`"Internal server error"`; details go to the server log). |

```bash
curl 'http://localhost:3000/api/search?query=clean%20code&limit=10' \
  -H 'Authorization: Bearer YOUR_KEY'
```

### `GET /api/download`

Resolves an MD5 into a time-limited download URL by proxying Anna's Archive's
`fast_download.json` with your account secret key.

**Authentication** — required, per request, never persisted server-side:

```
Authorization: Bearer <your-account-secret-key>
```

There's no environment-variable fallback, so an unauthenticated request can't
spend the operator's key.

**Query parameters**

| Param | Type   | Notes |
| ----- | ------ | ----- |
| `md5` | string | **Required.** The 32-character hex hash from a search result. |
| `tld` | string | Mirror TLD. See [Mirrors](#mirrors) — your key is sent to this host. |

**Response `200`** passes the upstream JSON straight through, including
`download_url`. A response without an `http(s)` `download_url` becomes a
`502`.

**Errors**

| Status    | Condition |
| --------- | --------- |
| `400`     | `md5` missing or not 32 hex characters; or `tld` not on the allowlist. |
| `401`     | No key in the header. |
| `429`     | Rate limit hit. |
| `4xx/5xx` | Upstream error, status and message passed through (`502` if none). |

```bash
curl 'http://localhost:3000/api/download?md5=abc123...' \
  -H 'Authorization: Bearer YOUR_KEY'
```

### `GET /api/health`

Liveness check for Docker's `HEALTHCHECK` and the deploy smoke test. No key,
not rate-limited. Returns `{ "ok": true }` whenever the server is up.

`?upstream=1` also sends a `HEAD` to the default mirror and adds its state —
opt-in, so a frequent healthcheck doesn't become a stream of requests to Anna's
Archive:

```json
{
  "ok": true,
  "upstream": { "url": "https://annas-archive.gd", "status": "ok", "http_status": 200 }
}
```

`status` is `ok`, `challenged` (reachable but behind the bot check — searches
with a key still work) or `unreachable` (with an `error` message).

---

## Mirrors

Anna's Archive runs the same site across several TLDs. Set one globally with
`ANNAS_BASE_URL`, per request with `tld`, or in the UI's Settings panel. `tld`
swaps the final label of `ANNAS_BASE_URL`'s host, so `gd` → `annas-archive.gd`.
A leading dot is fine.

Only TLDs on an allowlist are accepted — `gd`, `pk` and `gl` by
default, plus whatever `ANNAS_BASE_URL` itself uses. Anything else is a `400`
(`code: "UNKNOWN_MIRROR"`) rather than a silent fallback, so a typo can't send
your key somewhere unexpected and a value like `local` can't point the server
at a host on your own network. Change the list with `ANNAS_ALLOWED_TLDS`.

> [!WARNING]
> **Your account secret key is sent to whichever mirror you select**, as a `key=`
> query parameter on the upstream URL. A mistyped, outdated, or squatted domain
> receives it in full and logs it.
>
> Anna's Archive rotates its domains, and retired ones get re-registered by
> third parties — `annas-archive.li`, a former mirror, now resolves to a
> domain-parking page. Check the current list on the
> [Anna's Archive Wikipedia page](https://en.wikipedia.org/wiki/Anna%27s_Archive)
> before changing mirrors, and rotate your key if you've sent it somewhere
> unintended.

## Configuration

| Variable                | Default                    | Purpose |
| ----------------------- | -------------------------- | ------- |
| `PORT`                  | `3000`                     | Server port. |
| `ANNAS_BASE_URL`        | `https://annas-archive.gd` | Default mirror — see the warning above. Must be `https://`; the server refuses to start otherwise. |
| `ANNAS_ALLOWED_TLDS`    | `gd,pk,gl`                 | Comma-separated mirror TLDs a request may pick with `tld`. |
| `RATE_LIMIT_PER_MINUTE` | `60`                       | Requests per client IP per minute to `/api/search` and `/api/download`. `0` disables it. |
| `TRUST_PROXY`           | unset                      | Express `trust proxy` setting — a hop count (`1`), `loopback`, or an address list. Set it behind a reverse proxy so the rate limit sees real client IPs. |

Every upstream request sends a browser-like `User-Agent` and times out after
30s. Download-count lookups get 5s each and 10s overall; a slow one leaves
`downloads: null`.

### Running behind a reverse proxy

The server speaks plain HTTP. Anywhere other than `localhost`, put it behind a
TLS-terminating proxy (Caddy, nginx, Traefik) — the account secret key travels
in the `Authorization` header of every request, so it must not cross a network
in cleartext. Set `TRUST_PROXY=1` (or the proxy's address) so rate limiting
works per client rather than lumping everyone under the proxy's IP. A minimal
Caddyfile:

```
books.example.com {
    reverse_proxy localhost:3000
}
```

---

## The scraping core — `lib/annas.js`

Importable directly if you want the logic without the server.

- **`parseSearchResults(html, baseUrl?)`** — pure function, no network. Anchors
  on each title link (`a.js-vim-focus[href^='/md5/']`), walks up to the result
  card, and pulls the author, cover, and `language · FORMAT · size · year` line.
  This is what the tests exercise.

- **`search(query, { limit, page, includeDownloads, tld, key })`** — fetches, parses,
  trims to `limit`, then fans out to `/dyn/md5/inline_info/<md5>` for download
  counts, which aren't in the static HTML. Concurrency is capped at 10 out of
  politeness, and a failed count leaves `downloads: null` rather than sinking
  the response. Without `key` the upstream answers with a challenge and an
  `AnnasArchiveError` carrying `code: "CHALLENGE"`.

- **`fastDownload(md5, key, { tld })`** — proxies one
  `/dyn/api/fast_download.json` request and returns the upstream JSON.

- **`resolveBaseUrl(tld)`** — maps a TLD onto the base URL by swapping the
  host's final label, throwing a `400` for TLDs off the allowlist. Both
  `search` and `fastDownload` use it.

- **`checkUpstream()`** — the `HEAD` probe behind `/api/health?upstream=1`.
  Never throws.

Unreachable or unparseable upstreams throw `AnnasArchiveError`.

## Front end

One static page, `public/index.html` — inline CSS and vanilla JS, no build step.

- Search bar with a results-count selector (10/20/30/50) wired to `limit`;
  changing it re-runs the search. **Load more** fetches the next `page` and
  drops duplicates.
- File-type filter and sort controls (relevance, most downloaded, title,
  author, file type). Both work on the results already fetched — Anna's Archive
  only offers its own ordering upstream, and download counts aren't in the
  search HTML at all. The filter is rebuilt from each search's results, so it
  only lists types that would actually match.
- Results as a grid of cards: cover (📖 placeholder when missing), title,
  author, colour-coded format badge, year, language, size and download count
  (`15.4k`). PDF, EPUB, DJVU and MOBI each have their own badge colour; every
  other type shares one. The cover and title link to the detail page.
- A **Download** button per card calls `/api/download` and opens the resolved
  URL in a new tab, with inline error states. The tab is opened on click so
  popup blockers allow it, and only `http(s)` URLs are followed.
- A **⚙ Settings** panel holding the account secret key (with a Show/Hide
  toggle; Enter saves) and the mirror. The key lives in `localStorage`
  (`annasDownloadKey`) and is sent as a `Bearer` token on both search and
  download requests.
- The last search is kept in `sessionStorage`, so a reload restores it.
- Follows the system light/dark preference.

Every scraped string is HTML-escaped before it reaches the DOM — search results
are user-submitted data and treated as an XSS vector. As a second layer the
server sends a strict Content-Security-Policy: the page's single inline script
is allowed by hash, and there are no inline event handlers.

## Project layout

```
api/
  search.js        /api/search — validation + JSON shaping
  download.js      /api/download — key extraction + proxy
  health.js        /api/health — liveness, optional upstream probe
  bearer.js        Shared Authorization: Bearer parsing
  errors.js        Shared error → JSON response mapping
lib/
  annas.js         Scrape + download core, session handling
  http.js          Express middleware (rate limit, security headers/CSP)
public/
  index.html       The entire front end
test/
  parse.test.mjs     Offline parser tests
  annas.test.mjs     Login, sessions, mirrors, fastDownload (stubbed fetch)
  handlers.test.mjs  Handler validation and error shaping
  http.test.mjs      Middleware
  fixtures/          Saved search-page HTML
deploy/
  deploy-lxc.sh    Create a Proxmox LXC, run the app as a systemd service
  undeploy-lxc.sh  Stop and destroy it
server.mjs         Express server
Dockerfile         node:24.22.1-alpine, non-root, prod deps
.dockerignore      Keeps the build context lean
eslint.config.js   npm run lint
.github/workflows/ci.yml  Lint, tests and npm audit on Node 20/22/24
```
