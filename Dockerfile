FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder
# Apply Alpine security updates for the OpenSSL runtime libraries (CVE-2026-124709).
RUN apk upgrade --no-cache libcrypto3 libssl3
RUN apk upgrade --no-cache busybox
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
# Apply Alpine security updates for the OpenSSL runtime libraries (CVE-2026-124709).
RUN apk upgrade --no-cache libcrypto3 libssl3
RUN apk upgrade --no-cache busybox
ENV NODE_ENV=production
ENV HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/drizzle ./drizzle
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
