#!/bin/sh
# CliOrbit one-line macOS installer & zero-signing updater (builds cleanly from local source)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --check
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall

set -eu

CLIORBIT_REPO="${CLIORBIT_REPO:-https://github.com/Sy724/CliOrbit.git}"
CLIORBIT_BRANCH="${CLIORBIT_BRANCH:-main}"
CLIORBIT_SRC_DIR="${CLIORBIT_SRC_DIR:-$HOME/.local/share/cliorbit-src}"
CLIORBIT_INSTALL_DIR="${CLIORBIT_INSTALL_DIR:-/Applications}"
CLIORBIT_NO_OPEN="${CLIORBIT_NO_OPEN:-0}"
CLIORBIT_UNINSTALL=0
CLIORBIT_PURGE=0
CLIORBIT_CHECK_ONLY=0
CLIORBIT_FORCE=0
CLIORBIT_BUILD_ONLY=0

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
stage() { printf 'CLIORBIT_STAGE:%s\n' "$1"; }

usage() {
  cat <<EOF
CliOrbit macOS Installer & Updater (builds from source, zero signing friction)

Usage:
  curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- [OPTIONS]

Options:
  --check             Check whether a newer version/commit is available without building
  --force             Rebuild and reinstall even if already on the latest commit
  --version <ref>     Alias for --branch (supports tags like v0.1.2 or branches)
  --branch <ref>      Git branch or tag to build (default: main)
  --dir <path>        Source cache directory (default: ~/.local/share/cliorbit-src)
  --install-dir <dir> Target Applications folder (default: /Applications)
  --build-only        Build CliOrbit.app without stopping/replacing the running app
  --no-open           Install without launching CliOrbit automatically
  --uninstall         Remove CliOrbit.app, LaunchAgent, CLI helper, and cached source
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
      --branch|--version)
        [ $# -ge 2 ] || die "$1 requires a value"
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
      --check)
        CLIORBIT_CHECK_ONLY=1
        shift
        ;;
      --force)
        CLIORBIT_FORCE=1
        shift
        ;;
      --build-only)
        CLIORBIT_BUILD_ONLY=1
        shift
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
    /opt/homebrew/opt/rustup/bin \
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

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

read_json_field() {
  file="$1"
  key="$2"
  [ -f "$file" ] || return 0
  sed -n "s/.*\"$key\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$file" | head -n 1 || true
}

find_installed_app() {
  for candidate in \
    "$CLIORBIT_INSTALL_DIR/CliOrbit.app" \
    "/Applications/CliOrbit.app" \
    "$HOME/Applications/CliOrbit.app"
  do
    if [ -d "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_remote_sha() {
  ref="$CLIORBIT_BRANCH"
  sha=""
  sha=$(git ls-remote "$CLIORBIT_REPO" "refs/heads/$ref" 2>/dev/null | awk 'NR==1{print $1}' || true)
  if [ -z "$sha" ]; then
    sha=$(git ls-remote "$CLIORBIT_REPO" "refs/tags/$ref^{}" 2>/dev/null | awk 'NR==1{print $1}' || true)
  fi
  if [ -z "$sha" ]; then
    sha=$(git ls-remote "$CLIORBIT_REPO" "refs/tags/$ref" 2>/dev/null | awk 'NR==1{print $1}' || true)
  fi
  printf '%s' "$sha"
}

write_install_meta() {
  meta_path="$1"
  app_version="$2"
  commit_sha="$3"
  short_sha="$4"
  install_dir="$5"
  installed_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")

  mkdir -p "$(dirname "$meta_path")"
  cat >"$meta_path" <<EOF
{
  "installMode": "script-source",
  "repo": "$(json_escape "$CLIORBIT_REPO")",
  "branch": "$(json_escape "$CLIORBIT_BRANCH")",
  "version": "$(json_escape "$app_version")",
  "commit": "$(json_escape "$commit_sha")",
  "shortCommit": "$(json_escape "$short_sha")",
  "srcDir": "$(json_escape "$CLIORBIT_SRC_DIR")",
  "installDir": "$(json_escape "$install_dir")",
  "installedAt": "$(json_escape "$installed_at")"
}
EOF
}

install_cli_helper() {
  helper_dir="$HOME/.local/bin"
  helper_path="$helper_dir/cliorbit-update"
  if mkdir -p "$helper_dir" 2>/dev/null; then
    cat >"$helper_path" <<EOF
#!/bin/sh
# CliOrbit quick updater helper (installed by scripts/install.sh)
exec sh "$CLIORBIT_SRC_DIR/scripts/install.sh" --dir "$CLIORBIT_SRC_DIR" --branch "$CLIORBIT_BRANCH" --install-dir "$1" "\$@"
EOF
    chmod +x "$helper_path" 2>/dev/null || true
    ok "CLI helper ready at $helper_path (run 'cliorbit-update' or 'cliorbit-update --check')"
  fi
}

quit_running_app() {
  if pgrep -x "CliOrbit" >/dev/null 2>&1; then
    info "Stopping running CliOrbit instance..."
    osascript -e 'tell application "CliOrbit" to quit' >/dev/null 2>&1 || true
    waited=0
    while pgrep -x "CliOrbit" >/dev/null 2>&1 && [ "$waited" -lt 10 ]; do
      sleep 0.5
      waited=$((waited + 1))
    done
    if pgrep -x "CliOrbit" >/dev/null 2>&1; then
      pkill -x "CliOrbit" >/dev/null 2>&1 || true
      sleep 0.5
    fi
  fi
}

do_check() {
  ensure_xcode_clt
  installed_app=$(find_installed_app || true)
  local_commit=""
  local_version=""

  if [ -n "$installed_app" ]; then
    meta_file="$installed_app/Contents/Resources/install-meta.json"
    local_commit=$(read_json_field "$meta_file" "commit")
    local_version=$(read_json_field "$meta_file" "version")
  fi
  if [ -z "$local_commit" ] && [ -f "$CLIORBIT_SRC_DIR/.install-meta.json" ]; then
    local_commit=$(read_json_field "$CLIORBIT_SRC_DIR/.install-meta.json" "commit")
    local_version=$(read_json_field "$CLIORBIT_SRC_DIR/.install-meta.json" "version")
  fi
  if [ -z "$local_commit" ] && [ -d "$CLIORBIT_SRC_DIR/.git" ]; then
    local_commit=$(git -C "$CLIORBIT_SRC_DIR" rev-parse HEAD 2>/dev/null || true)
  fi

  info "Checking remote ($CLIORBIT_BRANCH) at $CLIORBIT_REPO..."
  remote_sha=$(resolve_remote_sha)
  [ -n "$remote_sha" ] || die "Failed to resolve remote ref '$CLIORBIT_BRANCH' from $CLIORBIT_REPO"
  remote_short=$(printf '%s' "$remote_sha" | cut -c1-7)

  if [ -z "$installed_app" ]; then
    warn "CliOrbit.app is not installed yet."
    printf '  Remote:  %s (%s)\n' "$CLIORBIT_BRANCH" "$remote_short"
    exit 0
  fi

  local_short=$(printf '%s' "$local_commit" | cut -c1-7)
  if [ -n "$local_commit" ] && [ "$local_commit" = "$remote_sha" ]; then
    ok "CliOrbit is already up to date (${local_version:+v$local_version @ }$local_short)"
    printf '  App:     %s\n' "$installed_app"
    exit 0
  fi

  warn "Update available for CliOrbit!"
  printf '  Installed: %s (%s)\n' "${local_version:+v$local_version}" "${local_short:-unknown}"
  printf '  Latest:    %s (%s)\n' "$CLIORBIT_BRANCH" "$remote_short"
  printf '  App:       %s\n' "$installed_app"
  printf '\n  Run without --check (or run cliorbit-update) to upgrade.\n'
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

  helper_path="$HOME/.local/bin/cliorbit-update"
  if [ -f "$helper_path" ]; then
    rm -f "$helper_path"
    ok "Removed CLI helper ($helper_path)"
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

find_working_rust_bin() {
  for dir in \
    "$HOME/.cargo/bin" \
    /opt/homebrew/opt/rustup/bin \
    /opt/homebrew/bin \
    /usr/local/bin
  do
    if [ -x "$dir/cargo" ] && [ -x "$dir/rustc" ]; then
      if "$dir/cargo" --version >/dev/null 2>&1 && "$dir/rustc" --version >/dev/null 2>&1; then
        printf '%s' "$dir"
        return 0
      fi
    fi
  done
  return 1
}

ensure_rust() {
  if [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi

  working_bin=$(find_working_rust_bin || true)
  if [ -n "$working_bin" ]; then
    PATH="$working_bin:$PATH"
    export PATH
    ok "Rust detected ($(rustc --version), $working_bin/cargo)"
    return
  fi

  # Also check whatever cargo is currently on PATH (custom toolchain location)
  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
    if cargo --version >/dev/null 2>&1 && rustc --version >/dev/null 2>&1; then
      ok "Rust detected ($(rustc --version), $(command -v cargo))"
      return
    fi
  fi

  # If rustup is present but no default toolchain is configured, initialize stable automatically
  for rustup_bin in "$HOME/.cargo/bin/rustup" /opt/homebrew/opt/rustup/bin/rustup /opt/homebrew/bin/rustup /usr/local/bin/rustup; do
    if [ -x "$rustup_bin" ] && "$rustup_bin" --version >/dev/null 2>&1; then
      info "Configuring rustup stable toolchain via $rustup_bin..."
      if "$rustup_bin" default stable >/dev/null 2>&1 || "$rustup_bin" toolchain install stable; then
        working_bin=$(find_working_rust_bin || true)
        if [ -n "$working_bin" ]; then
          PATH="$working_bin:$PATH"
          export PATH
          ok "Rust ready ($(rustc --version), $working_bin/cargo)"
          return
        fi
      fi
      break
    fi
  done

  # Report real stderr from any broken cargo binary found so the user sees the exact cause
  found_any_broken=0
  for dir in "$HOME/.cargo/bin" /opt/homebrew/opt/rustup/bin /opt/homebrew/bin /usr/local/bin; do
    if [ -x "$dir/cargo" ]; then
      found_any_broken=1
      cargo_err=$("$dir/cargo" --version 2>&1 || true)
      warn "Broken cargo at $dir/cargo:"
      printf '      %s\n' "$cargo_err" >&2
    fi
  done

  if [ "$found_any_broken" -eq 1 ]; then
    die "Existing cargo binaries failed to run (see error above). Fix with 'brew upgrade rust' (for Homebrew llhttp errors) or 'rustup default stable', then retry."
  fi

  info "Rust not found — installing stable Rust toolchain via rustup..."
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  if [ -f "$HOME/.cargo/env" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.cargo/env"
  fi
  working_bin=$(find_working_rust_bin || true)
  if [ -n "$working_bin" ]; then
    PATH="$working_bin:$PATH"
    export PATH
    ok "Rust installed ($(rustc --version))"
    return
  fi
  die "Rust installation finished but 'cargo' is still not usable."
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
  stage "syncing"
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

  stage "deps"
  info "Installing frontend dependencies..."
  if ! CI=true pnpm install --frozen-lockfile; then
    CI=true pnpm install --no-frozen-lockfile
  fi

  stage "building"
  info "Building CliOrbit.app (incremental builds reuse Cargo cache)..."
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

  commit_sha=$(git -C "$CLIORBIT_SRC_DIR" rev-parse HEAD 2>/dev/null || echo "unknown")
  short_sha=$(git -C "$CLIORBIT_SRC_DIR" rev-parse --short HEAD 2>/dev/null || echo "unknown")
  app_version=$(read_json_field "$CLIORBIT_SRC_DIR/package.json" "version")
  [ -n "$app_version" ] || app_version="0.1.1"

  if [ "$CLIORBIT_BUILD_ONLY" -eq 1 ]; then
    printf 'CLIORBIT_BUILT_APP:%s\n' "$built_app"
    printf 'CLIORBIT_BUILT_COMMIT:%s\n' "$commit_sha"
    printf 'CLIORBIT_BUILT_SHORT_COMMIT:%s\n' "$short_sha"
    printf 'CLIORBIT_BUILT_VERSION:%s\n' "$app_version"
    stage "ready"
    ok "Build ready at $built_app (v$app_version @ $short_sha)"
    return 0
  fi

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

  dest_app="$target_dir/CliOrbit.app"
  stage_app="$target_dir/.CliOrbit.app.installing"
  backup_app="$target_dir/.CliOrbit.app.bak"

  info "Staging new bundle at $stage_app..."
  rm -rf "$stage_app"
  cp -R "$built_app" "$stage_app"
  write_install_meta "$stage_app/Contents/Resources/install-meta.json" "$app_version" "$commit_sha" "$short_sha" "$target_dir"
  write_install_meta "$CLIORBIT_SRC_DIR/.install-meta.json" "$app_version" "$commit_sha" "$short_sha" "$target_dir"

  quit_running_app

  info "Installing to $dest_app (with automatic rollback protection)..."
  rm -rf "$backup_app"
  if [ -d "$dest_app" ]; then
    mv "$dest_app" "$backup_app"
  fi
  if mv "$stage_app" "$dest_app"; then
    xattr -cr "$dest_app" >/dev/null 2>&1 || true
    rm -rf "$backup_app"
  else
    warn "Failed to move new bundle into place — restoring previous CliOrbit.app..."
    if [ -d "$backup_app" ]; then
      mv "$backup_app" "$dest_app" || true
    fi
    rm -rf "$stage_app"
    die "Installation failed; previous version has been restored."
  fi

  install_cli_helper "$target_dir"

  ok "Installed CliOrbit v$app_version ($short_sha) to $dest_app"
  printf '\n%bCliOrbit is ready!%b\n' "$C_GREEN$C_BOLD" "$C_RESET"
  printf '  App:    %s\n' "$dest_app"
  printf '  Ver:    v%s (%s)\n' "$app_version" "$short_sha"
  printf '  Update: cliorbit-update  (or re-run the same curl command anytime)\n'
  printf '  Check:  cliorbit-update --check\n'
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

  if [ "$CLIORBIT_CHECK_ONLY" -eq 1 ]; then
    do_check
    exit 0
  fi

  info "Installing CliOrbit for macOS ($(uname -m))..."
  ensure_xcode_clt

  # Fast-path: skip rebuild if already installed at the exact remote commit (unless --force or --build-only)
  if [ "$CLIORBIT_FORCE" -eq 0 ] && [ "$CLIORBIT_BUILD_ONLY" -eq 0 ]; then
    existing_app=$(find_installed_app || true)
    if [ -n "$existing_app" ]; then
      installed_commit=$(read_json_field "$existing_app/Contents/Resources/install-meta.json" "commit")
      installed_version=$(read_json_field "$existing_app/Contents/Resources/install-meta.json" "version")
      remote_sha=$(resolve_remote_sha)
      if [ -n "$installed_commit" ] && [ -n "$remote_sha" ] && [ "$installed_commit" = "$remote_sha" ]; then
        short_sha=$(printf '%s' "$installed_commit" | cut -c1-7)
        ok "CliOrbit is already up to date (${installed_version:+v$installed_version @ }$short_sha) at $existing_app"
        printf '  Pass --force to rebuild anyway.\n'
        exit 0
      fi
    fi
  fi

  ensure_rust
  ensure_node_and_pnpm
  sync_source
  build_and_install
}

main "$@"
