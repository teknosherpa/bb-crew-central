# BackBreakersNW Crew Central — single container. All company data lives in /data (mount a persistent folder there).
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    BACKUP_DIR=/backups \
    BACKUP_HOUR=2 \
    BACKUP_KEEP=30 \
    TZ=America/Los_Angeles
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY docs/guides ./docs/guides
# Run as an unprivileged user. Unraid's default owner is nobody:users (99:100).
RUN mkdir -p /data /backups && chown -R 99:100 /data /backups
USER 99:100
VOLUME ["/data", "/backups"]
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
