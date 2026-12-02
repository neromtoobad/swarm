# The keeper + web app (the Anchor program is built and deployed separately with `npm run build:program`).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json arena.devnet.json ./
COPY keeper keeper
COPY web web
RUN npm run web:build
ENV NODE_ENV=production
CMD ["npx", "tsx", "keeper/src/main.ts"]
