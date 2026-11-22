/**
 * HTTP server. Serves `public/` statically with express and mounts each file
 * in `api/` as a route handler. The handlers are framework-agnostic
 * (req.query / res.status().json()), so they stay small and easy to test.
 */

import express from "express";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import searchHandler from "./api/search.js";
import downloadHandler from "./api/download.js";
import healthHandler from "./api/health.js";
import { rateLimit, securityHeaders } from "./lib/http.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, "public");
const app = express();

app.disable("x-powered-by");
// Behind a reverse proxy every request comes from the proxy's address, which
// would put all clients in one rate-limit bucket. TRUST_PROXY is passed to
// Express as-is: a hop count ("1"), "loopback", or an address list.
if (process.env.TRUST_PROXY) {
  const v = process.env.TRUST_PROXY;
  app.set("trust proxy", /^\d+$/.test(v) ? Number(v) : v);
}

app.use(securityHeaders(join(publicDir, "index.html")));

const limited = rateLimit({
  limit: parseInt(process.env.RATE_LIMIT_PER_MINUTE ?? "60", 10) || 0,
});
app.get("/api/search", limited, searchHandler);
app.get("/api/download", limited, downloadHandler);
app.get("/api/health", healthHandler);
app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use(express.static(publicDir));

// Express's default error page is HTML, which the UI can't parse. Anything
// that gets this far (malformed URL encoding, a handler bug) becomes JSON.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Internal server error" : err.message });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () =>
  console.log(`Book Search running at http://localhost:${PORT}`)
);

// Without this, an already-in-use port lets the listen callback fire and then
// emits EADDRINUSE on the server; with no handler the process exits silently
// (code 0), which looks like "the app closes straight after running".
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. ` +
        `Set PORT to a free port, e.g. \`PORT=4020 npm run dev\`.`
    );
  } else {
    console.error(err);
  }
  process.exit(1);
});
