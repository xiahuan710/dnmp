FROM alpine:3.25.1 AS build
RUN apk add --no-cache build-base linux-headers curl pcre2-dev zlib-dev openssl-dev
WORKDIR /src
RUN curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 https://codeload.github.com/alibaba/tengine/tar.gz/refs/tags/3.2.1 -o source.tgz \
    && echo 'd1f28b54d1f8b75ea896594312143c79bb2adb95ff6eff5130ad9a9199920f8f  source.tgz' | sha256sum -c - \
    && tar xzf source.tgz --strip-components=1 \
    && ./configure --prefix=/opt/tengine --sbin-path=/opt/tengine/sbin/tengine --conf-path=/opt/tengine/conf/nginx.conf --with-http_ssl_module --with-http_v2_module \
    && make -j2 && make install
FROM alpine:3.25.1
RUN apk add --no-cache pcre2 libssl3 zlib
COPY --from=build /opt/tengine /opt/tengine
COPY nginx.conf /opt/tengine/conf/nginx.conf
RUN /opt/tengine/sbin/tengine -V
CMD ["/opt/tengine/sbin/tengine", "-g", "daemon off;"]
