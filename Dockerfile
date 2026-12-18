# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:24-alpine

FROM ${NODE_IMAGE} AS deps

WORKDIR /app

COPY package.json npm-shrinkwrap.json ./

RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --ignore-scripts


FROM ${NODE_IMAGE} AS builder

WORKDIR /app

COPY package.json npm-shrinkwrap.json ./

RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --ignore-scripts

COPY tsconfig.json tsdown.config.mjs ./
COPY src ./src

RUN npm run build && \
    chmod +x dist/index.mjs


FROM ${NODE_IMAGE}

ENV NODE_ENV=production

RUN apk add --no-cache dumb-init ffmpeg mkvtoolnix && \
    ln -s /opt/minyami/dist/index.mjs /usr/local/bin/minyami && \
    mkdir -p /minyami && \
    chown node:node /minyami

WORKDIR /opt/minyami

COPY --from=deps /app/package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER node

WORKDIR /minyami

ENTRYPOINT ["/usr/bin/dumb-init", "--"]

CMD ["minyami", "--help"]
