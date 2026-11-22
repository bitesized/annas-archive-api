/**
 * Anna's Archive search + download core.
 *
 * Ports the original Python service (parser.py + client.py) to JavaScript:
 *  - parseSearchResults: scrape the static search HTML into result objects.
 *  - search: fetch the search page, parse it, and fan out concurrent
 *    download-count lookups (those counts are loaded client-side by the real
 *    site from /dyn/md5/inline_info/<md5>, not present in the search HTML).
 *  - fastDownload: proxy a fast-download request using the caller's key.
 */

import { createHash } from "node:crypto";

import { load } from "cheerio";

export const BASE_URL = checkBaseUrl(
  process.env.ANNAS_BASE_URL || "https://annas-archive.gd"
);

// The account key is posted to whichever mirror a request names, so only TLDs
// on this list are accepted. An open pattern let values such as `local` or
// `lan` resolve to hosts on the operator's own network. The default mirror's
// own TLD is always allowed.
const ALLOWED_TLDS = new Set(
  (process.env.ANNAS_ALLOWED_TLDS || "gd,gs,se,pk,gl")
    .split(",")
    .map((t) => t.trim().replace(/^\.+/, "").toLowerCase())
    .filter(Boolean)
    .concat(new URL(BASE_URL).hostname.split(".").pop())
);

/**
 * The key travels in the login form and in the fast-download query string, so
 * a plain-http base URL would send it in cleartext. Refuse to start instead.
 */
function checkBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ANNAS_BASE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(
      `ANNAS_BASE_URL must use https:// — the account key would otherwise be ` +
        `sent in cleartext (got ${url.protocol}//${url.host}).`
    );
  }
  return url.origin;
}

/**
 * Resolve the upstream base URL for a given TLD. Anna's Archive runs the same
 * site across several mirrors that differ only in TLD (.gd, .gs, .se, …), so a
 * caller can pass `tld: "gs"` to target https://annas-archive.gs. The base
 * host (everything but the final label) is taken from BASE_URL so an overridden
 * ANNAS_BASE_URL still works.
 *
 * A TLD that isn't on ANNAS_ALLOWED_TLDS throws a 400 rather than falling back
 * to the default: a user who typed a bad mirror should find out, not be
 * silently sent somewhere else.
 */
export function resolveBaseUrl(tld) {
  if (!tld) return BASE_URL;
  const safe = String(tld).trim().replace(/^\.+/, "").toLowerCase();
  if (!safe) return BASE_URL;
  if (!/^[a-z]{2,}$/.test(safe) || !ALLOWED_TLDS.has(safe)) {
    const err = new AnnasArchiveError(
      `Unknown mirror ".${safe.slice(0, 20)}". Allowed: ` +
        [...ALLOWED_TLDS].map((t) => `.${t}`).join(", ")
    );
    err.status = 400;
    err.code = "UNKNOWN_MIRROR";
    throw err;
  }
  const url = new URL(BASE_URL);
  url.hostname = url.hostname.replace(/\.[^.]+$/, `.${safe}`);
  return url.origin;
}

// A browser-like UA keeps DDoS-Guard from serving us a challenge page.
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

// Cap on simultaneous inline_info requests so we stay polite to the origin.
const DOWNLOAD_CONCURRENCY = 10;

const REQUEST_TIMEOUT_MS = 30_000;

// Download counts are a nice-to-have, so they get a much shorter leash than
// the search itself: each lookup has its own timeout, and once the overall
// deadline passes the remaining counts are left as null. With the full 30s
// timeout a slow upstream could hold a 50-result search open for minutes.
const COUNT_TIMEOUT_MS = 5_000;
const COUNTS_DEADLINE_MS = 10_000;

// Anna's Archive pushes unauthenticated requests for /search and /md5/ through a
// DDoS-Guard JS challenge that a plain fetch cannot solve; a signed-in session
// skips it. We trade the account secret key (the same key /api/download uses)
// for a session cookie and cache only that cookie, keyed by a hash of the key —
// the key itself is never retained. The TTL is an optimisation; expiry is really
// handled by re-logging in when a challenge is detected.
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_REDIRECTS = 5;

// Each distinct key adds an entry, and anyone who can reach the server can send
// random keys, so the cache is capped and the oldest entry goes first.
const MAX_SESSIONS = 100;

// A rejected key is remembered briefly so the server can't be used as a free
// relay for guessing account keys against the upstream login.
const FAILED_LOGIN_TTL_MS = 60_000;

/**
 * sha256(key + mirror) -> { promise, at, ttl }, where `promise` resolves to the
 * session cookie or rejects with the login error. Holding the promise rather
 * than the cookie lets concurrent first searches share one login. In-memory
 * only, never persisted.
 */
const sessions = new Map();

/** Raised when the upstream site cannot be reached or parsed. */
export class AnnasArchiveError extends Error {
  constructor(message) {
    super(message);
    this.name = "AnnasArchiveError";
  }
}

function clean(text) {
  return text.replace(/\s+/g, " ").trim();
}

const SIZE_RE = /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB)$/i;
const YEAR_RE = /^\d{4}$/;
const LANGUAGE_RE = /\[[a-z]{2,3}(?:-[a-z0-9]+)?\]/i;

/**
 * A format is a short token that starts with a letter. Digits are allowed after
 * the first character so alphanumeric extensions (fb2, azw3, mp3) are
 * recognised, but the token must *start* with a letter — that is what keeps
 * the year ("2014") and the size ("0.4MB") from matching. Language segments
 * ("English [en]") are skipped.
 */
function asFormat(seg) {
  if (seg.includes("[")) return null;
  const token = seg.toLowerCase();
  const stripped = token.replace(/-/g, "");
  return stripped && /^\p{L}[\p{L}\d]*$/u.test(stripped) && token.length <= 6
    ? token
    : null;
}

/**
 * Split the metadata line, e.g.
 *   "English [en] · EPUB · 0.4MB · 2014 · 📕 Book (fiction) · 🚀/lgli/..."
 * into its fields. Segments are recognised by shape rather than position so an
 * extra leading field doesn't break it.
 *
 * The format is taken from the segment just before the size when that looks
 * like one, because a short language name without its "[xx]" code ("Dutch",
 * "Latin") also passes the format test. Scanning every segment is only the
 * fallback.
 */
function parseMeta(metaText) {
  const segs = metaText.split("·").map((s) => s.trim());
  const sizeAt = segs.findIndex((s) => SIZE_RE.test(s));
  let format = sizeAt > 0 ? asFormat(segs[sizeAt - 1]) : null;
  if (!format) {
    for (const seg of segs) {
      if ((format = asFormat(seg))) break;
    }
  }
  return {
    language: segs.find((s) => LANGUAGE_RE.test(s)) || null,
    format,
    size: sizeAt >= 0 ? segs[sizeAt].replace(/\s+/g, "") : null,
    year: segs.find((s) => YEAR_RE.test(s)) || null,
  };
}

/**
 * Fallback: locate the metadata line by its emoji/middot signature. Only leaf
 * divs are considered, and the first one in document order wins.
 */
function findMetaDiv($, card) {
  let found = null;
  card.find("div").each((_, el) => {
    if (found) return;
    const div = $(el);
    const text = div.text();
    const hasSignature =
      text.includes("📕") ||
      text.includes("📘") ||
      text.includes("📗") ||
      text.includes("GB") ||
      text.includes("MB") ||
      text.includes("KB");
    if (text.includes("·") && hasSignature && div.find("div").length === 0) {
      found = div;
    }
  });
  return found;
}

/** Extract all search results from a search page's HTML. */
export function parseSearchResults(html, baseUrl = BASE_URL) {
  const $ = load(html);
  const base = baseUrl.replace(/\/$/, "");
  const results = [];

  // Each result's title is an anchor carrying the `js-vim-focus` class and
  // pointing at /md5/<hash> — the most stable anchor on the card.
  $("a.js-vim-focus[href^='/md5/']").each((_, el) => {
    const titleLink = $(el);
    const href = titleLink.attr("href") || "";
    const md5 = href.split("/").pop();
    // Drop anything that isn't a real 32-hex md5 — the value is mirror-controlled
    // and flows into a JS-string sink in the frontend download button.
    if (!/^[a-f0-9]{32}$/.test(md5)) return;
    const title = clean(titleLink.text());

    // Walk up to the result card so author/meta lookups stay scoped to it. If
    // the upstream HTML changes and the marker is never found, fall back to
    // the title link itself rather than a container that holds other cards —
    // that way a missing marker leaves author/cover_url empty instead of
    // bleeding another result's fields into this one.
    let card = titleLink;
    let foundCard = false;
    for (let i = 0; i < 6; i++) {
      const parent = card.parent();
      if (parent.length === 0) break;
      card = parent;
      if (card.hasClass("flex") && card.hasClass("pt-3")) {
        foundCard = true;
        break;
      }
    }
    if (!foundCard) card = titleLink;

    // Author and publisher: the anchors whose icons are `mdi--user-edit` and
    // `mdi--company`.
    const iconLinkText = (icon) => {
      const span = card.find(`span[class*='icon-[mdi--${icon}]']`).first();
      const link = span.length ? span.closest("a") : span;
      return link.length ? clean(link.text()) : "";
    };
    const author = iconLinkText("user-edit");
    const publisher = iconLinkText("company") || null;

    // Cover image inside the cover thumbnail div (some results have none).
    let coverUrl = null;
    const coverImg = card
      .find("div[id^='list_cover_aarecord_id__'] img")
      .first();
    if (coverImg.length) {
      const src = coverImg.attr("src");
      if (src) {
        // Resolve against base rather than string-concatenating so a
        // protocol-relative URL ("//host/x.jpg") picks up base's scheme
        // instead of being glued on as a path.
        try {
          const resolved = new URL(src, base + "/").href;
          coverUrl = /^https?:/.test(resolved) ? resolved : null;
        } catch {
          coverUrl = null;
        }
      }
    }

    // Metadata line (language · FORMAT · size · year · type · sources).
    let metaDiv = card
      .find("div.font-semibold.text-sm")
      .filter((__, d) => ($(d).attr("class") || "").includes("leading-[1.2]"))
      .first();
    if (!metaDiv.length) metaDiv = findMetaDiv($, card);
    const meta =
      metaDiv && metaDiv.length
        ? parseMeta(metaDiv.text())
        : { language: null, format: null, size: null, year: null };

    results.push({
      title,
      author,
      format: meta.format,
      year: meta.year,
      language: meta.language,
      size: meta.size,
      publisher,
      downloads: null,
      cover_url: coverUrl,
      url: `${base}/md5/${md5}`,
      md5,
    });
  });

  return results;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

function sessionId(key, baseUrl) {
  return createHash("sha256").update(`${key}\n${baseUrl}`).digest("hex");
}

/**
 * Read Set-Cookie as a list. `getSetCookie()` needs a newer undici than our
 * Node 18 floor guarantees, so fall back to splitting the joined header — only
 * before a `name=` so a comma inside an Expires date doesn't split a cookie.
 */
export function readSetCookies(resp) {
  if (typeof resp.headers.getSetCookie === "function") {
    return resp.headers.getSetCookie();
  }
  const raw = resp.headers.get("set-cookie");
  return raw ? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

/**
 * Exchange the account secret key for a session cookie. Anna's Archive
 * authenticates with a single form field (`key`) on POST /account/ and replies
 * with an `aa_account_id2` cookie; anything starting `aa_` is session state.
 */
export async function login(baseUrl, key) {
  let resp;
  try {
    resp = await fetchWithTimeout(`${baseUrl}/account/`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ key }).toString(),
      redirect: "manual",
    });
  } catch (err) {
    throw new AnnasArchiveError(`Failed to reach Anna's Archive: ${err.message}`);
  }

  // A bot check on the login POST itself also comes back with no cookie —
  // report it as a challenge, not a rejected key.
  if (isChallenge(resp)) throw challengeError();

  const cookie = readSetCookies(resp)
    .map((c) => c.split(";")[0].trim())
    .filter((c) => c.startsWith("aa_") && c.includes("="))
    .join("; ");

  if (!cookie) {
    // A bad key still returns 200 with the login form, just no session cookie.
    const err = new AnnasArchiveError(
      "Anna's Archive rejected the account secret key — check it in Settings."
    );
    err.code = "BAD_KEY";
    err.status = 401;
    throw err;
  }
  return cookie;
}

/** Cached login. `force` discards a stale entry after a challenge. */
async function ensureSession(baseUrl, key, force = false) {
  const id = sessionId(key, baseUrl);
  const hit = sessions.get(id);
  if (hit && !force && Date.now() - hit.at < hit.ttl) return hit.promise;
  sessions.delete(id);

  const entry = { promise: login(baseUrl, key), at: Date.now(), ttl: SESSION_TTL_MS };
  sessions.set(id, entry);
  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
  }

  try {
    return await entry.promise;
  } catch (err) {
    if (sessions.get(id) === entry) {
      // Keep a rejected key's failure around for a short while; anything else
      // (network error, challenge) is worth retrying on the next request.
      if (err.code === "BAD_KEY") {
        entry.at = Date.now();
        entry.ttl = FAILED_LOGIN_TTL_MS;
      } else {
        sessions.delete(id);
      }
    }
    throw err;
  }
}

/**
 * A challenge shows up two ways: a 403 straight from DDoS-Guard, or a redirect
 * to the same path with `check=1`. The latter is what an expired session gets,
 * and following it loops until fetch dies with "redirect count exceeded" — so
 * we drive redirects manually and name the condition instead.
 */
export function isChallenge(resp) {
  if (resp.status === 403 && /ddos-guard/i.test(resp.headers.get("server") || "")) {
    return true;
  }
  const loc = resp.headers.get("location") || "";
  return resp.status >= 300 && resp.status < 400 && /[?&]check=1/.test(loc);
}

function challengeError() {
  const err = new AnnasArchiveError(
    "Anna's Archive served a bot check instead of results. Add your account secret " +
      "key in Settings — signed-in searches skip the check."
  );
  err.code = "CHALLENGE";
  err.status = 401;
  return err;
}

/** Follow redirects by hand so a `check=1` hop is reported, not followed. */
async function fetchFollowing(url, options) {
  const origin = new URL(url).origin;
  let current = new URL(url);
  const headers = { ...options.headers };
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.origin !== origin) delete headers.Cookie;
    const resp = await fetchWithTimeout(current, { ...options, headers, redirect: "manual" });
    if (isChallenge(resp)) throw challengeError();
    if (resp.status < 300 || resp.status >= 400) return resp;
    const loc = resp.headers.get("location");
    if (!loc) return resp;
    current = new URL(loc, current);
  }
  throw new AnnasArchiveError("Too many redirects from Anna's Archive.");
}

/**
 * Populate result.downloads from the inline_info endpoint. Failures are
 * swallowed and leave downloads as null so one bad lookup never sinks the
 * whole response. Nothing is started once `deadline` (ms since epoch) has
 * passed, and no lookup is allowed to run past it.
 */
async function fetchDownloads(result, baseUrl, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  try {
    const resp = await fetchWithTimeout(
      `${baseUrl}/dyn/md5/inline_info/${result.md5}`,
      { headers: { ...HEADERS, Accept: "text/css" } },
      Math.min(COUNT_TIMEOUT_MS, remaining)
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const n = parseInt(data?.downloads_total, 10);
    result.downloads = Number.isNaN(n) ? null : n;
  } catch {
    result.downloads = null;
  }
}

/** Run `worker` over `items` with at most `limit` in flight at once. */
async function withConcurrency(items, limit, worker) {
  const queue = items.slice();
  const runners = Array.from(
    { length: Math.min(limit, queue.length) },
    async () => {
      while (queue.length) await worker(queue.shift());
    }
  );
  await Promise.all(runners);
}

/**
 * Fetch one search page's HTML, signed in when a key is given. `force` skips
 * the session cache so a stale cookie can be replaced.
 */
async function fetchSearchPage(url, baseUrl, key, force = false) {
  const headers = { ...HEADERS };
  if (key) headers.Cookie = await ensureSession(baseUrl, key, force);

  let resp;
  try {
    resp = await fetchFollowing(url, { headers });
  } catch (err) {
    if (err instanceof AnnasArchiveError) throw err;
    throw new AnnasArchiveError(`Failed to reach Anna's Archive: ${err.message}`);
  }
  if (!resp.ok) {
    throw new AnnasArchiveError(`Failed to reach Anna's Archive: HTTP ${resp.status}`);
  }
  return resp.text();
}

/**
 * Search Anna's Archive and return up to `limit` enriched results. Fetches the
 * search page, parses it, trims to `limit`, and (optionally) fans out
 * concurrent requests to fill in download counts. `page` (1-based) is passed
 * through to the upstream's own pagination.
 *
 * Pass `key` (the account secret key) to search as a signed-in member, which
 * is what keeps the upstream from answering with a DDoS-Guard challenge.
 */
export async function search(
  query,
  { limit = 20, page = 1, includeDownloads = true, tld, key } = {}
) {
  const baseUrl = resolveBaseUrl(tld);
  const url = new URL(`${baseUrl}/search`);
  url.searchParams.set("q", query);
  if (page > 1) url.searchParams.set("page", String(page));

  let html;
  try {
    html = await fetchSearchPage(url, baseUrl, key);
  } catch (err) {
    // A cached session that has expired looks exactly like being logged out.
    // Log in again once before giving up.
    if (err.code === "CHALLENGE" && key) {
      html = await fetchSearchPage(url, baseUrl, key, true);
    } else {
      throw err;
    }
  }

  const results = parseSearchResults(html, baseUrl).slice(0, limit);

  if (includeDownloads && results.length) {
    const deadline = Date.now() + COUNTS_DEADLINE_MS;
    await withConcurrency(results, DOWNLOAD_CONCURRENCY, (r) =>
      fetchDownloads(r, baseUrl, deadline)
    );
  }

  return results;
}

/**
 * Probe the default mirror for /api/health. Any HTTP answer means it is
 * reachable; a bot check is reported separately because searches will still
 * work with a key. Never throws.
 */
export async function checkUpstream() {
  try {
    const resp = await fetchWithTimeout(
      `${BASE_URL}/`,
      { method: "HEAD", headers: HEADERS, redirect: "manual" },
      COUNT_TIMEOUT_MS
    );
    return {
      url: BASE_URL,
      status: isChallenge(resp) ? "challenged" : "ok",
      http_status: resp.status,
    };
  } catch (err) {
    return { url: BASE_URL, status: "unreachable", error: err.message };
  }
}

/**
 * Proxy an Anna's Archive fast-download request. The key belongs to the
 * caller (member account) and is never persisted server-side.
 */
export async function fastDownload(md5, key, { tld } = {}) {
  const baseUrl = resolveBaseUrl(tld);
  const url = new URL(`${baseUrl}/dyn/api/fast_download.json`);
  url.searchParams.set("md5", md5);
  url.searchParams.set("key", key);

  let resp;
  try {
    resp = await fetchWithTimeout(url, { headers: HEADERS });
  } catch (err) {
    throw new AnnasArchiveError(`Failed to reach Anna's Archive: ${err.message}`);
  }

  // A bot check or proxy error page comes back as HTML, sometimes with a 200.
  // Don't let that pass as an empty success.
  let data = null;
  try {
    data = await resp.json();
  } catch {
    // Handled below.
  }
  if (!resp.ok) {
    const err = new AnnasArchiveError(data?.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  if (!data || typeof data !== "object") {
    throw upstreamError("Anna's Archive returned an unexpected response (not JSON).");
  }
  if (!data.download_url) {
    throw upstreamError(data.error || "Anna's Archive returned no download URL.");
  }
  // The UI opens this URL directly, so a javascript: or data: URL from a
  // compromised mirror must never reach it.
  let protocol;
  try {
    protocol = new URL(data.download_url).protocol;
  } catch {
    protocol = null;
  }
  if (protocol !== "https:" && protocol !== "http:") {
    throw upstreamError("Anna's Archive returned an invalid download URL.");
  }
  return data;
}

function upstreamError(message) {
  const err = new AnnasArchiveError(message);
  err.status = 502;
  return err;
}
