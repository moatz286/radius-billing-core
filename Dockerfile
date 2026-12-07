ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The generated Prisma client is not committed. prisma.config.ts needs a
# DATABASE_URL to load; generating needs no real database.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npx prisma generate
# One Dockerfile for every Nest app: --build-arg APP=api | job-worker | net-worker
ARG APP=api
RUN npx nest build ${APP}

# Applies database migrations: `docker build --target migrate`, run as a Cloud
# Run job. Needs the Prisma CLI, so it is built from the full install.
FROM build AS migrate
# Prisma's schema engine needs OpenSSL, which the slim base image lacks.
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
CMD ["npx", "prisma", "migrate", "deploy"]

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
# Reading payment screenshots needs Tesseract (English and Arabic). About 100 MB, so only the api image
# asks for it: docker build --build-arg WITH_OCR=true
ARG WITH_OCR=false
RUN if [ "$WITH_OCR" = "true" ]; then \
      apt-get update -y \
      && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-ara \
      && rm -rf /var/lib/apt/lists/*; \
    fi
COPY --from=prod-deps --chown=app:app /app/node_modules ./node_modules
COPY --from=build --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./
USER app
EXPOSE 8080
# Cloud Run supplies PORT; main.ts reads it.
CMD ["sh", "-c", "node dist/apps/${APP}/main.js"]
