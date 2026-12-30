FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium \
      fonts-liberation \
      fonts-noto-color-emoji \
      ca-certificates \
      dumb-init \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1001 muse
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY muse-cookies.mjs muse-driver.mjs muse-openai-shim.mjs muse-server.mjs muse-http-server.mjs muse-cli.mjs ./

RUN mkdir -p /app/.muse-profile /app/downloads && chown -R muse:muse /app
USER muse

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    MUSE_CLOUD_MODE=1 \
    MUSE_HEADLESS=1 \
    MUSE_NO_SANDBOX=1 \
    MUSE_SHIM_PORT=0 \
    MUSE_EXECUTABLE_PATH=/usr/bin/chromium \
    MUSE_PROFILE_DIR=/app/.muse-profile

EXPOSE 3000

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "muse-http-server.mjs"]
