#!/usr/bin/env bash
set -euo pipefail

# Zero-dependency 1-line remote installer for Headless Linux (Ubuntu / Debian / CentOS / Arch / NAS / WSL)
# Usage: curl -fsSL https://github.com/MrCKR/pc-mcp/releases/latest/download/install-remote.sh | bash

REPO="${PC_MCP_REPO:-MrCKR/pc-mcp}"
INSTALL_DIR="${PC_MCP_HOME:-$HOME/.pc-mcp/app}"
RUNTIME_DIR="$HOME/.pc-mcp/runtime"
NODE_VERSION="v22.14.0"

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
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *) echo "[PC-MCP] Unsupported CPU architecture for auto Node install: $ARCH. Please install Node.js >= 20 manually."; exit 1 ;;
  esac
  NODE_TAR="node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  echo "==> Node.js >= 20 not found; downloading portable Node ${NODE_VERSION} (${NODE_ARCH})..."
  curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${NODE_TAR}" -o "/tmp/${NODE_TAR}"
  tar -xJf "/tmp/${NODE_TAR}" -C "$RUNTIME_DIR"
  rm -f "/tmp/${NODE_TAR}"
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

# 2. Fetch latest headless release tarball from GitHub Releases
TAR_URL="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | grep -Eo 'https://[^"]+pc-mcp-headless-[^"]+\.tar\.gz' | head -n 1)"
if [ -z "${TAR_URL:-}" ]; then
  echo "[PC-MCP] Failed to locate pc-mcp-headless tarball in latest GitHub release of ${REPO}."
  exit 1
fi

echo "==> Downloading $TAR_URL ..."
TMP_TAR="/tmp/pc-mcp-headless.tar.gz"
curl -fsSL "$TAR_URL" -o "$TMP_TAR"
rm -rf "$INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
tar -xzf "$TMP_TAR" --strip-components=1 -C "$INSTALL_DIR"
rm -f "$TMP_TAR"

# 3. Delegate to local installer (sets up CLI symlink, Quick Tunnel & systemd service)
bash "$INSTALL_DIR/install-linux.sh" "${1:-quick}"
