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
EXPOSE 8080
# Cloud Run mounts the encrypted Render environment export as a Secret Manager volume.
CMD ["node", "--env-file=/etc/secrets/render.env", "dist/index.js"]
