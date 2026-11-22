import { checkUpstream } from "../lib/annas.js";

/**
 * Liveness check for Docker's HEALTHCHECK and the deploy smoke test. Answers
 * 200 whenever the process is serving. Pass `upstream=1` to also probe the
 * default mirror; that is opt-in so a frequent healthcheck doesn't turn into
 * a stream of requests to Anna's Archive.
 */
export default async function handler(req, res) {
  const body = { ok: true };
  if (req.query.upstream === "1") body.upstream = await checkUpstream();
  res.status(200).json(body);
}
