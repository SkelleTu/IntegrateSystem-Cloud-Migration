# Multi-stage image for the Integrate System Cloud Run service.
# The application restores its canonical SQLite database from Google Drive at boot;
# no database file is copied into this image.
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
# sql.js loads its WebAssembly binary from the installed package at runtime.
# Keep the package assets and the full dependency tree in the final image.
COPY --from=build /app/node_modules/sql.js ./node_modules/sql.js
EXPOSE 8080
CMD ["node", "dist/index.js"]
