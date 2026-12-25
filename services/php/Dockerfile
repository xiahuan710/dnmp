ARG PHP_VERSION=8.6.1
FROM composer:2.11.4 AS composer
FROM mlocati/php-extension-installer:2.13.4 AS installer
FROM php:${PHP_VERSION}-fpm
COPY --from=installer /usr/bin/install-php-extensions /usr/local/bin/
RUN apt-get update && apt-get install -y --no-install-recommends supervisor unzip git \
    && rm -rf /var/lib/apt/lists/* \
    && install-php-extensions pdo_mysql mysqli mbstring gd curl imagick memcached redis exif zip intl bcmath pcntl sockets \
    && if [ "$(php -r 'echo PHP_VERSION_ID;')" -lt 80500 ]; then install-php-extensions opcache; fi \
    && cp "$PHP_INI_DIR/php.ini-development" "$PHP_INI_DIR/php.ini"
COPY --from=composer /usr/bin/composer /usr/local/bin/composer
COPY local.ini /usr/local/etc/php/conf.d/zz-local.ini
WORKDIR /var/www/html
