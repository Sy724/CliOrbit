#!/bin/sh
# CliOrbit one-line macOS installer & updater (builds cleanly from local source)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall

set -eu

CLIORBIT_REPO="${CLIORBIT_REPO:-https://github.com/Sy724/CliOrbit.git}"
CLIORBIT_BRANCH="${CLIORBIT_BRANCH:-main}"
CLIORBIT_SRC_DIR="${CLIORBIT_SRC_DIR:-$HOME/.local/share/cliorbit-src}"
CLIORBIT_INSTALL_DIR="${CLIORBIT_INSTALL_DIR:-/Applications}"
CLIORBIT_NO_OPEN="${CLIORBIT_NO_OPEN:-0}"
CLIORBIT_UNINSTALL=0
CLIORBIT_PURGE=0

if [ -t 1 ]; then
  C_RESET='\033[0m'
  C_BOLD='\033[1m'
  C_BLUE='\033[34m'
  C_GREEN='\033[32m'
  C_YELLOW='\033[33m'
  C_RED='\033[31m'
else
  C_RESET=''
  C_BOLD=''
  C_BLUE=''
  C_GREEN=''
  C_YELLOW=''
  C_RED=''
fi

info()  { printf '%b==>%b %s\n' "$C_BLUE$C_BOLD" "$C_RESET" "$*"; }
ok()    { printf '%b ✓%b  %s\n' "$C_GREEN$C_BOLD" "$C_RESET" "$*"; }
warn()  { printf '%b !%b  %s\n' "$C_YELLOW$C_BOLD" "$C_RESET" "$*" >&2; }
die()   { printf '%b ✗%b  %s\n' "$C_RED$C_BOLD" "$C_RESET" "$*" >&2; exit 1; }

usage() {
  cat <<EOF
CliOrbit macOS Installer (builds from source, zero signing friction)

Usage:
  curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- [OPTIONS]

Options:
  --branch <ref>      Git branch or tag to build (default: main)
  --dir <path>        Source cache directory (default: ~/.local/share/cliorbit-src)
  --install-dir <dir> Target Applications folder (default: /Applications)
  --no-open           Install without launching CliOrbit automatically
  --uninstall         Remove CliOrbit.app, LaunchAgent, and cached source
  --purge             With --uninstall, also remove local SQLite index data
  -h, --help          Show this help message

Environment Variables:
  CLIORBIT_REPO         Git repository URL (useful for mirrors)
  CLIORBIT_BRANCH       Git branch or tag
  CLIORBIT_SRC_DIR      Source cache directory
  CLIORBIT_INSTALL_DIR  Target Applications folder
  CLIORBIT_NO_OPEN      Set to 1 to skip auto-launching after install
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --branch)
        [ $# -ge 2 ] || die "--branch requires a value"
        CLIORBIT_BRANCH="$2"
        shift 2
        ;;
      --dir)
        [ $# -ge 2 ] || die "--dir requires a value"
        CLIORBIT_SRC_DIR="$2"
        shift 2
        ;;
      --install-dir)
        [ $# -ge 2 ] || die "--install-dir requires a value"
        CLIORBIT_INSTALL_DIR="$2"
        shift 2
        ;;
      --no-open)
        CLIORBIT_NO_OPEN=1
        shift
        ;;
      --uninstall)
        CLIORBIT_UNINSTALL=1
        shift
        ;;
      --purge)
        CLIORBIT_PURGE=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (use --help for usage)"
        ;;
    esac
  done
}

setup_path() {
  for dir in \
    /opt/homebrew/bin \
    /usr/local/bin \
    "$HOME/.cargo/bin" \
    "$HOME/.local/bin" \
    "$HOME/.local/share/pnpm" \
    "$HOME/Library/pnpm" \
    "$HOME/.volta/bin" \
    "$HOME/.asdf/shims"
  do
    if [ -d "$dir" ]; then
      case ":$PATH:" in
        *":$dir:"*) ;;
        *) PATH="$dir:$PATH" ;;
      esac
    fi
  done

  # Pick up latest nvm Node binary if nvm is installed and node is not yet on PATH
  if ! command -v node >/dev/null 2>&1 && [ -d "$HOME/.nvm/versions/node" ]; then
    nvm_latest=$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)
    if [ -n "$nvm_latest" ] && [ -d "$HOME/.nvm/versions/node/$nvm_latest/bin" ]; then
      PATH="$HOME/.nvm/versions/node/$nvm_latest/bin:$PATH"
    fi
  fi

  export PATH
}

quit_running_app() {
  if pgrep -x "CliOrbit" >/dev/null 2>&1; then
    info "Stopping running CliOrbit instance..."
    osascript -e 'tell application "CliOrbit" to quit' >/dev/null 2>&1 || true
    waited=0
    while pgrep -x "CliOrbit" >/dev/null 2>&1 && [ "$waited" -lt 6 ]; do
      sleep 0.5
      waited=$((waited + 1))
    done
    if pgrep -x "CliOrbit" >/dev/null 2>&1; then
      pkill -x "CliOrbit" >/dev/null 2>&1 || true
      sleep 0.5
    fi
  fi
}

do_uninstall() {
  info "Uninstalling CliOrbit..."
  quit_running_app

  for app_path in \
    "$CLIORBIT_INSTALL_DIR/CliOrbit.app" \
    "/Applications/CliOrbit.app" \
    "$HOME/Applications/CliOrbit.app"
  do
    if [ -d "$app_path" ]; then
      rm -rf "$app_path"
      ok "Removed $app_path"
    fi
  done

  plist="$HOME/Library/LaunchAgents/com.local.cli-orbit.plist"
  if [ -f "$plist" ]; then
    rm -f "$plist"
    ok "Removed autostart LaunchAgent ($plist)"
  fi

  if [ -d "$CLIORBIT_SRC_DIR" ]; then
    rm -rf "$CLIORBIT_SRC_DIR"
    ok "Removed source cache ($CLIORBIT_SRC_DIR)"
  fi

  data_dir="$HOME/Library/Application Support/com.local.cli-orbit"
  if [ "$CLIORBIT_PURGE" -eq 1 ]; then
    if [ -d "$data_dir" ]; then
      rm -rf "$data_dir"
      ok "Purged local index data ($data_dir)"
    fi
  elif [ -d "$data_dir" ]; then
    warn "Local index kept at: $data_dir (pass --purge to remove it too)"
  fi

  ok "CliOrbit has been uninstalled."
}

ensure_xcode_clt() {
  if ! xcode-select -p >/dev/null 2>&1; then
    die "Xcode Command Line Tools are required. Run 'xcode-select --install', wait for it to finish, then re-run this script."
  fi
  command -v git >/dev/null 2>&1 || die "git not found. Please install Xcode Command Line Tools (xcode-select --install)."
}

ensure_rust() {
  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
    ok "Rust detected ($(rustc --version))"
    return
  fi

  if [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi
  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
    ok "Rust detected ($(rustc --version))"
    return
  fi

  info "Rust not found — installing stable Rust toolchain via rustup..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  if [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi
  command -v cargo >/dev/null 2>&1 || die "Rust installation finished but 'cargo' is still not on PATH."
  ok "Rust installed ($(rustc --version))"
}

ensure_node_and_pnpm() {
  if ! command -v node >/dev/null 2>&1; then
    if command -v brew >/dev/null 2>&1; then
      info "Node.js not found — installing via Homebrew..."
      brew install node
    else
      die "Node.js 20+ is required. Install it via Homebrew ('brew install node') or https://nodejs.org/ and re-run."
    fi
  fi

  node_major=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo "0")
  if [ "$node_major" -lt 20 ]; then
    warn "Detected Node.js $(node -v); Node.js 20+ is recommended."
  else
    ok "Node.js detected ($(node -v))"
  fi

  if ! command -v pnpm >/dev/null 2>&1; then
    info "pnpm not found — installing pnpm..."
    if command -v corepack >/dev/null 2>&1; then
      corepack enable >/dev/null 2>&1 || true
      corepack prepare pnpm@latest --activate >/dev/null 2>&1 || true
    fi
    if ! command -v pnpm >/dev/null 2>&1 && command -v brew >/dev/null 2>&1; then
      brew install pnpm
    fi
    if ! command -v pnpm >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
      npm install -g pnpm
    fi
    setup_path
  fi

  command -v pnpm >/dev/null 2>&1 || die "Failed to install pnpm automatically. Please install pnpm and re-run."
  ok "pnpm detected (v$(pnpm --version))"
}

sync_source() {
  if [ -d "$CLIORBIT_SRC_DIR/.git" ]; then
    info "Updating CliOrbit source ($CLIORBIT_BRANCH) in $CLIORBIT_SRC_DIR..."
    git -C "$CLIORBIT_SRC_DIR" remote set-url origin "$CLIORBIT_REPO" >/dev/null 2>&1 || true
    git -C "$CLIORBIT_SRC_DIR" fetch --depth 1 origin "$CLIORBIT_BRANCH"
    git -C "$CLIORBIT_SRC_DIR" checkout -q -B "$CLIORBIT_BRANCH" FETCH_HEAD
    git -C "$CLIORBIT_SRC_DIR" reset --hard -q FETCH_HEAD
  else
    info "Cloning CliOrbit ($CLIORBIT_BRANCH) into $CLIORBIT_SRC_DIR..."
    mkdir -p "$(dirname "$CLIORBIT_SRC_DIR")"
    rm -rf "$CLIORBIT_SRC_DIR"
    git clone --depth 1 --branch "$CLIORBIT_BRANCH" "$CLIORBIT_REPO" "$CLIORBIT_SRC_DIR"
  fi
  ok "Source ready at commit $(git -C "$CLIORBIT_SRC_DIR" rev-parse --short HEAD)"
}

build_and_install() {
  cd "$CLIORBIT_SRC_DIR"

  info "Installing frontend dependencies..."
  if ! CI=true pnpm install --frozen-lockfile; then
    CI=true pnpm install --no-frozen-lockfile
  fi

  info "Building CliOrbit.app (first build compiles Rust crates and may take 1-3 minutes)..."
  pnpm tauri build --bundles app

  built_app=""
  for candidate in \
    "${CARGO_TARGET_DIR:-}/release/bundle/macos/CliOrbit.app" \
    "$CLIORBIT_SRC_DIR/target/release/bundle/macos/CliOrbit.app" \
    "$CLIORBIT_SRC_DIR/src-tauri/target/release/bundle/macos/CliOrbit.app"
  do
    if [ -n "$candidate" ] && [ -d "$candidate" ]; then
      built_app="$candidate"
      break
    fi
  done
  [ -n "$built_app" ] || die "Expected bundle CliOrbit.app not found in target/release/bundle/macos/"

  target_dir="$CLIORBIT_INSTALL_DIR"
  if [ ! -d "$target_dir" ] || [ ! -w "$target_dir" ]; then
    if [ "$target_dir" = "/Applications" ]; then
      target_dir="$HOME/Applications"
      mkdir -p "$target_dir"
      warn "/Applications is not writable without sudo; installing to $target_dir instead."
    else
      mkdir -p "$target_dir" || die "Cannot create install directory: $target_dir"
    fi
  fi

  quit_running_app

  dest_app="$target_dir/CliOrbit.app"
  stage_app="$target_dir/.CliOrbit.app.installing"
  info "Installing to $dest_app..."
  rm -rf "$stage_app"
  cp -R "$built_app" "$stage_app"
  rm -rf "$dest_app"
  mv "$stage_app" "$dest_app"
  xattr -cr "$dest_app" >/dev/null 2>&1 || true

  ok "Installed CliOrbit to $dest_app"
  printf '\n%bCliOrbit is ready!%b\n' "$C_GREEN$C_BOLD" "$C_RESET"
  printf '  App:    %s\n' "$dest_app"
  printf '  Update: re-run the same curl command anytime.\n'
  printf '  Remove: curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall\n\n'

  if [ "$CLIORBIT_NO_OPEN" != "1" ]; then
    open "$dest_app" >/dev/null 2>&1 || true
  fi
}

main() {
  parse_args "$@"

  if [ "$(uname -s)" != "Darwin" ]; then
    die "CliOrbit currently supports macOS only (detected: $(uname -s))."
  fi

  setup_path

  if [ "$CLIORBIT_UNINSTALL" -eq 1 ]; then
    do_uninstall
    exit 0
  fi

  info "Installing CliOrbit for macOS ($(uname -m))..."
  ensure_xcode_clt
  ensure_rust
  ensure_node_and_pnpm
  sync_source
  build_and_install
}

main "$@"
