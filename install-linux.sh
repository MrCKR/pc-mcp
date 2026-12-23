#!/usr/bin/env bash
set -euo pipefail

# One-step Headless Linux installer for PC-MCP (zero external npm packages needed!)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLI_JS="$ROOT_DIR/src/cli.js"

if ! command -v node >/dev/null 2>&1; then
  echo "[PC-MCP] Error: Node.js (>= 20) is required. Install Node 20/22/24 first (e.g. curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs)."
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[PC-MCP] Error: Node.js >= 20 is required (found $(node -v))."
  exit 1
fi

chmod +x "$CLI_JS"

# Link `pc-mcp` into PATH
if [ "$(id -u)" -eq 0 ]; then
  ln -sf "$CLI_JS" /usr/local/bin/pc-mcp
  BIN_TARGET="/usr/local/bin/pc-mcp"
else
  mkdir -p "$HOME/.local/bin"
  ln -sf "$CLI_JS" "$HOME/.local/bin/pc-mcp"
  BIN_TARGET="$HOME/.local/bin/pc-mcp"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc" ;;
  esac
fi

echo "[PC-MCP] Linked CLI -> $BIN_TARGET"

# Default to Quick Tunnel if no tunnel mode was configured yet, unless --no-tunnel passed
TUNNEL_ARG="${1:-quick}"
if [ "$TUNNEL_ARG" = "quick" ]; then
  node "$CLI_JS" tunnel quick
fi

if command -v systemctl >/dev/null 2>&1; then
  node "$CLI_JS" service install
else
  echo "[PC-MCP] systemd not detected (e.g. container/WSL without systemd). Start directly with:"
  echo "  node \"$CLI_JS\" serve"
fi
