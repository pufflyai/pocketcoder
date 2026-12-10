# Reference Rivet worker, operator job and checks for deploy/rivet.
# Build: docker build -t <registry>/pocketcoder-rivet-worker:<tag> deploy/rivet/worker
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS deps
WORKDIR /opt/worker
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

# Node 24 runs the TypeScript sources directly by stripping types.
FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143
WORKDIR /opt/worker
COPY --from=deps /opt/worker/node_modules ./node_modules
COPY --chmod=0644 package.json worker.ts operator.ts check.ts ./
ENV NODE_ENV=production HOME=/tmp
USER 1000:1000
CMD ["node", "worker.ts"]
