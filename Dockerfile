FROM node:22-alpine

WORKDIR /app

COPY package.json server.js ./
COPY data ./data
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["node", "server.js"]
