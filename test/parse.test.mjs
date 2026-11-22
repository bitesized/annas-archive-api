/**
 * Offline parser tests against the saved reference search page. These run
 * without network access by parsing the fixture HTML in test/fixtures.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseSearchResults } from "../lib/annas.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_URL = "https://annas-archive.gd";
const html = readFileSync(
  join(__dirname, "fixtures", "search_test-search.html"),
  "utf-8"
);

const results = parseSearchResults(html, BASE_URL);

test("extracts all results", () => {
  assert.equal(results.length, 50);
});

test("no missing core fields", () => {
  for (const r of results) {
    assert.ok(r.title, "title");
    assert.ok(r.author, "author");
    assert.ok(r.format, "format");
    assert.ok(r.url.startsWith(BASE_URL + "/md5/"), "url");
    assert.ok(r.cover_url && r.cover_url.startsWith("http"), "cover_url");
  }
});

test("format breakdown", () => {
  const counts = {};
  for (const r of results) counts[r.format] = (counts[r.format] || 0) + 1;
  assert.deepEqual(counts, { pdf: 29, epub: 18, mobi: 3 });
});

test("first result fields", () => {
  const first = results[0];
  assert.equal(first.title, "The man test : the Marin Test Series, #1");
  assert.equal(first.author, "Aksel, Amanda");
  assert.equal(first.format, "epub");
  assert.equal(first.md5, "6c6b69b79adac1241c1706cec47b4b89");
  assert.equal(
    first.cover_url,
    "https://covers.z-lib.sk/covers400/collections/foreignfiction/" +
      "21e02dcbb28c80cdcd74e9782199d00e411e6477277c0c195c473442cec676c3.jpg"
  );
  assert.equal(first.year, "2014");
  assert.equal(first.language, "English [en]");
  assert.equal(first.size, "0.4MB");
  assert.equal(first.publisher, "Elephantine Publishing, LLC, Marin Test 1, 2014");
  // Downloads are not in the static HTML, so the parser leaves them unset.
  assert.equal(first.downloads, null);
});

/**
 * Formats are read out of the metadata line, which also carries the year and
 * the file size. Alphanumeric extensions (fb2, azw3, mp3) have to survive that
 * without a bare year being mistaken for a format, so build the minimum card
 * shape the parser looks for and feed it one metadata line at a time.
 */
function metaOf(metaLine) {
  const md5 = "0".repeat(32);
  const parsed = parseSearchResults(
    `<div class="flex pt-3">
       <a href="/md5/${md5}" class="js-vim-focus">Title</a>
       <div class="font-semibold text-sm leading-[1.2]">${metaLine}</div>
     </div>`,
    BASE_URL
  );
  assert.equal(parsed.length, 1);
  return parsed[0];
}

const formatOf = (metaLine) => metaOf(metaLine).format;

test("alphanumeric formats are recognised", () => {
  const meta = (fmt) => `English [en] · ${fmt} · 1.2MB · 2014 · 📕 Book (fiction) · 🚀/lgli/lgrs`;
  assert.equal(formatOf(meta("FB2")), "fb2");
  assert.equal(formatOf(meta("AZW3")), "azw3");
  assert.equal(formatOf(meta("MP3")), "mp3");
  assert.equal(formatOf(meta("CBZ")), "cbz");
  assert.equal(formatOf(meta("EPUB")), "epub");
});

test("year and size are never mistaken for a format", () => {
  assert.equal(
    formatOf("English [en] · 1.2MB · 2014 · 📕 Book (fiction)"),
    null
  );
  assert.equal(formatOf("Spanish [es] · 2006 · 0.4MB"), null);
});

test("a language without its [xx] code is not read as the format", () => {
  assert.equal(formatOf("Dutch · EPUB · 1.2MB · 2014"), "epub");
  assert.equal(formatOf("Latin · PDF · 3GB · 1990"), "pdf");
});

test("year, language and size come out of the metadata line", () => {
  const meta = metaOf("German [de] · PDF · 1.5 GB · 1999 · 📗 Book (unknown)");
  assert.equal(meta.year, "1999");
  assert.equal(meta.language, "German [de]");
  assert.equal(meta.size, "1.5GB");
  assert.equal(meta.publisher, null);
});

/**
 * Regression coverage for lib/annas.js:134-140 — if the card walk never finds
 * the "flex pt-3" marker (upstream HTML changed), results must fail safe
 * (empty author/cover) rather than sharing one card's fields across many.
 */
test("a missing card marker leaves author and cover_url empty instead of leaking", () => {
  const md5A = "a".repeat(32);
  const md5B = "b".repeat(32);
  const html = `
    <div id="shared-ancestor">
      <div><a href="/md5/${md5A}" class="js-vim-focus">Title A</a></div>
      <div><a href="/md5/${md5B}" class="js-vim-focus">Title B</a></div>
      <div>
        <span class="icon-[mdi--user-edit]"></span>
        <a>Author belonging to neither card</a>
      </div>
    </div>
  `;
  const results = parseSearchResults(html, BASE_URL);
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.author, "");
    assert.equal(r.cover_url, null);
  }
});

/**
 * Regression coverage for lib/annas.js:150-163 — a protocol-relative cover
 * URL must pick up the base's scheme, and a src that merely starts with the
 * literal text "http" (but isn't a URL) must not be passed through as-is.
 */
test("protocol-relative and junk cover URLs resolve against the base", () => {
  const md5 = "c".repeat(32);
  const cardFor = (src) => `
    <div class="flex pt-3">
      <a href="/md5/${md5}" class="js-vim-focus">Title</a>
      <div id="list_cover_aarecord_id__md5:${md5}"><img src="${src}"></div>
    </div>
  `;

  const protocolRelative = parseSearchResults(
    cardFor("//covers.example.com/c.jpg"),
    BASE_URL
  );
  assert.equal(protocolRelative[0].cover_url, "https://covers.example.com/c.jpg");

  const junk = parseSearchResults(cardFor("httpfoo/x"), BASE_URL);
  assert.equal(junk[0].cover_url, `${BASE_URL}/httpfoo/x`);

  const normal = parseSearchResults(cardFor("/covers/c.jpg"), BASE_URL);
  assert.equal(normal[0].cover_url, `${BASE_URL}/covers/c.jpg`);
});
