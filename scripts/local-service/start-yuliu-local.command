#!/bin/bash
# 双击启动“语流本机服务”（macOS；Linux 可直接 bash 运行）。
# 可选配置：复制 yuliu-local.env.example 为 yuliu-local.env 后修改，这里会自动读取。
# 注意：变量一律写成 ${VAR}，不要让中文紧跟在 $VAR 后面（macOS 自带的 bash 3.2 会把中文当成变量名的一部分）。
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "${HERE}/../.." && pwd)"
cd "${ROOT}"

if [ -f "${HERE}/yuliu-local.env" ]; then
  set -a
  . "${HERE}/yuliu-local.env"
  set +a
fi

if ! command -v node >/dev/null 2>&1; then
  echo "没有找到 Node.js（需要 22 或以上），请先安装：https://nodejs.org"
  read -r -p "按回车关闭" _
  exit 1
fi

node "${ROOT}/scripts/local-service/yuliu-local.mjs" "$@" || {
  status=$?
  echo
  echo "本机服务已退出（代码 ${status}）。看上面的提示修改后再试。"
  read -r -p "按回车关闭" _
  exit "${status}"
}
