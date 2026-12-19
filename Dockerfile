FROM node:24.16.0-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund
COPY server.mjs account.mjs game.mjs modrinth.mjs ./
COPY public ./public
USER node
ENV HEADLESS_DASHBOARD_DATA=/state HEADLESS_DASHBOARD_CONFIG=/config/dashboard.config.json
CMD ["node", "server.mjs"]
