FROM node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS node-runtime
ENV NODE_ENV=production
WORKDIR /app

FROM node-runtime AS runtime
RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git procps \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 700 /state/setup /state/control /state/worker \
    && install -d -o node -g node -m 755 /projects/default
COPY runtime/ /app/
RUN ln -s /app/codex/bin/codex /usr/local/bin/codex \
    && ln -s /app/packages/happy-cli/bin/happy.mjs /usr/local/bin/happy
ENV PATH="/app/codex/codex-path:$PATH"
USER node
ARG HAPPY_REVISION
LABEL org.opencontainers.image.revision="$HAPPY_REVISION"

FROM node-runtime AS relay
COPY relay/ /app/
RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 700 /data
ENV DATA_DIR=/data DB_PROVIDER=pglite PGLITE_DIR=/data/pglite PORT=3005 HOST=0.0.0.0 METRICS_ENABLED=false
WORKDIR /app/packages/happy-server
USER node
EXPOSE 3005
CMD ["sh", "-c", "node standalone.mjs migrate && exec node standalone.mjs serve"]
ARG HAPPY_REVISION
LABEL org.opencontainers.image.revision="$HAPPY_REVISION"

FROM nginx:alpine@sha256:df221db836e1754089190208cee7eeda94f233197056426eda74a43ab1abeac2 AS web
ARG HAPPY_REVISION
LABEL org.opencontainers.image.revision="$HAPPY_REVISION"
COPY web/ /usr/share/nginx/html/
