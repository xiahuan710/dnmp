FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl libpcre2-dev zlib1g-dev libssl-dev
WORKDIR /src
RUN curl -fsSL https://codeload.github.com/alibaba/tengine/tar.gz/refs/tags/3.2.1 -o source.tgz \
    && echo 'd1f28b54d1f8b75ea896594312143c79bb2adb95ff6eff5130ad9a9199920f8f  source.tgz' | sha256sum -c - \
    && tar xzf source.tgz --strip-components=1 \
    && ./configure --prefix=/opt/tengine --with-http_ssl_module --with-http_v2_module \
    && make -j2 && make install
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends libpcre2-8-0 libssl3t64 zlib1g && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/tengine /opt/tengine
COPY nginx.conf /opt/tengine/conf/nginx.conf
CMD ["/opt/tengine/sbin/nginx", "-g", "daemon off;"]
