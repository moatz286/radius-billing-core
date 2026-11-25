ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Build only the API; job-worker and net-worker get their own images.
ARG APP=api
RUN npx nest build ${APP}

# Prune the already-installed tree instead of a second `npm ci --omit=dev`,
# which re-resolves optional peers and can disagree with the lockfile.
FROM deps AS prod-deps
RUN npm prune --omit=dev

FROM node:${NODE_VERSION}-slim AS runner
WORKDIR /app
ARG APP=api
ENV NODE_ENV=production \
    APP=${APP} \
    PORT=8080
RUN groupadd --system app && useradd --system --gid app --no-create-home app
COPY --from=prod-deps --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./
USER app
EXPOSE 8080
# Cloud Run supplies PORT; main.ts reads it.
CMD ["sh", "-c", "node dist/apps/${APP}/main.js"]
