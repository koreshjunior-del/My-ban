FROM node:20-slim

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev

COPY . .

ENV AUTH_DIR=/data/auth \
    BAN_FILE=/data/bans.json

RUN mkdir -p /data

CMD ["node", "index.js"]
