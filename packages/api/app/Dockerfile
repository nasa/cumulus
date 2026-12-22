FROM node:22-slim

# Install build tools
RUN apt-get update && apt-get install -y \
    curl \
    python3 \
    make \
    g++ \
    git \
    bash \
    ca-certificates \
    openssl \
    libssl-dev \
    && rm -rf /var/lib/apt/lists/*

RUN curl --fail --silent --show-error https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise sh
ENV PATH="/root/.local/share/mise/shims:${PATH}"

RUN groupadd -g 433 task && \
    useradd -u 431 -g task -m task

# Create a shared directory for DuckDB extensions
RUN mkdir -p /app/.duckdb_extensions && chown -R task:task /app/.duckdb_extensions
ENV DUCKDB_EXTENSION_DIRECTORY=/app/.duckdb_extensions

WORKDIR /app

COPY mise.toml package*.json lerna.json nx.json tsconfig*.json .eslint* ./
RUN mise trust mise.toml && mise install npm:nx

COPY packages ./packages

RUN npm install -w @cumulus/api --include-workspace-root --ignore-scripts
RUN NX_DAEMON=false nx run @cumulus/api:build
RUN npm prune --omit=dev

RUN chown -R task:task /app

RUN node -e "\
const { DuckDBInstance } = require('@duckdb/node-api'); \
(async () => { \
  const db = await DuckDBInstance.create(':memory:'); \
  const conn = await db.connect(); \
  await conn.run(\"SET extension_directory='/app/.duckdb_extensions';\"); \
  await conn.run('INSTALL httpfs;'); \
  await conn.run('INSTALL iceberg;'); \
  await conn.run('INSTALL aws;'); \
  await conn.run('INSTALL parquet;'); \
  await conn.run('INSTALL avro;'); \
  await conn.run('INSTALL json;'); \
})().catch(e => { console.error(e); process.exit(1); });"

RUN chown -R task:task /app/.duckdb_extensions
USER task

WORKDIR /app/packages/api

EXPOSE 5001
ENV NODE_ENV=production

CMD ["node", "app/iceberg-index.js"]
