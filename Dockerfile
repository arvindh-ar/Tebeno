# Rider Co-Pilot as ONE service: the Express backend also serves the built
# front end.
#
# WHY THIS EXISTS ALONGSIDE docker-compose.yml
# --------------------------------------------
# Locally, `docker compose up --build` runs two containers and nginx proxies
# /api to the backend. That is the better arrangement when you control the
# network: nginx serves static files far more efficiently than Express, and
# the two halves scale and restart independently.
#
# It does not survive contact with a single-service host. Deployed as two
# services on Render or Fly, the halves land on two different domains, and
# three things immediately become your problem: CORS between them, baking the
# backend's URL into the bundle at build time, and a second cold start. None
# of that is inherent to the app - it is the cost of splitting the origin.
#
# This image puts the origin back together. One service, one URL, /api is
# same-origin again, and CORS_ORIGIN and VITE_API_BASE both stop mattering.
#
# Build context is the REPO ROOT, not server/:
#     docker build -t rider-copilot .
#     docker run -p 8787:8787 -e GEMINI_API_KEY=... rider-copilot
#
# NO API KEY IS REQUIRED. Without one the local matcher, all six tools, OSRM
# routing and the Web Speech fallback still work; the two Gemini-backed paths
# report that they are unavailable.

# ---- build the front end --------------------------------------------------
FROM node:20-alpine AS web

WORKDIR /web

COPY web/package.json web/package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY web/ ./

# VITE_API_BASE is deliberately NOT set. Unset means api.js falls back to
# '/api' (see web/src/api.js), which is exactly right when the same origin
# serves both halves - and it keeps the backend's address out of the bundle.
#
# NFR-11: no key reaches this build. `web/` has no Gemini dependency at all.
RUN npm run build

# ---- the server, plus what the front end built ----------------------------
FROM node:20-alpine

WORKDIR /app

# Dependencies first, so this layer survives a code change.
COPY server/package.json server/package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server/src ./src
COPY server/scripts ./scripts

# Where src/index.js looks for a front end to serve. Absent in the
# server-only image, which is how that image knows to skip it.
COPY --from=web /web/dist ./public

# The OSM disk cache. A named volume keeps it across restarts so a demo is
# not re-fetching the same route from a rate-limited public server (NFR-09).
RUN mkdir -p /app/.cache

ENV NODE_ENV=production
# A host that injects its own PORT - Render, Fly, Cloud Run - overrides this.
ENV PORT=8787

EXPOSE 8787

# No --env-file: it hard-fails when the file is missing, and .env is
# gitignored, so a fresh clone has none. config.js loads it if it exists.
CMD ["node", "src/index.js"]
