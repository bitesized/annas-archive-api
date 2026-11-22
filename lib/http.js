/**
 * Express middleware for server.mjs: security headers and a per-IP rate limit.
 * Kept out of api/ because the handlers there stay framework-agnostic.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

/**
 * sha256 CSP sources for every inline <script> in an HTML document. The page
 * has no build step, so its one inline script is allowed by hash rather than
 * by 'unsafe-inline' — which would also allow inline event handlers.
 */
export function inlineScriptHashes(html) {
  const hashes = [];
  for (const m of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc\s*=/i.test(m[1] || "")) continue;
    hashes.push(`'sha256-${createHash("sha256").update(m[2]).digest("base64")}'`);
  }
  return hashes;
}

export function contentSecurityPolicy(scriptHashes) {
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    // Covers come from third-party hosts.
    "img-src 'self' https: data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Security headers for every response. The CSP hashes are recomputed when
 * `indexPath` changes on disk, so editing the page doesn't need a restart.
 */
export function securityHeaders(indexPath) {
  let cached = { mtimeMs: -1, csp: "" };
  const csp = () => {
    const { mtimeMs } = statSync(indexPath);
    if (mtimeMs !== cached.mtimeMs) {
      const html = readFileSync(indexPath, "utf-8");
      cached = { mtimeMs, csp: contentSecurityPolicy(inlineScriptHashes(html)) };
    }
    return cached.csp;
  };

  return (req, res, next) => {
    res.setHeader("Content-Security-Policy", csp());
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  };
}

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
