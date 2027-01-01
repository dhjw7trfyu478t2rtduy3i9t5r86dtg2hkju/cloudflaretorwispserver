FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends tor ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY container/package.json ./
RUN npm install --omit=dev
COPY container/server.mjs container/torrc ./
USER debian-tor
EXPOSE 8080
CMD ["node", "server.mjs"]
