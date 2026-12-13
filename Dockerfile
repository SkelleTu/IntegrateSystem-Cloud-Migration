# Multi-stage image for the Integrate System Cloud Run service.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV PORT=8080
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules/sql.js ./node_modules/sql.js
COPY scripts/start.mjs ./scripts/start.mjs
EXPOSE 8080
# Cloud Run mounts the environment secret (Secret Manager) as a volume;
# scripts/start.mjs picks /etc/secrets/aura.env (fallback: render.env).
# ENTRYPOINT (nao CMD): args do servico nao substituem o boot; se o
# servico tiver command override, o deploy precisa fixa-lo (ver
# docs/cloud-run-boot-diagnostico.md).
ENTRYPOINT ["node", "scripts/start.mjs"]
