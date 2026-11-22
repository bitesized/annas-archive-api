/**
 * Offline tests for the server middleware in lib/http.js.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inlineScriptHashes, rateLimit } from "../lib/http.js";

test("inlineScriptHashes hashes inline scripts only", () => {
  const body = "\n  console.log('hi');\n";
  const html = `<script src="/x.js"></script><script>${body}</script>`;
  const expected = createHash("sha256").update(body).digest("base64");
  assert.deepEqual(inlineScriptHashes(html), [`'sha256-${expected}'`]);
});

function fakeRes() {
  return {
    statusCode: null,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  };
}

test("rateLimit allows `limit` requests per window, per IP", () => {
  let t = 0;
  const mw = rateLimit({ limit: 2, windowMs: 1000, now: () => t });
  const hit = (ip) => {
    let passed = false;
    const res = fakeRes();
    mw({ ip }, res, () => (passed = true));
    return passed ? 200 : res.statusCode;
  };

  assert.equal(hit("a"), 200);
  assert.equal(hit("a"), 200);
  assert.equal(hit("a"), 429);
  assert.equal(hit("b"), 200, "another IP has its own bucket");
  t = 1000;
  assert.equal(hit("a"), 200, "a new window resets the count");
});

test("rateLimit with a limit of 0 is disabled", () => {
  const mw = rateLimit({ limit: 0 });
  let calls = 0;
  for (let i = 0; i < 5; i++) mw({ ip: "a" }, fakeRes(), () => calls++);
  assert.equal(calls, 5);
});
