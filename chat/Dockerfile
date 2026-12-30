# Built from the repository root: docker build -f chat/Dockerfile .
FROM node:24-alpine
WORKDIR /app
COPY chat/package.json chat/package-lock.json ./
RUN npm ci --omit=dev && mkdir /state && chown node:node /state
COPY chat/server.mjs chat/knowledge.mjs chat/calendar.md ./
COPY src/data ./data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/chat || exit 1
CMD ["node", "server.mjs"]
