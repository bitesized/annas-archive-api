# Pinned to a patch release: earlier Node 24 builds are vulnerable to
# CVE-2026-111497 (Brotli decoder RCE). Bump deliberately, never below this.
FROM node:24.22.1-alpine

# tini as PID 1 forwards SIGTERM/SIGINT to node and reaps zombies. Node as
# PID 1 gets no default signal handlers from the kernel, so without it
# `docker stop` waits out its timeout and then SIGKILLs the app.
RUN apk add --no-cache tini

WORKDIR /app
ENV NODE_ENV=production

# Install deps first for layer caching
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

ENV PORT=3000
EXPOSE 3000

USER node

# busybox wget ships with alpine. Shell form so $PORT is read at run time
# and follows a `-e PORT=...` override.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.mjs"]
