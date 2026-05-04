FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY assets ./assets

ENTRYPOINT ["node", "src/seed.js"]
