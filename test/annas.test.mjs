/**
 * Offline tests for the networking plumbing in lib/annas.js: TLD resolution,
 * challenge detection, cookie parsing, login, and the re-login-after-a-
 * challenge path in search(). These stub globalThis.fetch so nothing here
 * touches the network.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASE_URL,
  resolveBaseUrl,
  isChallenge,
  readSetCookies,
  login,
  search,
  fastDownload,
} from "../lib/annas.js";

/** Install a queue of canned responses on globalThis.fetch; call .restore(). */
function stubFetch(responses) {
  const original = globalThis.fetch;
  const calls = [];
  let i = 0;
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url) });
    const resp = responses[Math.min(i, responses.length - 1)];
    i++;
    return resp;
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** A minimal stand-in for the fetch Response shape the code actually reads. */
function fakeResponse({ status = 200, headers = {}, getSetCookie, body = "" } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const key = name.toLowerCase();
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === key) return headers[k];
        }
        return null;
      },
      ...(getSetCookie ? { getSetCookie: () => getSetCookie } : {}),
    },
    async json() {
      return JSON.parse(body || "null");
    },
    async text() {
      return body;
    },
  };
}

// --- resolveBaseUrl ---------------------------------------------------

test("resolveBaseUrl falls back to BASE_URL with no tld", () => {
  assert.equal(resolveBaseUrl(), BASE_URL);
  assert.equal(resolveBaseUrl(""), BASE_URL);
});

test("resolveBaseUrl swaps the TLD onto the configured host", () => {
  assert.equal(resolveBaseUrl("gs"), "https://annas-archive.gs");
  assert.equal(resolveBaseUrl(".se"), "https://annas-archive.se");
});

test("resolveBaseUrl rejects a malformed TLD instead of falling back", () => {
  for (const tld of ["gd1", "<script>"]) {
    assert.throws(
      () => resolveBaseUrl(tld),
      (err) => err.status === 400 && err.code === "UNKNOWN_MIRROR"
    );
  }
});

test("resolveBaseUrl rejects a TLD that isn't on the allowlist", () => {
  // These would resolve to hosts on a local network, and the key is posted there.
  for (const tld of ["local", "lan", "internal", "li"]) {
    assert.throws(
      () => resolveBaseUrl(tld),
      (err) => err.status === 400 && err.code === "UNKNOWN_MIRROR"
    );
  }
});

// --- isChallenge --------------------------------------------------------

test("isChallenge recognises a DDoS-Guard 403", () => {
  const resp = fakeResponse({ status: 403, headers: { server: "ddos-guard" } });
  assert.equal(isChallenge(resp), true);
});

test("isChallenge recognises a check=1 redirect", () => {
  const resp = fakeResponse({ status: 302, headers: { location: "/search?q=x&check=1" } });
  assert.equal(isChallenge(resp), true);
});

test("isChallenge ignores an ordinary 403", () => {
  const resp = fakeResponse({ status: 403, headers: { server: "nginx" } });
  assert.equal(isChallenge(resp), false);
});

test("isChallenge ignores a redirect without check=1", () => {
  const resp = fakeResponse({ status: 302, headers: { location: "/search?q=x" } });
  assert.equal(isChallenge(resp), false);
});

test("isChallenge ignores a normal 200", () => {
  assert.equal(isChallenge(fakeResponse({ status: 200 })), false);
});

// --- readSetCookies -------------------------------------------------------

test("readSetCookies prefers getSetCookie() when the runtime has it", () => {
  const resp = fakeResponse({ getSetCookie: ["a=1", "b=2"] });
  assert.deepEqual(readSetCookies(resp), ["a=1", "b=2"]);
});

test("readSetCookies splits the joined header without breaking on a comma inside Expires", () => {
  const raw =
    "aa_account_id2=abc; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, " +
    "other=xyz; Path=/";
  const resp = fakeResponse({ headers: { "set-cookie": raw } });
  const cookies = readSetCookies(resp);
  assert.equal(cookies.length, 2);
  assert.ok(cookies[0].startsWith("aa_account_id2=abc"));
  // The split point doesn't consume the comma's trailing whitespace.
  assert.ok(cookies[1].trim().startsWith("other=xyz"));
});

test("readSetCookies returns an empty list with no Set-Cookie header", () => {
  assert.deepEqual(readSetCookies(fakeResponse({})), []);
});

// --- login ------------------------------------------------------------

test("login joins only the aa_* cookies with '; '", async () => {
  const stub = stubFetch([
    fakeResponse({
      status: 200,
      getSetCookie: [
        "aa_account_id2=abc; Path=/",
        "unrelated=xyz; Path=/",
        "aa_other=def; Path=/",
      ],
    }),
  ]);
  try {
    const cookie = await login(BASE_URL, "some-key");
    assert.equal(cookie, "aa_account_id2=abc; aa_other=def");
  } finally {
    stub.restore();
  }
});

test("login reports a rejected key when no cookie comes back", async () => {
  const stub = stubFetch([fakeResponse({ status: 200, getSetCookie: [] })]);
  try {
    await assert.rejects(
      () => login(BASE_URL, "bad-key"),
      (err) => {
        assert.equal(err.status, 401);
        assert.match(err.message, /rejected the account secret key/);
        return true;
      }
    );
  } finally {
    stub.restore();
  }
});

test("login reports a challenge, not a bad key, when the login POST itself is challenged", async () => {
  const stub = stubFetch([fakeResponse({ status: 403, headers: { server: "ddos-guard" } })]);
  try {
    await assert.rejects(
      () => login(BASE_URL, "some-key"),
      (err) => {
        assert.equal(err.code, "CHALLENGE");
        assert.notEqual(err.status, undefined);
        return true;
      }
    );
  } finally {
    stub.restore();
  }
});

// --- search(): re-login after a challenge --------------------------------

test("search logs in again after a challenge and succeeds on retry", async () => {
  const key = `retry-test-key-${Math.random()}`;
  const stub = stubFetch([
    fakeResponse({ status: 200, getSetCookie: ["aa_account_id2=first"] }), // login #1
    fakeResponse({ status: 403, headers: { server: "ddos-guard" } }), // search page: challenged
    fakeResponse({ status: 200, getSetCookie: ["aa_account_id2=second"] }), // login #2 (forced)
    fakeResponse({ status: 200, body: "<html><body>no results</body></html>" }), // search page: succeeds
  ]);
  try {
    const results = await search("test query", { key, includeDownloads: false });
    assert.deepEqual(results, []);
    assert.equal(stub.calls.length, 4);
    assert.ok(stub.calls[0].url.includes("/account/"), "first call logs in");
    assert.ok(stub.calls[1].url.includes("/search"), "second call hits the search page");
    assert.ok(stub.calls[2].url.includes("/account/"), "third call logs in again");
    assert.ok(stub.calls[3].url.includes("/search"), "fourth call retries the search page");
  } finally {
    stub.restore();
  }
});

// --- search(): session cache ----------------------------------------------

test("concurrent first searches with the same key share one login", async () => {
  const key = `shared-login-key-${Math.random()}`;
  const stub = stubFetch([
    fakeResponse({ status: 200, getSetCookie: ["aa_account_id2=one"] }),
    fakeResponse({ status: 200, body: "<html></html>" }),
  ]);
  try {
    await Promise.all([
      search("a", { key, includeDownloads: false }),
      search("b", { key, includeDownloads: false }),
    ]);
    const logins = stub.calls.filter((c) => c.url.includes("/account/"));
    assert.equal(logins.length, 1);
  } finally {
    stub.restore();
  }
});

test("a rejected key is remembered instead of logging in again", async () => {
  const key = `rejected-key-${Math.random()}`;
  const stub = stubFetch([fakeResponse({ status: 200, getSetCookie: [] })]);
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        () => search("x", { key, includeDownloads: false }),
        (err) => err.code === "BAD_KEY"
      );
    }
    assert.equal(stub.calls.length, 1);
  } finally {
    stub.restore();
  }
});

// --- fastDownload ------------------------------------------------------------

const MD5 = "d".repeat(32);

async function fastDownloadWith(resp) {
  const stub = stubFetch([resp]);
  try {
    return await fastDownload(MD5, "some-key");
  } finally {
    stub.restore();
  }
}

test("fastDownload passes a normal response through", async () => {
  const data = await fastDownloadWith(
    fakeResponse({ body: JSON.stringify({ download_url: "https://dl.example/f.epub" }) })
  );
  assert.equal(data.download_url, "https://dl.example/f.epub");
});

test("fastDownload treats an HTML 200 as an upstream error, not success", async () => {
  await assert.rejects(
    () => fastDownloadWith(fakeResponse({ body: "<html>challenge</html>" })),
    (err) => err.status === 502 && /not JSON/.test(err.message)
  );
});

test("fastDownload survives a JSON null body", async () => {
  await assert.rejects(
    () => fastDownloadWith(fakeResponse({ status: 500, body: "null" })),
    (err) => err.status === 500 && err.message === "HTTP 500"
  );
  await assert.rejects(
    () => fastDownloadWith(fakeResponse({ body: "null" })),
    (err) => err.status === 502
  );
});

test("fastDownload reports a missing download_url", async () => {
  await assert.rejects(
    () => fastDownloadWith(fakeResponse({ body: "{}" })),
    (err) => err.status === 502 && /no download URL/.test(err.message)
  );
});

test("fastDownload rejects a non-http(s) download_url", async () => {
  for (const url of ["javascript:alert(1)", "data:text/html,x", "not a url"]) {
    await assert.rejects(
      () => fastDownloadWith(fakeResponse({ body: JSON.stringify({ download_url: url }) })),
      (err) => err.status === 502 && /invalid download URL/.test(err.message)
    );
  }
});

test("fastDownload passes an upstream error status and message through", async () => {
  await assert.rejects(
    () => fastDownloadWith(fakeResponse({ status: 403, body: '{"error":"Invalid key"}' })),
    (err) => err.status === 403 && err.message === "Invalid key"
  );
});
