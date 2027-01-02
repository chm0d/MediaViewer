# Everything runs on the processor in here: containers cannot use a Mac's graphics chip,
# video encoder or Neural Engine. See "Run in Docker" in README.md.
FROM node:26-alpine

RUN apk add --no-cache ffmpeg \
  && mkdir -p /data/.cache /conversions && chown -R node:node /data /conversions

WORKDIR /app
COPY server.js transcode.js cleanup.js storage.js index.html app.js styles.css ./
COPY vendor ./vendor

ENV NODE_ENV=production IN_CONTAINER=1 HOST=0.0.0.0 PORT=3000 MEDIA_ROOT=/Volumes HOME=/data TMPDIR=/conversions
USER node
VOLUME ["/data", "/conversions"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:3000/ || exit 1
CMD ["node", "server.js"]
