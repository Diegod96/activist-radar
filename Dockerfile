# Slim Debian Node image; local/offline mode uses PGlite (WASM) and remote mode uses pg (pure JS).
FROM node:22-slim

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY config ./config
COPY supabase ./supabase
COPY src ./src
COPY tests/fixtures ./tests/fixtures
COPY index.html tsconfig.json tsconfig.node.json tsconfig.web.json vite.config.ts ./

RUN pnpm build:web

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    ACTIVIST_DATA_DIR=/data \
    ACTIVIST_BOOTSTRAP_SAMPLE=true

EXPOSE 3001

CMD ["pnpm", "start"]
