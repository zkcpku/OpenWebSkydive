#!/usr/bin/env bash
# OpenWebSkydive 一键本地启动脚本
# 用法：
#   ./start.sh               # 自动安装依赖、构建插件、配置本地 Qwen 4B 环境并启动 :8099 服务
#   ./start.sh --browser     # 同上，并自动拉起预装好插件的独立 Chromium 窗口（保留登录态）
#   ./start.sh --setup-only  # 仅完成环境与依赖安装，不启动常驻服务
#   ./start.sh --check       # 检查环境与 :8099 服务连通性后退出

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

OPEN_BROWSER=0
SETUP_ONLY=0
CHECK_ONLY=0
BROWSER_URL=""
SERVER_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --browser)
      OPEN_BROWSER=1
      shift
      ;;
    --url)
      BROWSER_URL="${2:-}"
      OPEN_BROWSER=1
      shift 2
      ;;
    --setup-only)
      SETUP_ONLY=1
      shift
      ;;
    --check)
      CHECK_ONLY=1
      shift
      ;;
    *)
      SERVER_ARGS+=("$1")
      shift
      ;;
  esac
done

log() {
  printf "\033[1;36m[OpenWebSkydive]\033[0m %s\n" "$*"
}

warn() {
  printf "\033[1;33m[OpenWebSkydive]\033[0m %s\n" "$*"
}

# 1. 检查 Node.js 与 pnpm
if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js（需 >= 20）。请先安装 Node.js：https://nodejs.org/" >&2
  exit 1
fi

if command -v pnpm >/dev/null 2>&1; then
  PNPM_CMD=(pnpm)
else
  log "未检测到全局 pnpm，使用 corepack / npx pnpm..."
  PNPM_CMD=(npx --yes pnpm@10)
fi

# 2. 按需安装 JS 依赖与构建 Chrome MV3 插件
if [[ ! -d "node_modules" ]]; then
  log "首次运行：安装前端与网关依赖..."
  "${PNPM_CMD[@]}" install
fi

if [[ ! -f "packages/chrome-extension/dist/manifest.json" ]]; then
  log "构建 Chrome MV3 插件与协议包..."
  "${PNPM_CMD[@]}" build
fi

# 检查本地 :8099 WebSocket 服务是否已就绪
probe_ws_8099() {
  node -e '
    const ws = new WebSocket("ws://127.0.0.1:8099/v1/realtime?duplex=1");
    const t = setTimeout(() => { try { ws.close(); } catch {} process.exit(1); }, 1800);
    ws.onmessage = (ev) => {
      if (String(ev.data).includes("session.created")) {
        clearTimeout(t);
        ws.close();
        process.exit(0);
      }
    };
    ws.onerror = () => { clearTimeout(t); process.exit(1); };
  ' >/dev/null 2>&1
}

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

# 3. 配置本地多模态推理环境
if [[ "$OS_NAME" == "Darwin" && "$ARCH_NAME" == "arm64" ]]; then
  VENV_PY=".venv-mlx/bin/python"
  if [[ ! -x "$VENV_PY" ]] || ! "$VENV_PY" -c "import mlx_vlm, mlx_audio, websockets, PIL" >/dev/null 2>&1; then
    log "初始化 Apple Silicon 本地推理环境 (.venv-mlx)..."
    if command -v uv >/dev/null 2>&1; then
      [[ -d ".venv-mlx" ]] || uv venv .venv-mlx
      uv pip install --python "$VENV_PY" -r requirements-mlx.txt
    else
      python3 -m venv .venv-mlx
      .venv-mlx/bin/pip install --upgrade pip
      .venv-mlx/bin/pip install -r requirements-mlx.txt
    fi
  fi

  # 自动探测 Hugging Face 连通性，国内网络不可达时自动切换 hf-mirror.com
  if [[ -z "${HF_ENDPOINT:-}" ]]; then
    if ! curl -fsSI --connect-timeout 2.5 --max-time 4 "https://huggingface.co" >/dev/null 2>&1; then
      export HF_ENDPOINT="https://hf-mirror.com"
      log "检测到 huggingface.co 连接缓慢，已自动启用国内镜像: HF_ENDPOINT=https://hf-mirror.com"
    fi
  fi
else
  warn "当前系统为 ${OS_NAME}/${ARCH_NAME}（非 macOS Apple Silicon）。"
  warn "插件已构建完成：packages/chrome-extension/dist"
  warn "Linux / Windows NVIDIA GPU 可运行：vllm serve Qwen/Qwen3-VL-4B-Instruct --port 8099"
  warn "或在浏览器侧边栏切换至 Gemini / 百炼 Qwen-Omni / Zero-Server Demo 模式。"
  if [[ "$SETUP_ONLY" -eq 1 || "$CHECK_ONLY" -eq 1 ]]; then
    exit 0
  fi
fi

if [[ "$SETUP_ONLY" -eq 1 ]]; then
  log "环境与插件准备完毕！插件目录：$ROOT_DIR/packages/chrome-extension/dist"
  exit 0
fi

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  if probe_ws_8099; then
    log "检查通过：本地 :8099 全双工服务运行正常，插件已就绪 ($ROOT_DIR/packages/chrome-extension/dist)"
  else
    log "检查通过：环境与插件已就绪（:8099 服务当前未启动）"
  fi
  exit 0
fi

# 4. 启动或复用本地 :8099 推理服务
SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" >/dev/null 2>&1; then
    log "正在关闭本地推理服务 (PID=$SERVER_PID)..."
    kill "$SERVER_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

if probe_ws_8099; then
  log "检测到本地推理服务已在 ws://127.0.0.1:8099/v1/realtime?duplex=1 运行，直接复用。"
elif [[ "$OS_NAME" == "Darwin" && "$ARCH_NAME" == "arm64" ]]; then
  log "正在启动本地 Qwen3-VL-4B + SenseVoiceSmall 全双工服务（首次运行会自动下载约 2.8 GB 4-bit 权重）..."
  if [[ "$OPEN_BROWSER" -eq 1 ]]; then
    .venv-mlx/bin/python scripts/mlx-omni-realtime-server.py "${SERVER_ARGS[@]}" &
    SERVER_PID=$!
    for _ in $(seq 1 180); do
      if probe_ws_8099; then
        break
      fi
      if ! kill -0 "$SERVER_PID" >/dev/null 2>&1; then
        echo "错误：本地推理服务启动失败，请检查上方日志。" >&2
        exit 1
      fi
      sleep 1
    done
  else
    log "插件目录：$ROOT_DIR/packages/chrome-extension/dist"
    log "提示：如需自动拉起预装好插件的浏览器，可运行 ./start.sh --browser"
    exec .venv-mlx/bin/python scripts/mlx-omni-realtime-server.py "${SERVER_ARGS[@]}"
  fi
fi

# 5. 可选：自动打开预装插件的持久化 Chromium 窗口
if [[ "$OPEN_BROWSER" -eq 1 ]]; then
  log "正在拉起预装 OpenWebSkydive 插件的浏览器窗口..."
  if [[ -n "$BROWSER_URL" ]]; then
    node scripts/launch-browser.mjs --url "$BROWSER_URL"
  else
    node scripts/launch-browser.mjs
  fi
fi
