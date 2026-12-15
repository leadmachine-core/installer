#!/usr/bin/env bash
# ==============================================================================
# LEAD MACHINE - ENTERPRISE EDITION
# Universal One-Line Automated Installer & Updater for macOS & Linux
# ==============================================================================
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/leadmachine-core/installer/main/install.sh | bash
# ==============================================================================

set -e

APP_NAME="Lead Machine"
APP_VERSION="2.6.4"
INSTALL_DIR="${HOME}/.leadmachine"

echo "======================================================================"
echo "         LEAD MACHINE ENTERPRISE EDITION - ONE-CLICK INSTALLER         "
echo "                           Version ${APP_VERSION}                     "
echo "======================================================================"
echo ""
echo "[*] Target Installation Directory: ${INSTALL_DIR}"

# 0. Cleanly close any running dashboard processes for current user only
echo "[0/4] Checking for running dashboard processes for user '${USER}'..."
PORT_FILE="${INSTALL_DIR}/leadmachine.port"
if [ -f "$PORT_FILE" ]; then
  ACTIVE_PORT=$(cat "$PORT_FILE" 2>/dev/null | tr -d '[:space:]')
  if [ -n "$ACTIVE_PORT" ]; then
    curl -s -X POST "http://127.0.0.1:${ACTIVE_PORT}/api/system/shutdown" >/dev/null 2>&1 || true
    sleep 0.5
  fi
  rm -f "$PORT_FILE" 2>/dev/null || true
fi
pkill -u "$USER" -f "node.*server\.mjs" 2>/dev/null || true

mkdir -p "${INSTALL_DIR}/data"

# Preserve an existing user's profile, settings and license across an update.
EXISTING_CONFIG="${INSTALL_DIR}/lead-machine/config.json"
TMP_CONFIG=""
if [ -f "$EXISTING_CONFIG" ]; then
  TMP_CONFIG="$(mktemp)"
  cp "$EXISTING_CONFIG" "$TMP_CONFIG"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || echo "")"

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ]; then
  echo "[1/4] Copying files from local distribution..."
  rsync -av --exclude='.git' --exclude='node_modules' --exclude='data' "$SCRIPT_DIR/" "${INSTALL_DIR}/"
  if [ -f "$SCRIPT_DIR/data/leads.db" ] && [ ! -f "${INSTALL_DIR}/data/leads.db" ]; then
    cp "$SCRIPT_DIR/data/leads.db" "${INSTALL_DIR}/data/leads.db"
  fi
else
  echo "[1/4] Fetching latest archive..."
  TMP_ZIP="/tmp/leadmachine_$$.zip"
  TMP_DIR="/tmp/leadmachine_extract_$$"
  curl -fsSL "https://raw.githubusercontent.com/leadmachine-core/installer/main/leadmachine-2.6.4.zip" -o "$TMP_ZIP" || curl -fsSL "https://github.com/leadmachine-core/installer/archive/refs/heads/main.zip" -o "$TMP_ZIP" || true
  if [ -f "$TMP_ZIP" ]; then
    rm -rf "$TMP_DIR"
    mkdir -p "$TMP_DIR"
    if unzip -q -o "$TMP_ZIP" -d "$TMP_DIR"; then
      # Versioned zips have the app at the archive root; GitHub archive
      # fallbacks wrap everything in one folder. Support both.
      SRC_DIR="$TMP_DIR"
      if [ ! -f "$SRC_DIR/package.json" ] && [ ! -d "$SRC_DIR/lead-machine" ]; then
        FIRST_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
        if [ -n "$FIRST_DIR" ]; then SRC_DIR="$FIRST_DIR"; fi
      fi
      if [ -d "$SRC_DIR/LeadMachine" ]; then SRC_DIR="$SRC_DIR/LeadMachine"; fi
      if [ -d "$SRC_DIR/lead-machine" ]; then
        # Copy every entry except data so an existing leads.db is never replaced.
        for item in "$SRC_DIR"/*; do
          [ -e "$item" ] || continue
          NAME="$(basename "$item")"
          [ "$NAME" = "data" ] && continue
          cp -R "$item" "${INSTALL_DIR}/"
        done
        if [ ! -f "${INSTALL_DIR}/data/leads.db" ] && [ -f "$SRC_DIR/data/leads.db" ]; then
          cp "$SRC_DIR/data/leads.db" "${INSTALL_DIR}/data/leads.db"
        fi
      else
        echo "[!] Archive did not contain the application files."
      fi
    else
      echo "[!] Could not extract the downloaded archive."
    fi
    rm -rf "$TMP_ZIP" "$TMP_DIR"
  fi
fi

# Restore the user's existing config; the app copy must never clobber it.
if [ -n "$TMP_CONFIG" ] && [ -f "$TMP_CONFIG" ]; then
  mkdir -p "${INSTALL_DIR}/lead-machine"
  cp "$TMP_CONFIG" "${INSTALL_DIR}/lead-machine/config.json"
  rm -f "$TMP_CONFIG"
  echo "[*] Preserved existing corporate profile, settings and license."
fi

echo "[2/4] Verifying Node.js runtime..."
if ! command -v node >/dev/null 2>&1; then
  echo "[!] Node.js not detected. Please install Node.js (v18+) from https://nodejs.org"
  exit 1
fi
echo "[OK] Node.js $(node -v) detected."

# Keep the saved config's version current without touching the user's other values.
if [ -f "${INSTALL_DIR}/lead-machine/config.json" ]; then
  node -e "const fs=require('fs');const p=process.argv[1];const v=process.argv[2];try{const c=JSON.parse(fs.readFileSync(p,'utf8'));c.settings=c.settings||{};c.settings.version=v;fs.writeFileSync(p,JSON.stringify(c,null,2));}catch(e){}" "${INSTALL_DIR}/lead-machine/config.json" "$APP_VERSION" || true
fi

echo "[3/4] Checking dependencies..."
cd "${INSTALL_DIR}"
if [ ! -d "node_modules" ]; then
  npm install --omit=dev --no-audit --no-fund
fi

echo "[4/4] Starting Lead Machine..."
chmod +x "${INSTALL_DIR}/start_lead_machine.sh"
echo "======================================================================"
echo "  INSTALLATION COMPLETE! Access dashboard at: http://localhost:3333   "
echo "======================================================================"
"${INSTALL_DIR}/start_lead_machine.sh"
