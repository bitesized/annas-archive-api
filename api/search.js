import { search } from "../lib/annas.js";
import { getBearerKey } from "./bearer.js";
import { sendError } from "./errors.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PAGE = 100;
const MAX_QUERY_LENGTH = 256;

// Express turns a repeated query parameter (?query=a&query=b) into an array,
// and callers below call .trim() unconditionally — only a plain string is
// ever valid here, so a repeated parameter is treated the same as absent.
const str = (v) => (typeof v === "string" ? v : "");

export default async function handler(req, res) {
  const query = str(req.query.query).trim();
  if (!query) {
    res.status(400).json({ error: "query is required" });
    return;
  }
  if (query.length > MAX_QUERY_LENGTH) {
    res
      .status(400)
      .json({ error: `query must be at most ${MAX_QUERY_LENGTH} characters` });
    return;
  }

  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, parseInt(str(req.query.limit), 10) || DEFAULT_LIMIT)
  );
  const page = Math.min(
    MAX_PAGE,
    Math.max(1, parseInt(str(req.query.page), 10) || 1)
  );
  const includeDownloads = str(req.query.downloads) !== "false";
  const tld = str(req.query.tld).trim() || undefined;
  // Required in practice: the upstream challenges anonymous searches, so a
  // request without this fails with a 401. Kept optional here so an
  // unauthenticated search starts working again if that ever changes.
  const key = getBearerKey(req) || undefined;

  try {
    const results = await search(query, { limit, page, includeDownloads, tld, key });
    res.status(200).json({ query, page, count: results.length, results });
  } catch (err) {
    sendError(res, err);
  }
}
