/**
 * Offline tests for the api/ handlers' own validation — the parts that run
 * before lib/annas.js ever touches the network, so no fetch stubbing is
 * needed here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import searchHandler from "../api/search.js";
import downloadHandler from "../api/download.js";

function fakeReq({ query = {}, headers = {} } = {}) {
  return { query, headers };
}

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

// --- api/search.js -----------------------------------------------------

test("search handler: a repeated query parameter is treated as missing, not a crash", async () => {
  const res = fakeRes();
  await searchHandler(fakeReq({ query: { query: ["a", "b"] } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, "query is required");
});

test("search handler: a missing query is rejected", async () => {
  const res = fakeRes();
  await searchHandler(fakeReq({ query: {} }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, "query is required");
});

test("search handler: an unknown mirror is a 400, not a silent fallback", async () => {
  const res = fakeRes();
  await searchHandler(
    fakeReq({ query: { query: "x", tld: "local" }, headers: { authorization: "Bearer k" } }),
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "UNKNOWN_MIRROR");
});

// --- api/download.js ----------------------------------------------------

test("download handler: a missing key is rejected", async () => {
  const res = fakeRes();
  await downloadHandler(
    fakeReq({ query: { md5: "a".repeat(32) }, headers: {} }),
    res
  );
  assert.equal(res.statusCode, 401);
  assert.match(res.body.error, /Download key not set/);
});

test("download handler: a repeated md5 parameter is rejected, not a crash", async () => {
  const res = fakeRes();
  await downloadHandler(
    fakeReq({
      query: { md5: ["a".repeat(32), "b".repeat(32)] },
      headers: { authorization: "Bearer test-key" },
    }),
    res
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /32-character hex string/);
});

test("download handler: a non-hex md5 is rejected", async () => {
  const res = fakeRes();
  await downloadHandler(
    fakeReq({
      query: { md5: "not-a-valid-md5" },
      headers: { authorization: "Bearer test-key" },
    }),
    res
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /32-character hex string/);
});

test("download handler: an unknown mirror is a 400, not a silent fallback", async () => {
  const res = fakeRes();
  await downloadHandler(
    fakeReq({
      query: { md5: "a".repeat(32), tld: "lan" },
      headers: { authorization: "Bearer test-key" },
    }),
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "UNKNOWN_MIRROR");
});
