# DNMP 本地开发环境

默认启动 Nginx 1.31.11、PHP-FPM 8.6.1、MySQL 26.10.0.1 和 Redis 8.12.2。版本核对日期：2026-12-25。需要 Docker Engine（Linux 容器）和支持 `--wait` 的 Docker Compose 插件。

## 首次运行

```powershell
git clone https://github.com/xiahuan710/dnmp.git
Set-Location dnmp
./init.ps1
docker compose config -q
docker compose up -d --build --wait
Invoke-RestMethod http://127.0.0.1:8080/
Get-Content -Raw tests/check.php | docker compose exec -T php php
```

首页应显示 `DNMP OK`。第二项检查 PHP 扩展、数据库查询和 Redis 连接。初始化脚本只创建一次 `.env`，生成四个独立随机密码。没有 PowerShell 时，复制 `.env.example` 为 `.env`，自行填写四个密码，建议使用随机十六进制字符串。

将项目放入 `www` 或修改 `WEB_ROOT`。PHP 容器工作目录为 `/var/www/html`。Laravel 等框架应挂载整个项目，并将 `services/nginx/default.conf` 的 `root` 改为 `/var/www/html/public`。应用使用 `mysql:3306` 和 `redis:6379`，数据库名、账号和密码通过 `DB_DATABASE`、`DB_USERNAME`、`DB_PASSWORD` 注入。宿主机访问 MySQL 使用 `127.0.0.1:3306`。

## 复用和切换版本

每个项目使用不同的 `COMPOSE_PROJECT_NAME`、`HTTP_PORT` 和 `MYSQL_PORT`。并行运行可选服务时也要调整对应端口。所有发布端口仅绑定本机。此配置面向开发，Redis 和搜索服务在内部网络免认证。

在 `.env` 修改 `PHP_VERSION`，可选 `8.6.1`、`8.5.14`、`8.4.29`、`8.3.38`、`8.2.37`。共用一个 Dockerfile，内置 Composer 2.11.4、PDO MySQL、mysqli、GD、Imagick、Redis、Memcached、Intl、ZIP 等。旧版 PHP 5.x 至 8.1 未纳入构建矩阵。

| MySQL 版本 | MYSQL_VERSION | MYSQL_VOLUME |
| --- | --- | --- |
| 默认 | 26.10.0.1 | mysql26 |
| 9.7 | 9.7.4.1 | mysql97 |
| 8.4 | 8.4.13.1 | mysql84 |
| 8.0 兼容 | 8.0.46 | mysql80 |
| 5.7 兼容（amd64） | 5.7.44 | mysql57 |

切换数据库要同时设置版本和卷名。先导出业务数据库，再导入独立新卷；不要把旧数据目录直接交给另一主版本。账号和密码只在空卷首次初始化时生效。切换后执行 `docker compose up -d --build --force-recreate --wait`。普通 `docker compose down` 保留数据卷。

## 可选组件

例如 `docker compose --profile admin --profile cache up -d`。停止全部服务用 `docker compose --profile '*' down`。

| Profile | 服务 | 入口或用法 |
| --- | --- | --- |
| admin | phpMyAdmin 5.2.3、phpRedisAdmin 1.29.0 | 本机 8081、8082，MySQL 用应用账号 |
| cache | Memcached 1.6.47 | memcached:11211 |
| openresty | OpenResty 1.31.9.1 | 本机 8083 |
| tengine | Tengine 3.2.1 源码构建 | 本机 8084 |
| queue | RabbitMQ 4.4.2 | rabbitmq:5672；管理端 15672，app / RABBIT_PASSWORD |
| mongo | MongoDB 9.0.9、Mongo Express 1.0.2 | mongodb:27017；管理端 8085，admin / MONGO_PASSWORD |
| node | Node.js 26.15.1 | `docker compose run --rm node npm ci` |
| worker | Supervisor | 复制 `services/supervisor/worker.conf.example` 为 `worker.conf` 并修改任务命令 |
| elk | Elasticsearch、Logstash、Kibana 9.6.0 | 内网 logstash:5000 按行接收 JSON；本机 5601。需额外内存 |

```powershell
docker compose exec php composer install
docker compose exec nginx nginx -t
docker compose logs --tail 100 php nginx
docker compose ps
```

旧部署的域名、证书、外部网络、站点源码和数据库不属于模板。需要自定义挂载或网络时使用本地 `compose.override.yaml`。升级前先备份，旧版配置可从 Git 历史查看。
