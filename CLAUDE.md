# annas-archive-api

Self-contained Anna's Archive search UI + fast-download proxy. Node 20+, no build step.

## Commands

```bash
npm run dev          # Express server at http://localhost:3000
npm test             # Offline parser tests (no network needed)
PORT=4020 npm run dev  # Use a different port
```

## Architecture

```
lib/annas.js          Core: parseSearchResults, search, fastDownload, checkUpstream
lib/http.js           Express-only middleware (rate limit, CSP) — kept out of api/
api/search.js         Thin handler — validation + JSON shaping only
api/download.js       Thin handler — key extraction + proxy only
api/health.js         Liveness; `?upstream=1` adds a mirror probe
api/bearer.js         Shared `Authorization: Bearer` parsing for both handlers
api/errors.js         Shared AnnasArchiveError → JSON `{error, code}` mapping
public/index.html     Entire frontend (HTML + CSS + vanilla JS, no build)
server.mjs            Express server wiring (static + api/ routes)
test/parse.test.mjs   Parser tests using saved fixture HTML
test/*.test.mjs       Login/session, handler and middleware tests (stubbed fetch)
```

`npm run lint` runs ESLint; CI (`.github/workflows/ci.yml`) runs lint, tests and
`npm audit --omit=dev` on Node 20/22/24.

The handlers in `api/` must stay framework-agnostic (`req.query` in, `res.status().json()` out). All real logic belongs in `lib/annas.js`.

## Non-obvious constraints

**User-Agent is required.** Every upstream request must send a browser-like UA or DDoS-Guard returns a challenge page instead of HTML.

**Mirror TLDs are allowlisted.** The key is posted to whichever mirror a request names, so `resolveBaseUrl` rejects TLDs not on `ANNAS_ALLOWED_TLDS` with a 400 — never fall back silently. `ANNAS_BASE_URL` must be https.

**Searches must be signed in.** Anna's Archive pushes *unauthenticated* requests for
`/search` and `/md5/` through a DDoS-Guard JS challenge that `fetch` cannot solve —
a headless browser can't either (only headful passes). A signed-in session skips the
check entirely, so `search()` takes a `key` and trades it for a session cookie via
`POST /account/`. The `/dyn/*` JSON endpoints (`inline_info`, `fast_download.json`)
are **not** gated, so downloads work without any of this.

**A challenge is not always a 403.** An expired session gets a 302 to the same path
with `check=1`, which loops until `fetch` throws "redirect count exceeded". That is
why `search()` drives redirects manually (`redirect: "manual"`) instead of following
them — see `isChallenge()`.

**Concurrency cap on inline_info.** The `DOWNLOAD_CONCURRENCY = 10` limit in `lib/annas.js` is a politeness cap — do not raise it significantly.

**Download key never touches disk.** The key is passed per-request via `Authorization: Bearer` and stored only in the browser's `localStorage`. The server must never log or persist it. The same key is the account secret key used to log in; the in-memory `sessions` cache in `lib/annas.js` stores only the *derived* session cookie, under a sha256 of the key — never the key itself.

**Frontend has no build step.** `public/index.html` is a single file with inline CSS and JS. Do not introduce a bundler. The CSP allows its script by sha256 hash, so keep exactly one inline `<script>` block and never add inline event handlers (`onclick=` etc.) or `javascript:` URLs — use `addEventListener`.

## Environment variables

| Variable             | Default                    | Purpose                                   |
| -------------------- | -------------------------- | ----------------------------------------- |
| `PORT`               | `3000`                     | Dev server port                           |
| `ANNAS_BASE_URL`     | `https://annas-archive.gd` | Upstream mirror                           |
| `ANNAS_ALLOWED_TLDS` | `gd,pk,gl`                 | Mirror TLDs a request may select          |
| `RATE_LIMIT_PER_MINUTE` | `60`                    | Per-IP limit on search/download; 0 = off  |
| `TRUST_PROXY`        | unset                      | Express `trust proxy` (behind a proxy)    |

## Tests

Tests are offline — they parse `test/fixtures/search_test-search.html`. If Anna's Archive changes their HTML structure, update the fixture and the expected values in `parse.test.mjs` together. Do not add network-dependent tests.
