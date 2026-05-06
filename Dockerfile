FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY assets ./assets
COPY templates ./templates

ENTRYPOINT ["node", "src/main.js"]
