ARG PHP_VERSION=8.6.1
ARG PHP_STAGE=php-${PHP_VERSION}
ARG PHP_EXTENSIONS
FROM composer:2.11.4 AS composer
FROM mlocati/php-extension-installer:2.13.4 AS installer
FROM php:${PHP_VERSION}-fpm-alpine3.25 AS modern
ARG PHP_EXTENSIONS
COPY --from=installer /usr/bin/install-php-extensions /usr/local/bin/
RUN apk add --no-cache supervisor unzip git \
    && mkdir -p /etc/supervisor/conf.d \
    && install-php-extensions pdo_mysql mysqli mbstring curl $(echo "$PHP_EXTENSIONS" | tr '-' '\n' | grep -Ex 'gd|exif|zip|intl|bcmath|pcntl|sockets|soap|xsl') \
    && if [ "$(php -r 'echo PHP_VERSION_ID;')" -lt 80500 ]; then install-php-extensions opcache; fi \
    && cp "$PHP_INI_DIR/php.ini-development" "$PHP_INI_DIR/php.ini"
COPY extensions.sha256 /tmp/extensions.sha256
# PHP 8.6 的官方镜像不再提供 pecl，直接构建已校验的正式发行包。
RUN set -eu; \
    apk add --no-cache imagemagick-libs libmemcached-libs; \
    apk add --no-cache --virtual .ext-build $PHPIZE_DEPS linux-headers imagemagick-dev libmemcached-dev cyrus-sasl-dev zlib-dev; \
    cd /tmp; \
    apply_fix() { \
      curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 "https://github.com/$1.diff" -o /tmp/fix.diff; \
      echo "$2  /tmp/fix.diff" | sha256sum -c -; \
      git -C "${archive%.tgz}" apply /tmp/fix.diff; \
    }; \
    while read -r digest archive; do \
      case "-$PHP_EXTENSIONS-" in *-"${archive%%-*}"-*) ;; *) [ "${archive%%-*}" = redis ] || continue ;; esac; \
      curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 "https://pecl.php.net/get/$archive" -o "$archive"; \
      echo "$digest  $archive" | sha256sum -c -; \
      tar xzf "$archive"; \
      if [ "$(php -r 'echo PHP_VERSION_ID;')" -ge 80600 ]; then \
        case "$archive" in \
          imagick-3.8.1.tgz) apply_fix Imagick/imagick/commit/b580a705e2c879924bfaee2e1ed3a93c9cb3fcfb 766fcf27b0371c08af9cecf045df29afb7bbda458b03d6e9ce755c9f7791dc4f ;; \
          memcached-3.4.0.tgz) apply_fix php-memcached-dev/php-memcached/commit/3c73b4f0abe5bbfbbbe686f44a8ae52fcd3e67ee baef63e2fed0e969a1113dc1ad7e1c223e70f0764637bff142143b2ee0c79c78 ;; \
        esac; \
      fi; \
      (cd "${archive%.tgz}" && phpize && ./configure && make -j2 && make install) </dev/null; \
      docker-php-ext-enable "${archive%%-*}"; \
      rm -rf "${archive%.tgz}" "$archive"; \
    done < extensions.sha256; \
    apk del .ext-build; \
    php -r 'if (!extension_loaded("redis")) exit(1);'
COPY --from=composer /usr/bin/composer /usr/local/bin/composer

FROM composer:2.2 AS composer22
FROM php:${PHP_VERSION}-fpm-alpine AS legacy
ARG PHP_EXTENSIONS
COPY --from=installer /usr/bin/install-php-extensions /usr/local/bin/
COPY --from=composer /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN apk add --no-cache supervisor unzip git \
    && mkdir -p /etc/supervisor/conf.d \
    && IPE_PROCESSOR_COUNT=2 install-php-extensions pdo_mysql mysqli mbstring curl opcache redis $(echo "$PHP_EXTENSIONS" | tr '-' '\n' | grep -Ex 'gd|exif|zip|intl|bcmath|pcntl|sockets|soap|xsl|imagick|memcached') \
    && cp "$PHP_INI_DIR/php.ini-development" "$PHP_INI_DIR/php.ini"
COPY --from=composer22 /usr/bin/composer /usr/local/bin/composer

FROM legacy AS php-5.6.40
FROM legacy AS php-7.1.33
FROM legacy AS php-7.2.34
FROM legacy AS php-7.3.33
FROM legacy AS php-7.4.33
FROM legacy AS php-8.0.30
FROM legacy AS php-8.1.34
FROM modern AS php-8.2.37
FROM modern AS php-8.3.38
FROM modern AS php-8.4.29
FROM modern AS php-8.5.14
FROM modern AS php-8.6.1
FROM ${PHP_STAGE}
ARG PHP_EXTENSIONS
ARG DNMP_RECIPE=unknown
LABEL dnmp.php.recipe=$DNMP_RECIPE
ENV DNMP_PHP_EXTENSIONS=$PHP_EXTENSIONS
RUN test -n "$PHP_EXTENSIONS" && php -r 'foreach (explode("-", getenv("DNMP_PHP_EXTENSIONS")) as $ext) if ($ext !== "none" && !extension_loaded($ext)) exit(1);'
COPY supervisord.conf /etc/supervisor/supervisord.conf
COPY local.ini /usr/local/etc/php/conf.d/zz-local.ini
WORKDIR /var/www/html
