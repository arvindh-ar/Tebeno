# Frontend: built with Vite, served by nginx.
#
# NFR-11: no Gemini key, no Gemini endpoint and no coordinates may appear in
# this bundle. Nothing here reads a secret, and `web/` has no Gemini
# dependency at all - every model call is proxied through the backend.

# ---- build ----------------------------------------------------------------
FROM node:20-alpine AS build

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

# ---- serve ----------------------------------------------------------------
FROM nginx:1.27-alpine

# Proxies /api to the backend, so the browser never needs to know the
# backend's address and there is no CORS surface to get wrong.
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

# 127.0.0.1, NOT localhost. Inside the container localhost resolves to ::1
# first, and nginx is configured to listen on IPv4 only - so a localhost
# probe got "connection refused" and the container was permanently
# unhealthy while the app itself served fine. An explicit IPv4 literal
# removes the ambiguity.
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q --spider http://127.0.0.1/ || exit 1
