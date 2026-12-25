# DNMP 本地开发环境

默认启动 Nginx 1.31.11、PHP-FPM 8.6.1、MySQL 26.10.0.1 和 Redis 8.12.2。版本核对日期：2026-12-25。需要 Docker Engine（Linux 容器）和支持 `--wait` 的 Docker Compose 插件。

## Linux 一键部署

在使用 systemd 的 Ubuntu 或 Debian 主机上，将仓库放在仅管理员可写的目录（例如 `/opt/dnmp`）。支持 amd64、arm64 的依赖安装，具体组件还需相应架构的镜像。首次部署需联网访问系统软件源、Docker、Node.js 和构建依赖。

```bash
cd /opt/dnmp
sudo bash deploy.sh
```

项目和上级目录须归 root 所有，组和其他用户不可写；请使用可信的完整检出，路径不含空格。仅管理本机 `/var/run/docker.sock`，要求 Docker Engine 24+、Compose 2.24+、Buildx、约 2 GB 主机内存，项目和 Docker 数据目录各至少有 4 GiB 可用空间。构建多个版本或运行 ELK 还需预留更多资源。

首次安装会按需安装 Docker、Compose 和 Buildx，复用 Node.js 22+，否则校验并安装独立的 Node.js 22 到 `/opt/dnmp-node`。已有发行版运行时若缺少可用插件，需要手动补齐。脚本生成 `.env`，按 Compose 最终配置启动核心服务，验证 FastCGI、PHP 扩展、数据库查询、Redis 和面板登录。外部数据库必须可连接。可选组件由面板按需启动。

```bash
sudo cat /etc/dnmp/panel.env       # 查看 PANEL_TOKEN，仅输入等号后面的访问码
sudo bash deploy.sh status
sudo journalctl -u dnmp-panel -n 60
```

在个人电脑运行 `ssh -N -L 127.0.0.1:9876:127.0.0.1:9876 用户名@服务器地址`，打开 `http://127.0.0.1:9876`。端口冲突时使用 `sudo PANEL_PORT=19879 bash deploy.sh`，同时修改隧道两端和浏览器端口。重复部署保留 `.env`、访问码和数据卷，会重建有变更的容器、重启面板。每台主机仅托管一个此类实例。`dnmp-core` 负责开机启动，停止容器请用 `docker compose stop`；禁用开机启动用 `sudo systemctl disable dnmp-core dnmp-panel`。

管理命令统一使用 `sudo bash deploy.sh 命令`：

| 命令 | 行为 |
| --- | --- |
| `check` 或 `--check` | 检查已初始化环境、资源和端口；缺少依赖或 `.env` 时返回非零，不执行安装 |
| `install` / `repair` | 优先验证并复用本地 PHP 镜像，缺失时构建；同步运行中的 Supervisor，重启并验证运行中的网站代理。日志在 `/var/log/dnmp-deploy.log` |
| `update` | 按当前检出重新构建 PHP，并升级脚本安装的独立 Node.js 22；项目代码由管理员自行更新 |
| `backup` / `rollback` | 保存当前配置、核心容器镜像引用和托管服务状态，或恢复最近的有效恢复点 |
| `status` / `uninstall` | 查看状态，或移除两个托管单元；保留运行中的容器、卷、配置、备份和依赖 |

安装直接启动容器，`dnmp-core` 在首次开机前可显示 `enabled / inactive`。容器采用 `unless-stopped`；仅禁用单元或卸载不会阻止 Docker 重启原先运行的容器。如需全部停机，另执行 `sudo docker compose --profile '*' stop`。

部署在重建前创建恢复点，失败时尝试自动恢复。`/var/lib/dnmp` 含敏感配置，`dnmp-backup` 本地镜像标签供恢复使用；不会自动清理，定期核查磁盘，只清理确认过期且未被容器或有效恢复点引用的备份。恢复不包含源码、挂载文件、数据库内容、系统软件和独立 Node.js。升级数据库前请单独做数据备份。手动恢复不会删除备份后新增的容器。

## 手动启动网页管理面板

优先在 Linux 宿主机上使用。安装 Docker Engine、Compose 插件及 Node.js 22 或更高版本，确保启动面板的用户能执行 `docker compose ps`，并能写入项目目录和 `.env`。项目里的 Node.js 容器不能代替宿主机上的 Node.js。

在项目根目录执行（Linux 和 Windows 通用）：

```sh
node init.mjs
node panel/server.mjs
```

Linux 服务器上保持面板进程运行，在个人电脑另开终端执行 `ssh -N -L 127.0.0.1:9876:127.0.0.1:9876 用户名@服务器地址`。浏览器打开下面的本机地址，使用服务器终端显示的访问码，无需用户名。若本机 9876 已占用，服务器用 `PANEL_PORT=19879 node panel/server.mjs` 启动，隧道两端及浏览器也都改用 19879。面板校验请求的 Host，两个端口应一致。

打开 `http://127.0.0.1:9876`，首次用访问码登录，点击右上角 **设置管理密码**，输入当前访问码和两次新密码（8–128 位）。保存后所有会话失效，以后直接用管理密码登录。修改时需验证当前密码。登录会话有效期 12 小时，重启面板需重新登录。无需安装 npm 依赖。面板独立于项目中的 Node.js 容器，关闭终端不会停止已启动的容器。已有 `.env` 不需要重建。

项目根目录的 `.env.panel-password` 只保存随机盐和 scrypt 哈希，请在迁移时保留。忘记密码时，由主机管理员停止面板，将该文件移出项目后重新启动，再用启动访问码设置新密码。设密后原访问码不能登录或管理服务；Linux 一键部署保留 `PANEL_TOKEN` 用于只读状态检查。

- **核心服务**：一键启停 Nginx、PHP、Redis 和 `DB_HOST` 指定的 MySQL 或 MariaDB。外部数据库不参与启停。其余组件按名称搜索或分组管理，支持启停、重启和最近 100 行日志。
- **切换版本**：选择目标版本并确认。Nginx 支持 1.31.11 主线和 1.30.9 稳定线，切换前先启动 PHP。PHP 可选版本见下表。面板按项目、PHP 版本和扩展组合复用本地镜像，仅缺少对应镜像时编译。切换仍会重建容器并检查配置，成功后保存 `.env`。切换 PHP 时同步重建运行中的 Supervisor，并重启已运行的 Nginx、Tengine 和 OpenResty。失败时尝试恢复原版本；首次编译需几分钟，请保持面板进程运行。
- **PHP 扩展**：在组件管理展开 PHP-FPM 的“已加载扩展”，查看当前运行容器的 CLI 模块。选择目标版本后点击“切换”，或直接点击“配置扩展”重建当前版本。勾选所需扩展并确认，验证通过后才会保存。PHP 内置模块及 PDO MySQL、mysqli、mbstring、curl、Redis、OPcache 保留。
- **升级旧项目**：先执行 `docker compose up -d --build --force-recreate php nginx`，其他运行中的代理也需重建以加载新配置。自定义站点须保留 `services/nginx/default.conf` 中的 `/_dnmp_health`。PHP 与 Supervisor 共用按项目和版本标记的镜像，单独用命令行启动 Supervisor 前先执行 `docker compose build php`。
- **验证与恢复**：面板分别显示配置与实测版本。切换前标记原容器镜像，检查新版本、配置和运行中代理的 HTTP → FastCGI 响应，再写入 `.env`。没有运行中的代理时仅检查 PHP。失败时从本地镜像恢复，不重新编译或拉取。恢复也失败时任务详情保留镜像标签。构建限时 30 分钟，其他变更命令限时 5 分钟；取消普通启停后请核对已生效的操作。
- **入口**：访问 phpMyAdmin 时启动 `phpMyAdmin Web`，它会带起 FPM。面板只切换主站 Nginx，不改变管理工具自己的 Web 镜像。可选版本与 CI 构建矩阵由 `panel/versions.json` 管理。
- **远程访问**：在 Docker 主机运行面板，本地执行 `ssh -N -L 9876:127.0.0.1:9876 用户名@服务器` 后访问同一地址。面板只监听回环地址；可通过宿主机环境变量 `PANEL_PORT` 改端口，或通过 `PANEL_TOKEN` 指定随机访问码（24–128 位字母、数字、短横线、下划线）。访问码拥有本项目管理权限，避免写入仓库或公网暴露面板。

设计参考：[Dockge](https://github.com/louislam/dockge) 的 Compose 文件管理方式和 [1Panel](https://github.com/1Panel-dev/1Panel) 的容器管理功能。面板直接使用当前目录的 Compose 文件与 `.env`，仍可使用下列命令行流程。

## 首次运行（Linux）

```sh
git clone https://github.com/xiahuan710/dnmp.git
cd dnmp
node init.mjs
docker compose --profile '*' config -q
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:8080/
docker compose exec -T php php < tests/check.php
node panel/server.mjs
```

`node init.mjs` 在 Linux 下以 0600 权限创建 `.env`，重复执行会保留已有配置。站点和挂载的配置文件需允许容器内对应用户读取；应用需要写入的缓存和上传目录要单独授权。MySQL 的字符集、排序规则和包大小由 `compose.yaml` 的 `mysql.command` 设置。

## 首次运行（Windows PowerShell）

```powershell
git clone https://github.com/xiahuan710/dnmp.git
Set-Location dnmp
./init.ps1
docker compose config -q
docker compose up -d --build --wait
Invoke-RestMethod http://127.0.0.1:8080/
Get-Content -Raw tests/check.php | docker compose exec -T php php
```

首页应显示 `DNMP OK`。第二项检查 PHP 扩展、数据库查询和 Redis 连接。初始化脚本为新项目生成五个独立随机密码。没有 Node.js 和 PowerShell 时，可复制 `.env.example` 为 `.env`，自行填写五个密码，再用命令行管理容器。

旧项目执行 `node init.mjs` 会追加缺失的 `REDIS_ADMIN_PASSWORD`，不会替换已有值。如果该项为空，请手动填写独立密码。执行 `docker compose up -d phpredisadmin` 后，访问 `http://127.0.0.1:8082`，使用 `admin` 和该密码登录。

将项目放入 `www` 或修改 `WEB_ROOT`。PHP 容器工作目录为 `/var/www/html`。Laravel 等框架应挂载整个项目，并将 `services/nginx/default.conf` 的 `root` 改为 `/var/www/html/public`。应用使用 `mysql:3306` 和 `redis:6379`，数据库名、账号和密码通过 `DB_DATABASE`、`DB_USERNAME`、`DB_PASSWORD` 注入。宿主机访问 MySQL 使用 `127.0.0.1:3306`。

## 网站管理

已有环境升级后执行 `docker compose up -d --no-build --wait php nginx` 并重启面板。进入「网站管理 → 添加网站」，填写 `demo.test` 和 `demo/public`，目录会创建在 `sites/demo/public`。本机 hosts 添加 `127.0.0.1 demo.test` 后访问 `http://demo.test:8080/`。默认站点仍使用 `WEB_ROOT`。Linux 默认仅监听回环地址，公网部署需要另行配置入口和域名解析。

主 Nginx 支持多域名、PHP、静态站、SPA 路由、Gzip、请求体大小及静态资源浏览器缓存。PHP 站点共享 PHP-FPM 和 `/srv/sites`，适合同一信任范围的应用；上传还受 PHP 配置限制。停用返回 503，删除只移除配置和对应证书，保留网站目录。保存时校验 Nginx 配置并重载，失败时尝试恢复旧配置。

开启 SSL 时上传 PEM 完整证书链和匹配的未加密私钥，证书需覆盖所有绑定域名。默认地址 `https://demo.test:8443/`。证书需手动续期；修改 `.env` 的 `HTTPS_PORT` 并重建容器后，请重新保存任一网站以更新所有强制跳转端口。备份时同时保存 `sites/` 和 `data/sites/`，后者含私钥，限制读取权限。不要手工编辑生成的 `websites.conf`。

## 复用和切换版本

在面板切换到「容器管理」，可按名称、镜像、容器 ID 或状态筛选本项目的容器，查看端口映射、健康状态和最近 100 行日志。启动、停止、重启和恢复暂停按容器 ID 执行；未创建的服务使用「创建并启动」，按 Compose 配置处理依赖。

PHP 和 Tengine 支持「构建」和「构建并启动」。前者只生成镜像，重启已有容器仍使用原镜像；后者会重新创建容器。PHP 构建并启动时忽略构建缓存，并同步运行中的 Supervisor 和网站代理。Tengine 构建并启动前需先启动 PHP。其他组件使用预构建镜像，可在「组件管理」检查更新。

登录后，组件管理会自动检查更新，也可以点击“检查更新”。面板从 Docker 官方镜像清单和 Docker Hub 查询当前主、次版本分支下匹配镜像类型的最新正式标签，成功结果缓存 10 分钟。选择“更新至…”并确认后才会拉取或构建镜像，验证成功后保存到 `.env`。这不会自动跨分支升级，也不检测同一标签重新发布的镜像。

PHP 和 Nginx 复用版本切换流程，Supervisor 随 PHP 更新。其他镜像组件保留原启停状态；从未创建的组件只拉取镜像并保存配置。数据库、消息队列和搜索服务更新前请备份数据，镜像回退不能撤销数据迁移。Tengine 由固定摘要的源码构建，需手动更新。无法访问上游或没有匹配标签时，面板会显示原因。

其他窗口已保存配置或面板重启后，旧窗口提交切换会被拒绝。请刷新页面后重新选择。旧版 `compose.yaml` 没有 `PHP_EXTENSIONS` 时，面板和部署脚本按原有九项扩展构建，升级配置后才能自选。

面板离线检查运行 `node tests/panel.mjs --offline`。容器集成测试请另建干净项目副本，在该目录导出 `COMPOSE_PROJECT_NAME=dnmp_auditlocal`，执行 `node init.mjs --audit`，保持项目名一致并配置独立端口。运行 `node tests/panel.mjs --cache-only` 前需启动测试 PHP 并准备两个版本的本地镜像。

每个项目使用不同的 `COMPOSE_PROJECT_NAME`、`HTTP_PORT` 和 `MYSQL_PORT`。并行运行可选服务时也要调整对应端口。所有发布端口仅绑定本机。此配置面向开发，Redis 和搜索服务在内部网络免认证。

在面板切换或修改 `.env` 的 `PHP_VERSION`。默认仍使用 8.6.1。

| 构建分支 | PHP_VERSION | Composer |
| --- | --- | --- |
| 常规 | 8.6.1、8.5.14、8.4.29、8.3.38、8.2.37 | 2.11.4 |
| 旧项目兼容（已停止官方支持） | 8.1.34、8.0.30、7.4.33、7.3.33、7.2.34、7.1.33、5.6.40 | 2.2 LTS |

旧版仅用于隔离的兼容测试。使用对应官方 FPM Alpine 基础镜像，由扩展安装器选择兼容版本；首次构建依赖历史软件仓库。PHP 5.6、7.1–7.3 的 mysqlnd 不支持默认 MySQL 的认证方式。请先按下文启动 MariaDB 并设置 `DB_HOST=mariadb`，或配置兼容的外部数据库。切换 PHP 不会自动迁移数据或修改数据库。

`PHP_EXTENSIONS` 留空时使用 `compose.yaml` 中 `&php_extensions` 定义的默认扩展，另可选 `soap`、`xsl`。用短横线分隔，例如 `PHP_EXTENSIONS=gd-zip-soap`；`none` 只保留核心和内置模块。面板会在替换容器前验证实际版本和扩展。旧镜像缺少构建记录或构建文件已变化时，匹配的镜像仍可复用；如需更新，在切换对话框勾选“强制重新编译”。该选项忽略构建缓存。失败时恢复原镜像标签和容器，并复查运行中的网站。

| MySQL 版本 | MYSQL_VERSION | MYSQL_VOLUME |
| --- | --- | --- |
| 默认 | 26.10.0.1 | mysql26 |
| 9.7 | 9.7.4.1 | mysql97 |
| 8.4 | 8.4.13.1 | mysql84 |
| 8.0 兼容 | 8.0.46 | mysql80 |
| 5.7 兼容（amd64） | 5.7.44 | mysql57 |

切换数据库要同时设置版本和卷名。上表之外的版本系列或错误的卷名会阻止 MySQL 启动。面板和部署脚本还会检查实际挂载的项目卷。先导出业务数据库，再导入独立新卷；不要把旧数据目录直接交给另一主版本。账号和密码只在空卷首次初始化时生效。切换后执行 `docker compose up -d --build --force-recreate --wait`。普通 `docker compose down` 保留数据卷。

## MariaDB 与 Node.js

在 `.env` 添加 `COMPOSE_PROFILES=mariadb,node,admin` 后执行 `docker compose up -d --build --wait`，也可在命令行按需选择：

```powershell
docker compose --profile mariadb --profile node up -d --build --wait
Get-Content -Raw tests/check.php | docker compose exec -T -e DB_HOST=mariadb php php
Invoke-RestMethod http://127.0.0.1:3000/
```

MariaDB 13.1.2 与 MySQL 独立存储，可同时启动。容器连接 `mariadb:3306`，宿主机连接 `127.0.0.1:3307`。默认复用 `MYSQL_DATABASE`、`MYSQL_USER`、`MYSQL_PASSWORD`，可在首次启动前独立设置 `MARIADB_ROOT_PASSWORD`。在 `.env` 设置 `DB_HOST=mariadb` 并重新创建 PHP 服务即可切换应用数据库。只使用 MariaDB 时运行 `docker compose up -d --build nginx php redis mariadb`。phpMyAdmin 登录页可选择已启动的数据库。

Node.js 默认挂载 `./www`。没有 `package.json` 时提供版本检查页。有项目时将 `NODE_ROOT` 指向其目录，先执行 `docker compose run --rm node npm ci`（无锁文件用 `npm install`），再执行 `docker compose up -d node`。默认执行 `npm run dev`，用 `NODE_SCRIPT` 改为其他脚本。依赖存入专用卷，避免与宿主机混用。服务应监听 `0.0.0.0`，容器内端口由 `NODE_CONTAINER_PORT` 指定，宿主机端口由 `NODE_PORT` 指定。Vite 项目可将脚本设为 `vite --host 0.0.0.0 --port 5173`，并设 `NODE_CONTAINER_PORT=5173`。

## 镜像选择

使用正式发行版，排除 alpha、beta、RC。Nginx 使用主线正式版，MySQL 使用 Innovation 正式版。常规 PHP-FPM、Supervisor、Tengine 使用 Alpine 3.25；旧版 PHP 和配套 Supervisor 使用对应 PHP 发行时的 Alpine。Nginx、OpenResty、Redis、Memcached、RabbitMQ、Node.js、phpMyAdmin 和 Mongo Express 使用上游 Alpine 镜像。MySQL、MariaDB、MongoDB、Elastic Stack 和 phpRedisAdmin 使用各自上游发行镜像。phpMyAdmin 由独立 Nginx 转发到 PHP-FPM。

PHP 扩展安装器为 2.13.4。常规分支的 Imagick 3.8.1、Memcached 3.4.0 和 Redis 6.4.0 按 `services/php/extensions.sha256` 校验源码后编译，升级时同时更新文件名和摘要。PHP 8.6 额外应用 Imagick #795 和 php-memcached #580 的上游兼容补丁，均固定提交并校验摘要。

## 可选组件

例如 `docker compose --profile admin --profile cache up -d`。停止全部服务用 `docker compose --profile '*' down`。

| Profile | 服务 | 入口或用法 |
| --- | --- | --- |
| admin | phpMyAdmin 5.2.3、phpRedisAdmin 1.29.0 | 本机 8081 用 MySQL 应用账号；8082 用 admin / REDIS_ADMIN_PASSWORD |
| cache | Memcached 1.6.47 | memcached:11211 |
| openresty | OpenResty 1.31.9.1 | 本机 8083 |
| tengine | Tengine 3.2.1 源码构建 | 本机 8084 |
| queue | RabbitMQ 4.4.2 | rabbitmq:5672；管理端 15672，app / RABBIT_PASSWORD |
| mongo | MongoDB 9.0.9、Mongo Express 1.0.2 | mongodb:27017；管理端 8085，admin / MONGO_PASSWORD |
| mariadb | MariaDB 13.1.2 | 本机 3307，独立卷 mariadb13 |
| node | Node.js 26.15.1 LTS | 本机 3000，支持 npm 项目脚本 |
| worker | Supervisor 4.3.0 | 复制 `services/supervisor/worker.conf.example` 为 `worker.conf` 并修改任务命令 |
| elk | Elasticsearch、Logstash、Kibana 9.6.0 | 内网 logstash:5000 按行接收 JSON；本机 5601。需额外内存 |

```powershell
docker compose exec php composer install
docker compose exec nginx nginx -t
docker compose logs --tail 100 php nginx
docker compose ps
```

旧部署的域名、证书、外部网络、站点源码和数据库不属于模板。需要自定义挂载或网络时使用本地 `compose.override.yaml`。升级前先备份，旧版配置可从 Git 历史查看。
