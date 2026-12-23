# syntax = docker/dockerfile:1

ARG NODE_VERSION=22.14.0
FROM node:${NODE_VERSION}-slim AS base

WORKDIR /app
ENV NODE_ENV="production"

FROM base AS build

# Install dependencies (including bundled vendor @solutioneers/auth-* packages)
COPY package-lock.json package.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev

# Copy application source
COPY index.js ./
COPY server ./server
COPY docs ./docs

# Ensure runtime writable directories exist and are owned by non-root user
RUN mkdir -p /app/uploads /app/server/public/tts-audio && chown -R node:node /app

FROM base

COPY --from=build --chown=node:node /app /app

USER node

ARG PORT=8080
ENV PORT=${PORT}
EXPOSE ${PORT}

CMD ["node", "index.js"]
