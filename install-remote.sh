#!/usr/bin/env bash
set -euo pipefail

# Zero-dependency 1-line remote installer for Headless Linux (Ubuntu / Debian / CentOS / Arch / NAS / WSL)
# Usage: curl -fsSL https://github.com/MrCKR/pc-mcp/releases/latest/download/install-remote.sh | bash

REPO="${PC_MCP_REPO:-MrCKR/pc-mcp}"
INSTALL_DIR="${PC_MCP_HOME:-$HOME/.pc-mcp/app}"
RUNTIME_DIR="$HOME/.pc-mcp/runtime"
NODE_VERSION="v22.14.0"

if [ "$INSTALL_DIR" = "/" ] || [ "$INSTALL_DIR" = "$HOME" ]; then
  echo "[PC-MCP] Refusing unsafe PC_MCP_HOME=$INSTALL_DIR"
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Installing PC-MCP from github.com/$REPO ..."
mkdir -p "$INSTALL_DIR" "$RUNTIME_DIR"

# 1. Ensure Node.js >= 20 (auto-download official portable Node tarball if missing on bare VPS!)
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "${MAJOR:-0}" -ge 20 ]; then
    NEED_NODE=0
  fi
fi

if [ "$NEED_NODE" -eq 1 ]; then
  if ldd /bin/sh 2>/dev/null | grep -qi musl; then
    echo "[PC-MCP] Alpine/musl detected without Node >= 20. Install nodejs first: apk add --no-cache nodejs"
    exit 1
  fi
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *) echo "[PC-MCP] Unsupported CPU architecture for auto Node install: $ARCH. Please install Node.js >= 20 manually."; exit 1 ;;
  esac

  if command -v xz >/dev/null 2>&1; then
    NODE_EXT="tar.xz"
    TAR_FLAG="-xJf"
  else
    NODE_EXT="tar.gz"
    TAR_FLAG="-xzf"
  fi
  NODE_TAR="node-${NODE_VERSION}-linux-${NODE_ARCH}.${NODE_EXT}"
  echo "==> Node.js >= 20 not found; downloading portable Node ${NODE_VERSION} (${NODE_ARCH})..."
  curl -fsSL --connect-timeout 15 --max-time 300 --retry 3 "https://nodejs.org/dist/${NODE_VERSION}/${NODE_TAR}" -o "${TMP_DIR}/${NODE_TAR}"
  tar "$TAR_FLAG" "${TMP_DIR}/${NODE_TAR}" -C "$RUNTIME_DIR"
  ln -sf "$RUNTIME_DIR/node-${NODE_VERSION}-linux-${NODE_ARCH}/bin/node" "$RUNTIME_DIR/node"
  export PATH="$RUNTIME_DIR/node-${NODE_VERSION}-linux-${NODE_ARCH}/bin:$PATH"
  if [ "$(id -u)" -eq 0 ]; then
    ln -sf "$RUNTIME_DIR/node" /usr/local/bin/node
  else
    mkdir -p "$HOME/.local/bin"
    ln -sf "$RUNTIME_DIR/node" "$HOME/.local/bin/node"
    export PATH="$HOME/.local/bin:$PATH"
  fi
fi

# 2. Resolve latest headless release tarball URL without hitting GitHub API 60/hr rate limit
EFFECTIVE_URL="$(curl -fsSLI --connect-timeout 12 --max-time 30 -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" || true)"
LATEST_TAG="${EFFECTIVE_URL##*/}"
TAR_URL=""
if [[ "$LATEST_TAG" == v* ]]; then
  VER="${LATEST_TAG#v}"
  TAR_URL="https://github.com/${REPO}/releases/download/${LATEST_TAG}/pc-mcp-headless-${VER}.tar.gz"
fi

if [ -z "$TAR_URL" ]; then
  API_JSON="$(curl -fsSL --connect-timeout 12 --max-time 30 "https://api.github.com/repos/${REPO}/releases/latest" || true)"
  TAR_URL="$(printf '%s' "$API_JSON" | grep -Eo 'https://[^"]+pc-mcp-headless-[^"]+\.tar\.gz' | sed -n '1p' || true)"
fi

if [ -z "${TAR_URL:-}" ]; then
  echo "[PC-MCP] Failed to locate pc-mcp-headless tarball in latest GitHub release of ${REPO}."
  exit 1
fi

echo "==> Downloading $TAR_URL ..."
TMP_TAR="${TMP_DIR}/pc-mcp-headless.tar.gz"
STAGE_DIR="${TMP_DIR}/unpacked"
mkdir -p "$STAGE_DIR"
curl -fsSL --connect-timeout 15 --max-time 180 --retry 3 "$TAR_URL" -o "$TMP_TAR"
tar -xzf "$TMP_TAR" --strip-components=1 -C "$STAGE_DIR"

rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
cp -R "$STAGE_DIR"/. "$INSTALL_DIR"/

# 3. Delegate to local installer (sets up CLI symlink, Quick Tunnel & systemd service)
bash "$INSTALL_DIR/install-linux.sh" "$@"
