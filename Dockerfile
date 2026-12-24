# PayProof Production Gateway — Multi-stage Node 24 Alpine build (Step 78)
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* tsconfig.json ./
RUN npm ci

COPY src ./src
COPY bin ./bin
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV PAYPROOF_DB_PATH=/data/payproof.sqlite

COPY package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/bin ./bin

RUN mkdir -p /data && chown -R node:node /data /app

USER node

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/prod/start.js"]
