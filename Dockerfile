# better-sqlite3 is a native module, so it is compiled against the exact Node in
# the runtime image. Debian (glibc) is used rather than Alpine because prebuilt
# binaries exist for it, which usually skips the compile entirely.
FROM node:22-bookworm-slim AS deps

WORKDIR /app

# Build tools are only needed if no prebuilt binary matches, and they stay in
# this stage either way.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev


FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    BR_HOST=0.0.0.0 \
    BR_PORT=4000 \
    BR_DATA_DIR=/data

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public

# The database lives on a mounted volume, never in the image layer.
RUN mkdir -p /data && chown -R node:node /data /app
VOLUME ["/data"]

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.BR_PORT||4000)+'/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
