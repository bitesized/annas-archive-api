/**
 * Express middleware for server.mjs: a per-IP rate limit.
 * Kept out of api/ because the handlers there stay framework-agnostic.
 */

/**
 * Fixed-window rate limit per client IP. Each search with an unknown key costs
 * an upstream login, so this stops the server being used to guess keys, and
 * it keeps one client from hammering the mirror through us. `limit <= 0`
 * disables it.
 */
export function rateLimit({ limit, windowMs = 60_000, now = Date.now }) {
  const windows = new Map();

  return (req, res, next) => {
    if (limit <= 0) return next();
    const t = now();

    // Sweep finished windows once the map gets large, so a flood of distinct
    // addresses can't grow it without bound.
    if (windows.size > 10_000) {
      for (const [ip, w] of windows) if (t - w.start >= windowMs) windows.delete(ip);
    }

    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    let w = windows.get(ip);
    if (!w || t - w.start >= windowMs) {
      w = { start: t, count: 0 };
      windows.set(ip, w);
    }
    w.count++;

    if (w.count > limit) {
      res.setHeader("Retry-After", String(Math.ceil((w.start + windowMs - t) / 1000)));
      res.status(429).json({ error: "Too many requests — try again shortly." });
      return;
    }
    next();
  };
}
