FROM node:20-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV AUTH_DIR=/data/auth \
    BAN_FILE=/data/bans.json \
    NODE_ENV=production

RUN mkdir -p /data

CMD ["node", "index.js"]
