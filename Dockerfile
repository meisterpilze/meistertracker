FROM node:22-alpine
RUN addgroup -g 1001 app && adduser -u 1001 -G app -s /bin/sh -D app
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# Every module server.js requires has to be here. channels.js, harvest-feed.js
# and shipping.js were missing, so the image built fine and then exited with
# MODULE_NOT_FOUND on `docker run`. test/docker-image.test.js walks the require
# graph against this list so the next one is caught before it ships.
COPY server.js db.js app.js mcp-server.js channels.js harvest-feed.js syringe-stock.js order-board.js shipping.js duckdns.js ./
COPY index.html login.html login.js styles.css sw.js manifest.json openapi.yaml ./
COPY icon-192.png icon-512.png favicon.ico ./
COPY lib/ lib/
COPY lang/ lang/
COPY scripts/ scripts/
RUN mkdir -p backups calendars data/photos && chown -R app:app /app
USER app
# Inside a container 127.0.0.1 is the container's own loopback: nothing outside
# it, the proxy included, could reach the app. server.js listens there when
# TRUST_PROXY is set and HOST is not, so the image says where to listen. Only
# the ports you publish reach it.
ENV HOST=0.0.0.0
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/api/health || exit 1
CMD ["node", "server.js"]
