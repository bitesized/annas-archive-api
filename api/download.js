import { fastDownload } from "../lib/annas.js";
import { getBearerKey } from "./bearer.js";

// Express turns a repeated query parameter (?md5=a&md5=b) into an array;
// only a plain string is ever valid here.
const str = (v) => (typeof v === "string" ? v : "");

export default async function handler(req, res) {
  const key = getBearerKey(req);
  if (!key) {
    res.status(401).json({ error: "Download key not set — add it in Settings." });
    return;
  }

  const md5 = str(req.query.md5);
  if (!/^[a-f0-9]{32}$/i.test(md5)) {
    res.status(400).json({ error: "md5 must be a 32-character hex string" });
    return;
  }

  const tld = str(req.query.tld).trim() || undefined;

  try {
    const data = await fastDownload(md5, key, { tld });
    res.status(200).json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message, code: err.code });
  }
}
