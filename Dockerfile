# --- build the UI -----------------------------------------------------------
FROM node:22-alpine AS ui
WORKDIR /ui
COPY ui/package*.json ./
RUN npm ci || npm install
COPY ui/ ./
RUN npm run build

# --- build the server -------------------------------------------------------
FROM node:22-alpine AS server
WORKDIR /server
COPY server/package*.json ./
RUN npm ci || npm install
COPY server/ ./
RUN npm run build

# --- runtime ----------------------------------------------------------------
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production CONFIG_DIR=/config
COPY server/package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY --from=server /server/dist ./dist
COPY --from=ui /ui/dist ./public
# What the About page reports. The build context has no .git, so the commit has to be
# handed in; last in the file, so a new commit does not rebuild the layers above.
ARG BUILD_COMMIT=""
ARG BUILD_DATE=""
ENV BUILD_COMMIT=$BUILD_COMMIT BUILD_DATE=$BUILD_DATE
VOLUME ["/config"]
EXPOSE 8080
CMD ["node", "dist/index.js"]
