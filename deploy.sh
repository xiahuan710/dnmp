#!/usr/bin/env bash
set -Eeuo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/dnmp-node/bin
action=${1:-install}
case "$action" in
  --check) action=check ;;
  install|check|update|repair|status|backup|rollback|uninstall|boot) ;;
  *) echo "用法：sudo bash deploy.sh [install|check|update|repair|status|backup|rollback|uninstall]" >&2; exit 2 ;;
esac
(( $# <= 1 )) || exit 2
fail() { echo "部署失败：$*" >&2; exit 1; }
trap 'echo "部署中断：第 $LINENO 行，请检查上方错误后重试。" >&2' ERR
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=$(pwd -P)
export DNMP_DEPLOY_ROOT="$root" HOME=/root
[[ $EUID == 0 ]] || fail "请使用 sudo bash deploy.sh"
[[ -f compose.yaml && -f init.mjs && -f panel/server.mjs ]] || fail "请在完整的 DNMP 仓库中运行"
[[ $root =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail "项目路径请使用英文、数字、点、横线或下划线"
# shellcheck source=/dev/null
. /etc/os-release
case "$ID" in
  ubuntu|debian) ;;
  *) fail "自动安装目前支持 Ubuntu 和 Debian" ;;
esac
arch=$(dpkg --print-architecture)
case "$arch" in
  amd64) node_arch=x64 ;;
  arm64) node_arch=arm64 ;;
  *) fail "不支持的架构：$arch" ;;
esac
echo "项目：$root，系统：$PRETTY_NAME，架构：$arch"
[[ ${DOCKER_HOST:-unix:///var/run/docker.sock} == unix:///var/run/docker.sock && -z ${DOCKER_CONTEXT:-}${COMPOSE_FILE:-}${COMPOSE_PROJECT_NAME:-} ]] || fail "请取消 Docker 远程目标和 Compose 覆盖变量"
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONFIG COMPOSE_PROFILES COMPOSE_ENV_FILES NODE_OPTIONS DOCKER_API_VERSION BUILDX_BUILDER
for file in /etc/dnmp /etc/dnmp/panel.env /var/lib/dnmp /var/log/dnmp-deploy.log /opt/dnmp-node /opt/dnmp-node/bin /opt/dnmp-node/bin/node /run/dnmp-deploy.lock; do
  [[ ! -L $file ]] || fail "不允许符号链接：$file"
  if [[ -e $file ]]; then
    [[ $(stat -c %u "$file") == 0 && -z $(find "$file" -maxdepth 0 -perm /022 -print) ]] || fail "请检查所有者和写权限：$file"
  fi
done
parent=$root
while [[ $parent != / ]]; do
  [[ $(stat -c %u "$parent") == 0 && -z $(find "$parent" -maxdepth 0 -perm /022 -print) ]] || fail "目录须由 root 拥有且其他用户不可写：$parent"
  parent=$(dirname "$parent")
done
unsafe=$(find deploy.sh deploy.mjs init.mjs panel services tests compose.yaml .env.example \
  \( -type l -o ! -user root -o -perm /022 \) -print -quit)
[[ -z $unsafe ]] || fail "请检查所有者、写权限或符号链接：$unsafe"
for file in .env .env.panel-password compose.override.yaml compose.override.yml .env.example; do
  [[ ! -L $file ]] || fail "不允许符号链接：$file"
  if [[ -e $file ]]; then
    [[ -f $file && $(stat -c %u "$file") == 0 && -z $(find "$file" -perm /022 -print) ]] || fail "配置文件所有者或权限不正确：$file"
  fi
done
node_path() {
  local bin
  for bin in "$(command -v node || true)" /opt/dnmp-node/bin/node; do
    if [[ -x $bin ]] && "$bin" -e 'process.exit(+process.versions.node.split(".")[0]>=22?0:1)'; then
      echo "$bin"; return 0
    fi
  done
  return 1
}
resources() {
  local dir free ram
  ram=$(awk '/MemTotal:/{print $2}' /proc/meminfo)
  (( ram >= 1800000 )) || fail "可用主机内存规格不足 2 GB"
  for dir in "$root" "$(docker info --format '{{.DockerRootDir}}')"; do
    free=$(df -Pk "$dir" | awk 'END{print $4}')
    (( free >= 4194304 )) || fail "$dir 可用空间不足 4 GiB"
  done
}
if [[ $action == check ]]; then
  missing=0
  for cmd in docker systemctl flock; do command -v "$cmd" || { echo "未找到 $cmd"; missing=1; }; done
  node_path || { echo "需要 Node.js 22+"; missing=1; }
  [[ -d /run/systemd/system ]] || { echo "未运行 systemd"; missing=1; }
  (( missing == 0 )) || exit 1
  docker buildx version
  [[ $(docker info --format '{{.OSType}}') == linux ]] || fail "本机 Docker 引擎不可用"
  resources
  [[ -f .env ]] || fail "尚未初始化 .env；首次安装请执行 sudo bash deploy.sh install"
  "$(node_path)" deploy.mjs check
  exit 0
fi
[[ -d /run/systemd/system ]] || fail "需要使用 systemd 的 Linux 主机"
if [[ -f /etc/dnmp/adopt.json && $action != status ]]; then
  fail "本机已原地接管现有容器，请通过接管面板维护；标准部署会创建其他实例"
fi
umask 077
exec 9>/run/dnmp-deploy.lock
flock -n 9 || fail "另一个部署任务正在运行"
install -d -m 0700 /var/lib/dnmp /etc/dnmp
touch /var/log/dnmp-deploy.log
chmod 600 /var/log/dnmp-deploy.log
exec > >(tee -a /var/log/dnmp-deploy.log) 2>&1
echo "$(date -Is) $action $root"
for unit in dnmp-panel dnmp-core; do
  file="/etc/systemd/system/$unit.service"
  [[ ! -L $file ]] || fail "不允许符号链接：$file"
  if [[ -e $file ]]; then
    grep -Fxq "# DNMP deploy: $root" "$file" || fail "$file 已由其他项目使用"
  fi
done
if [[ $action == status || $action == backup || $action == rollback || $action == uninstall || $action == boot ]]; then
  node_bin=$(node_path) || fail "请先运行 repair 安装 Node.js"
  "$node_bin" deploy.mjs "$action"
  exit 0
fi
port=${PANEL_PORT:-9876}
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail "PANEL_PORT 无效"
export DEBIAN_FRONTEND=noninteractive
tmp=$(mktemp -d)
trap 'rm -f "$tmp"/{node.tar.xz,SHASUMS256.txt,docker.asc,unit}; rmdir "$tmp"' EXIT
echo "1/4 检查系统依赖和 Docker"
apt_install() {
  local opts=(-o Acquire::Retries=3 -o Acquire::https::Timeout=30 -o Acquire::http::Timeout=30)
  apt-get "${opts[@]}" update
  apt-get "${opts[@]}" install --no-remove -y --no-install-recommends "$@"
}
fetch() { curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 "$@"; }
for pkg in ca-certificates curl xz-utils libstdc++6; do
  if [[ $(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true) != 'install ok installed' ]]; then
    apt_install ca-certificates curl xz-utils libstdc++6
    break
  fi
done
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1 || ! docker buildx version >/dev/null 2>&1; then
  packages=$(dpkg-query -W -f='${Status}\n' docker.io podman-docker containerd runc 2>/dev/null || true)
  if [[ $(dpkg-query -W -f='${Status}' docker.io 2>/dev/null || true) == 'install ok installed' ]]; then
    plugins=()
    if ! docker buildx version >/dev/null 2>&1; then plugins+=(docker-buildx); fi
    if ! docker compose version >/dev/null 2>&1; then
      if [[ $ID == ubuntu ]]; then plugins+=(docker-compose-v2); else
        dpkg --compare-versions "$VERSION_ID" ge 13 || fail "请先为现有 docker.io 安装 Compose v2 插件，旧版 docker-compose 不适用"
        plugins+=(docker-compose)
      fi
    fi
    if (( ${#plugins[@]} )); then apt_install "${plugins[@]}"; fi
  elif [[ $packages == *'install ok installed'* ]]; then
    fail "已有独立运行时，请先补齐 Docker Engine、Compose 和 Buildx；不会自动卸载已有软件"
  else
  repo="https://download.docker.com/linux/$ID"
  install -d -m 0755 /etc/apt/keyrings
  fetch "$repo/gpg" -o "$tmp/docker.asc"
  install -m 0644 "$tmp/docker.asc" /etc/apt/keyrings/docker.asc
  if ! grep -qsF "$repo" /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; then
    echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] $repo ${VERSION_CODENAME} stable" > "$tmp/unit"
    install -m 0644 "$tmp/unit" /etc/apt/sources.list.d/dnmp-docker.list
  fi
  apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
fi
systemctl enable --now docker
[[ $(docker info --format '{{.OSType}}') == linux ]] || fail "本机 Docker 引擎不可用"
docker compose version
docker buildx version
resources

echo "2/4 准备 Node.js 和面板配置"
node_bin=$(node_path || true)
if [[ -z $node_bin || ( $action == update && $node_bin == /opt/dnmp-node/bin/node ) ]]; then
  node_bin=/opt/dnmp-node/bin/node
  (
    base=https://nodejs.org/dist/latest-v22.x
    fetch "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    read -r digest archive < <(awk -v end="-linux-$node_arch.tar.xz" 'index($2,end){print $1,$2;exit}' "$tmp/SHASUMS256.txt")
    [[ $archive == node-v22.*-linux-"$node_arch".tar.xz ]] || fail "Node.js 清单错误"
    fetch "$base/$archive" -o "$tmp/node.tar.xz"
    echo "$digest  $tmp/node.tar.xz" | sha256sum -c -
    install -d -m 0755 /opt/dnmp-node/bin
    tar -xJOf "$tmp/node.tar.xz" "${archive%.tar.xz}/bin/node" > "$tmp/unit"
    chmod 755 "$tmp/unit"
    "$tmp/unit" --version
    install -m 0755 "$tmp/unit" "$node_bin.new"
    mv -f "$node_bin.new" "$node_bin"
  )
fi
"$node_bin" init.mjs
chmod 600 .env
settings=/etc/dnmp/panel.env
if [[ ! -e $settings ]]; then
  (umask 077; "$node_bin" -e 'console.log("PANEL_TOKEN="+require("crypto").randomBytes(32).toString("hex"))' > "$settings")
fi
chmod 600 "$settings"
if [[ $(awk 'END{print NR}' "$settings") != 1 ]] || ! grep -Eq '^PANEL_TOKEN=[a-zA-Z0-9_-]{24,128}$' "$settings"; then
  fail "请检查 $settings 中的访问码"
fi
if [[ -z ${PANEL_PORT:-} && -f /etc/systemd/system/dnmp-panel.service ]]; then
  port=$(sed -n 's/^Environment=PANEL_PORT=//p' /etc/systemd/system/dnmp-panel.service)
fi
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || fail "请显式指定 PANEL_PORT"
PANEL_PORT=$port "$node_bin" deploy.mjs "$action"
