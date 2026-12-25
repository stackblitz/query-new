# The org packs directory, inside the build context, relative to /app: packs/ in
# this repo, or a directory of your own packs put in the context before the build
# (--build-arg PACKS_DIR=my-packs). QN_PACKS_DIR is set from it at build time
# (CONNECTOR_PACK compiles the pack's connectors from there) and at run time
# (ORG_CONFIG_PACK, DEMO_ORG_PACKS, EVAL_PACK); see QN_PACKS_DIR in docs/SELF_HOST.md.
ARG PACKS_DIR=packs
# The pack whose connectors the build compiles in (connector-pack.mjs): a pack name
# under PACKS_DIR, or "none" for a directory of YAML-only packs. Empty: none.
ARG CONNECTOR_PACK=

# Pinned by digest so a rebuild gets the same base; Dependabot (docker) bumps it.
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base

# --- Dependencies ---
FROM base AS deps
WORKDIR /app

COPY package.json package-lock.json* .npmrc* ./
RUN npm ci

# --- Build ---
FROM base AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
ARG PACKS_DIR
ENV QN_PACKS_DIR=/app/${PACKS_DIR}
ARG CONNECTOR_PACK
ENV CONNECTOR_PACK=${CONNECTOR_PACK}

# next build's type-check needs more than Node's default heap (npm run typecheck
# sets the same limit); without it the build OOMs on hosts with ~8 GB.
RUN NODE_OPTIONS=--max-old-space-size=6144 npm run build
RUN node scripts/prefetch-pyodide.mjs /app/pyodide-packages

# --- Certificates ---
# Node does not trust the Amazon RDS CA, so DB TLS verification needs the bundle
# (DATABASE_SSL_CA). Both the runner and eval images connect.
FROM base AS certs
# The build fails when the file changes: when AWS rotates the bundle, check the new
# one and bump the checksum (sha256sum of the downloaded file).
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b \
    https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /certs/rds-global-bundle.pem

# --- Eval ---
# Full source + all deps (incl. devDependencies / vitest) so the eval harness can
# run. Built as a separate target — the prod `runner` image is a Next standalone
# bundle and cannot run vitest. Run `npm run eval` in it, e.g. as a scheduled job.
FROM base AS eval
WORKDIR /app

# development turns on the email-only dev login (src/lib/auth/providers.ts):
# this image must only run the eval suite, never serve the app.
ENV NODE_ENV=development
ENV NEXT_TELEMETRY_DISABLED=1
ARG PACKS_DIR
ENV QN_PACKS_DIR=/app/${PACKS_DIR}
ARG CONNECTOR_PACK
ENV CONNECTOR_PACK=${CONNECTOR_PACK}

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=deps --chown=nextjs:nodejs /app/node_modules ./node_modules
COPY --chown=nextjs:nodejs . .
COPY --from=certs --chown=nextjs:nodejs /certs/rds-global-bundle.pem ./certs/rds-global-bundle.pem
RUN node scripts/prefetch-pyodide.mjs /app/pyodide-packages \
    && chown -R nextjs:nodejs /app/pyodide-packages \
    && chown nextjs:nodejs /app
ENV PYODIDE_PACKAGE_CACHE_DIR=/app/pyodide-packages
ENV npm_config_cache=/tmp/.npm
ENV npm_config_update_notifier=false

USER nextjs

CMD ["npm", "run", "eval"]

# --- Production ---
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ARG PACKS_DIR
ENV QN_PACKS_DIR=/app/${PACKS_DIR}

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# The standalone bundle leaves out public/ (the autocomplete model.bin).
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
# Read from disk by name at startup. File tracing includes packs/ only.
COPY --from=builder --chown=nextjs:nodejs /app/${PACKS_DIR} ./${PACKS_DIR}
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/pyodide ./node_modules/pyodide
COPY --from=builder --chown=nextjs:nodejs /app/pyodide-packages ./pyodide-packages
COPY --from=certs --chown=nextjs:nodejs /certs/rds-global-bundle.pem ./certs/rds-global-bundle.pem

# --- Migration tooling ---
# The init container uses a small Node runner instead of shipping drizzle-kit.
# PostgreSQL is already traced by the app's standalone build; dotenv is not.
COPY --from=builder --chown=nextjs:nodejs /app/drizzle ./drizzle
COPY --from=builder --chown=nextjs:nodejs /app/scripts/migrate.mjs ./scripts/migrate.mjs
# Self-host start: migrate, then serve. Only used when a command selects it
# (selfhost/docker-compose.yml); the CMD below is unchanged.
COPY --from=builder --chown=nextjs:nodejs /app/scripts/selfhost-entrypoint.sh ./scripts/selfhost-entrypoint.sh
COPY --from=deps --chown=nextjs:nodejs /app/node_modules/dotenv ./node_modules/dotenv

# npm needs a writable cache; the nextjs system user has no usable home.
ENV npm_config_cache=/tmp/.npm
ENV npm_config_update_notifier=false

USER nextjs

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENV PYODIDE_PACKAGE_CACHE_DIR=/app/pyodide-packages

CMD ["node", "server.js"]
