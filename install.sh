#!/usr/bin/env bash
# Deiza Code · https://deiza.org/code
#   curl -fsSL https://deiza.org/install.sh | bash
#   curl -fsSL https://deiza.org/install.sh | bash -s -- --connect <enlace>    (además, enlaza este equipo)
set -euo pipefail

BASE="${DEIZA_DOWNLOADS:-https://deiza.org/downloads}"
LINK=""
[ "${1:-}" = "--connect" ] && LINK="${2:-}"
say() { printf '  %s\n' "$*"; }
fail() { printf '\n  %s\n\n' "$*" >&2; exit 1; }

ROOT=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  if sudo -n true 2>/dev/null || [ -t 1 ]; then ROOT="sudo"; fi
fi
can_root() { [ "$(id -u)" -eq 0 ] || [ -n "$ROOT" ]; }
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ]; }

printf '\n  Deiza Code\n\n'
if ! node_ok && can_root; then
  say "Falta Node.js 18 o posterior: lo instalo con el gestor de paquetes del sistema."
  if command -v apt-get >/dev/null 2>&1; then
    $ROOT apt-get update -qq >/dev/null || true
    $ROOT env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null || true
  elif command -v dnf >/dev/null 2>&1; then $ROOT dnf install -y -q nodejs >/dev/null || true
  elif command -v apk >/dev/null 2>&1; then $ROOT apk add --quiet nodejs || true
  elif command -v pacman >/dev/null 2>&1; then $ROOT pacman -Sy --noconfirm --quiet nodejs >/dev/null || true
  elif command -v brew >/dev/null 2>&1; then brew install --quiet node || true
  fi
fi
node_ok || fail "Hace falta Node.js 18 o posterior. Instálalo desde https://nodejs.org y vuelve a ejecutar esto."

DIR="/usr/local/bin"; SUDO=""
if [ ! -d "$DIR" ] || [ ! -w "$DIR" ]; then
  if can_root && [ "$(id -u)" -ne 0 ]; then SUDO="$ROOT"; $SUDO mkdir -p "$DIR"
  else DIR="$HOME/.local/bin"; mkdir -p "$DIR"; fi
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$BASE/version.json" -o "$TMP/version.json"
curl -fsSL "$BASE/deiza-code.js" -o "$TMP/deiza-code"
node -e '
const fs=require("fs"),c=require("crypto");const v=JSON.parse(fs.readFileSync(process.argv[1]));
if(!v.sha256||c.createHash("sha256").update(fs.readFileSync(process.argv[2])).digest("hex")!==v.sha256)process.exit(1);
' "$TMP/version.json" "$TMP/deiza-code" || fail "La descarga no coincide con la publicada. Inténtalo de nuevo."
$SUDO install -m 755 "$TMP/deiza-code" "$DIR/deiza-code"
$SUDO ln -sf "$DIR/deiza-code" "$DIR/deiza"
say "Instalado en $DIR."

case ":$PATH:" in *":$DIR:"*) ;; *)
  say "Añade esto a tu ~/.bashrc o ~/.zshrc para usar el comando desde cualquier sitio:"
  say "  export PATH=\"$DIR:\$PATH\"" ;;
esac
if [ -n "$LINK" ]; then "$DIR/deiza" connect "$LINK"; else printf '\n  Ábrelo con:  deiza\n\n'; fi
