FROM node:22-alpine
ENV NODE_ENV=production TZ=Europe/Amsterdam DATA_DIR=/data PORT=8080
RUN apk add --no-cache tzdata
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://localhost:8080/health || exit 1
CMD ["node", "--no-warnings", "server.js"]
