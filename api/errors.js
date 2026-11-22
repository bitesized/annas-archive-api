import { AnnasArchiveError } from "../lib/annas.js";

/**
 * Shared error response for the handlers. An AnnasArchiveError carries a
 * message meant for the user (and often a status such as 401 for a challenge
 * or 400 for an unknown mirror); anything else is a bug, so its message stays
 * in the server log and the client gets a generic 500. Only the stack is
 * logged — the request, and so the key, never is.
 */
export function sendError(res, err) {
  if (err instanceof AnnasArchiveError) {
    res.status(err.status || 502).json({ error: err.message, code: err.code });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
}
