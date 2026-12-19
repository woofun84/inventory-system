#!/usr/bin/env bash
#
# 部署脚本：本地打包 → 上传 → 远端「先删仓库已移除的文件，再解压」→ 重启 → 健康检查
#
# 解决的坑：
#   git archive 解压只覆盖同名文件，不会删除仓库里已经删掉的文件。此前删掉 6 份 docs
#   报告后部署，服务器 docs/ 仍残留旧文件，只能靠人工 ssh 上去 rm。
#   本脚本在远端维护一份「上次部署的文件清单」，每次先删掉「旧清单有、新包没有」的文件，
#   删除范围严格限定在清单内（只含曾部署过的代码文件），不会碰 .env / backups /
#   uploads / 数据库等运行时文件。
#
# 用法：
#   DEPLOY_PASS=服务器密码 bash tools/deploy.sh
#   DEPLOY_PASS=密码 DRY_RUN=1 bash tools/deploy.sh        # 只列出会删哪些文件，不执行
#   DEPLOY_PASS=密码 NO_RESTART=1 bash tools/deploy.sh     # 仅同步文件，不重启服务
#   （构建模式）服务器上存在 ~/.use-build 时：构建并补传 public/dist，
#                 且打包时排除 public/js、public/css（源码不上服务器）
#
# 可用环境变量覆盖：
#   DEPLOY_HOST   默认 woo@192.168.100.10
#   DEPLOY_DIR    默认 /home/woo/inventory-system
#   DEPLOY_HEALTH 默认 https://192.168.100.10
#
set -euo pipefail

HOST=${DEPLOY_HOST:-woo@192.168.100.10}
APP_DIR=${DEPLOY_DIR:-/home/woo/inventory-system}
HEALTH_URL=${DEPLOY_HEALTH:-https://192.168.100.10}
DEPLOY_HOME=${DEPLOY_HOME:-$(dirname "$APP_DIR")}
MANIFEST=${DEPLOY_HOME}/.deploy-manifest        # 放在代码目录外，避免被清理逻辑误删
DRY_RUN=${DRY_RUN:-0}
NO_RESTART=${NO_RESTART:-0}

die() { echo "错误: $*" >&2; exit 1; }

[ -n "${DEPLOY_PASS:-}" ] || die "请设置 DEPLOY_PASS 环境变量（服务器 SSH / sudo 密码）"
command -v ssh >/dev/null || die "未找到 ssh"

# ---------- SSH 密码注入（用 SSH_ASKPASS，不把密码写进命令行） ----------
# 注意：Git Bash 下 mktemp 返回 Windows 路径，而某些 shell 会把 rm 包成安全函数
# 拒绝含盘符的路径，因此本地清理统一用 `command rm` 绕过包装函数。
ASKPASS=$(mktemp)
printf '#!/bin/sh\nprintf "%%s\\n" %s\n' "$(printf '%q' "$DEPLOY_PASS")" > "$ASKPASS"
chmod +x "$ASKPASS"
trap 'command rm -f "$ASKPASS" "${PKG:-}" "${DISTPKG:-}" 2>/dev/null || true' EXIT
export SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"
# 专用 known_hosts：首次连接用 accept-new 接受新主机，之后密钥变更会拒绝（防中间人攻击）
SSH_KNOWN_HOSTS="${DEPLOY_HOME}/.ssh-known_hosts"
mkdir -p "$(dirname "$SSH_KNOWN_HOSTS")"
SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$SSH_KNOWN_HOSTS")

# ---------- 1. 前置检查 ----------
cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain)" ]; then
  git status --short
  die "工作区有未提交改动，请先提交（部署包取自 HEAD，未提交的改动不会上传）"
fi
REV=$(git rev-parse --short HEAD)
echo "▶ 部署 $REV"

# ---------- 2. 打包并上传 ----------
# 构建模式标记：服务器存在 ~/.use-build 时，服务读 public/dist，
# 源码目录（public/js、public/css）不再上传 —— 服务器磁盘上不留明文源码，
# 且上面「先删后解压」会把上一轮部署过的源文件一并清掉。回滚源码模式时删掉标记再部署即可。
BUILD_MODE=0
if [ "$(ssh "${SSH_OPTS[@]}" "$HOST" "test -f \"${DEPLOY_HOME}/.use-build\" && echo 1 || echo 0")" = "1" ]; then
  BUILD_MODE=1
fi
PKG=$(mktemp -t deploy-XXXXXX.tar.gz)
if [ "$BUILD_MODE" = "1" ]; then
  git archive --format=tar.gz -o "$PKG" HEAD -- . ':(exclude)public/js' ':(exclude)public/css'
  echo "▶ 打包完成 $(du -h "$PKG" | cut -f1)（构建模式：已排除 public/js、public/css）"
else
  git archive --format=tar.gz -o "$PKG" HEAD
  echo "▶ 打包完成 $(du -h "$PKG" | cut -f1)"
fi
cat "$PKG" | ssh "${SSH_OPTS[@]}" "$HOST" "cat > /tmp/deploy.tar.gz"
echo "▶ 上传完成"

# ---------- 3. 远端同步（核心：先删后解压） ----------
ssh "${SSH_OPTS[@]}" "$HOST" \
  "APP_DIR=$(printf '%q' "$APP_DIR") MANIFEST=$(printf '%q' "$MANIFEST") DRY_RUN=$(printf '%q' "$DRY_RUN") bash -s" <<'REMOTE'
set -euo pipefail
cd "$APP_DIR"

# 新包文件清单（tar 里目录以 / 结尾，这里只要文件）
tar -tzf /tmp/deploy.tar.gz | grep -v '/$' | LC_ALL=C sort > /tmp/new-list.txt
NEW_COUNT=$(wc -l < /tmp/new-list.txt)

# 删除「上次部署有、这次没有」的文件 —— 严格限定在旧清单内
DELETED=0
if [ -f "$MANIFEST" ]; then
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    if ! grep -qxF "$f" /tmp/new-list.txt; then
      echo "  删除 $f"
      [ "$DRY_RUN" = "1" ] || rm -f "$f"
      DELETED=$((DELETED + 1))
    fi
  done < "$MANIFEST"
else
  echo "  （无历史清单，本次不删除任何文件；部署后自动建立基线）"
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "DRY_RUN：将删除 $DELETED 个文件，未做任何改动"
  rm -f /tmp/deploy.tar.gz /tmp/new-list.txt
  exit 0
fi

# 清理删除后留下的空目录（只清代码目录内的，不碰 backups/uploads）
find . -mindepth 1 -type d -empty -not -path './node_modules*' -delete 2>/dev/null || true

tar -xzf /tmp/deploy.tar.gz
cp /tmp/new-list.txt "$MANIFEST"
rm -f /tmp/deploy.tar.gz /tmp/new-list.txt
echo "  已删除 $DELETED 个过期文件，同步 $NEW_COUNT 个文件"
REMOTE

# ---------- 3.5 构建模式：源码同步后重建产物 ----------
# dist 不进 git、也不在部署清单里（所以不会被上面的清理删掉），必须在本地构建后补传，
# 否则源码更新了、dist 还是旧的，页面会停留在上一次构建的版本。
if [ "$DRY_RUN" != "1" ] && [ "$BUILD_MODE" = "1" ]; then
  echo "▶ 构建模式：本地构建并上传 public/dist"
  npm run build >/dev/null || die "本地构建失败，已中止部署（服务未重启）"
  echo "  $(node -p "require('./public/dist/manifest.json')['app.js']")"
  DISTPKG=$(mktemp -t dist-XXXXXX.tgz)
  tar -czf "$DISTPKG" -C public dist
  cat "$DISTPKG" | ssh "${SSH_OPTS[@]}" "$HOST" "cat > /tmp/dist.tgz"
  ssh "${SSH_OPTS[@]}" "$HOST" \
    "cd $(printf '%q' "$APP_DIR") && rm -rf public/dist && tar -xzf /tmp/dist.tgz -C public && rm -f /tmp/dist.tgz"
  command rm -f "$DISTPKG"
fi

# ---------- 4. 重启（密码走 stdin，不出现在进程列表） ----------
if [ "$NO_RESTART" != "1" ] && [ "$DRY_RUN" != "1" ]; then
  echo "▶ 重启服务"
  printf '%s\n' "$DEPLOY_PASS" | ssh "${SSH_OPTS[@]}" "$HOST" \
    "sudo -S systemctl restart inventory 2>/dev/null; sleep 3; systemctl is-active inventory"
fi

# ---------- 5. 健康检查 ----------
if [ "$DRY_RUN" != "1" ]; then
  echo "▶ 健康检查"
  ssh "${SSH_OPTS[@]}" "$HOST" \
    "curl -sk -o /dev/null -w '  index:%{http_code} ' $HEALTH_URL/; \
     curl -sk -o /dev/null -w 'health:%{http_code}\n' $HEALTH_URL/api/health"
fi

echo "✔ 部署完成 $REV"
