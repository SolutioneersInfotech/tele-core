ARG NODE_VERSION=26.15.0
FROM node:${NODE_VERSION}-slim AS base

# Apply OS security patches
RUN apt-get update -qq && \
    apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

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

# Remove package managers from runtime image to minimize attack surface
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=build --chown=node:node /app /app

USER node

ARG PORT=8080
ENV PORT=${PORT}
EXPOSE ${PORT}

CMD ["node", "index.js"]
