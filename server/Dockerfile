# Backend: Express + the only copy of the Gemini key (NFR-11).
#
# The key is NOT baked in. The server starts fine without one - see
# src/config.js, which reads .env if present and carries on if not. Without a
# key you lose Gemini STT and the Gemini escalation path; everything else
# (the local matcher, all six tools, OSRM routing, Web Speech fallback) works.
FROM node:20-alpine

WORKDIR /app

# Install dependencies first so this layer is cached between code changes.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY scripts ./scripts

# The OSM disk cache lives here. A named volume keeps it across restarts so a
# demo is not re-fetching the same route from a rate-limited public server.
RUN mkdir -p /app/.cache

ENV NODE_ENV=production
ENV PORT=8787

EXPOSE 8787

# No --env-file: it hard-fails when the file is missing, and .env is
# gitignored, so a fresh clone has none. config.js loads it if it exists.
CMD ["node", "src/index.js"]
