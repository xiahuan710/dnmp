ARG PHP_VERSION=8.6.1
FROM composer:2.11.4 AS composer
FROM mlocati/php-extension-installer:2.13.4 AS installer
FROM php:${PHP_VERSION}-fpm-alpine3.25
COPY --from=installer /usr/bin/install-php-extensions /usr/local/bin/
RUN apk add --no-cache supervisor unzip git \
    && mkdir -p /etc/supervisor/conf.d \
    && install-php-extensions pdo_mysql mysqli mbstring gd curl exif zip intl bcmath pcntl sockets \
    && if [ "$(php -r 'echo PHP_VERSION_ID;')" -lt 80500 ]; then install-php-extensions opcache; fi \
    && cp "$PHP_INI_DIR/php.ini-development" "$PHP_INI_DIR/php.ini"
COPY extensions.sha256 /tmp/extensions.sha256
# PHP 8.6 的官方镜像不再提供 pecl，直接构建已校验的正式发行包。
RUN set -eu; \
    apk add --no-cache imagemagick-libs libmemcached-libs; \
    apk add --no-cache --virtual .ext-build $PHPIZE_DEPS linux-headers imagemagick-dev libmemcached-dev cyrus-sasl-dev zlib-dev; \
    cd /tmp; \
    while read -r digest archive; do \
      curl -fsSL --retry 3 "https://pecl.php.net/get/$archive" -o "$archive"; \
      echo "$digest  $archive" | sha256sum -c -; \
      tar xzf "$archive"; \
      (cd "${archive%.tgz}" && phpize && ./configure && make -j2 && make install) </dev/null; \
      docker-php-ext-enable "${archive%%-*}"; \
      rm -rf "${archive%.tgz}" "$archive"; \
    done < extensions.sha256; \
    apk del .ext-build; \
    php -r 'foreach (["imagick","redis","memcached"] as $ext) if (!extension_loaded($ext)) exit(1);'
COPY supervisord.conf /etc/supervisor/supervisord.conf
COPY --from=composer /usr/bin/composer /usr/local/bin/composer
COPY local.ini /usr/local/etc/php/conf.d/zz-local.ini
WORKDIR /var/www/html
