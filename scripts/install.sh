#!/bin/sh
# CliOrbit one-line macOS installer & zero-signing updater
# Default: downloads prebuilt macOS release (zero Rust / Node / Apple signing needed, ~3s).
# Optional: pass --from-source to build locally from Git source.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --check
#   curl -fsSL https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.sh | sh -s -- --uninstall

set -eu

CLIORBIT_REPO_SLUG="${CLIORBIT_REPO_SLUG:-Sy724/CliOrbit}"
CLIORBIT_REPO="${CLIORBIT_REPO:-https://github.com/${CLIORBIT_REPO_SLUG}.git}"
CLIORBIT_RELEASE_TAG="${CLIORBIT_RELEASE_TAG:-latest}"
CLIORBIT_BRANCH="${CLIORBIT_BRANCH:-main}"
CLIORBIT_SRC_DIR="${CLIORBIT_SRC_DIR:-$HOME/.local/share/cliorbit-src}"
CLIORBIT_INSTALL_DIR="${CLIORBIT_INSTALL_DIR:-/Applications}"
CLIORBIT_NO_OPEN="${CLIORBIT_NO_OPEN:-0}"
CLIORBIT_FROM_SOURCE="${CLIORBIT_FROM_SOURCE:-0}"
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
CliOrbit macOS Installer & Updater (zero Rust/Node needed, zero signing friction)

Usage:
  curl -fsSL https://raw.githubusercontent.com/${CLIORBIT_REPO_SLUG}/main/scripts/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/${CLIORBIT_REPO_SLUG}/main/scripts/install.sh | sh -s -- [OPTIONS]

Options:
  --check             Check whether a newer version/commit is available without installing
  --force             Reinstall even if already on the latest commit
  --version <tag>     Release tag to install (default: latest, e.g. v0.1.4)
  --install-dir <dir> Target Applications folder (default: /Applications)
  --no-open           Install without launching CliOrbit automatically
  --from-source       Build locally from Git source instead of downloading prebuilt release
  --branch <ref>      With --from-source, Git branch or tag to build (default: main)
  --dir <path>        With --from-source, source cache directory (default: ~/.local/share/cliorbit-src)
  --build-only        With --from-source, build CliOrbit.app without replacing the running app
  --uninstall         Remove CliOrbit.app, LaunchAgent, CLI helper, and cached source
  --purge             With --uninstall, also remove local SQLite index data
  -h, --help          Show this help message

Environment Variables:
  CLIORBIT_REPO_SLUG    GitHub owner/repo (default: Sy724/CliOrbit)
  CLIORBIT_REPO         Git repository URL (for --from-source)
  CLIORBIT_RELEASE_TAG  Release tag (default: latest)
  CLIORBIT_INSTALL_DIR  Target Applications folder
  CLIORBIT_NO_OPEN      Set to 1 to skip auto-launching after install
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        [ $# -ge 2 ] || die "--version requires a value"
        CLIORBIT_RELEASE_TAG="$2"
        CLIORBIT_BRANCH="$2"
        shift 2
        ;;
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
      --from-source)
        CLIORBIT_FROM_SOURCE=1
        shift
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
        CLIORBIT_FROM_SOURCE=1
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

detect_arch() {
  raw_arch=$(uname -m)
  case "$raw_arch" in
    arm64|aarch64) printf 'arm64' ;;
    x86_64|amd64)  printf 'x64' ;;
    *) die "Unsupported macOS architecture: $raw_arch" ;;
  esac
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

# Extract nested field inside assets.<arch> block of latest.json using pure POSIX awk (zero CLT/jq needed)
read_manifest_asset_field() {
  file="$1"
  arch="$2"
  key="$3"
  awk -v arch="\"$arch\"" -v key="\"$key\"" '
    $0 ~ arch"[[:space:]]*:[[:space:]]*\\{" { in_arch=1; next }
    in_arch && /\}/ { in_arch=0 }
    in_arch && $0 ~ key"[[:space:]]*:" {
      line=$0
      sub(".*" key "[[:space:]]*:[[:space:]]*\"", "", line)
      sub("\".*", "", line)
      print line
      exit
    }
  ' "$file"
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

write_install_meta() {
  meta_path="$1"
  install_mode="$2"
  app_version="$3"
  commit_sha="$4"
  short_sha="$5"
  install_dir="$6"
  installed_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "")

  mkdir -p "$(dirname "$meta_path")"
  cat >"$meta_path" <<EOF
{
  "installMode": "$(json_escape "$install_mode")",
  "repo": "$(json_escape "$CLIORBIT_REPO")",
  "branch": "$(json_escape "$CLIORBIT_BRANCH")",
  "releaseTag": "$(json_escape "$CLIORBIT_RELEASE_TAG")",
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
  target_dir="$1"
  helper_dir="$HOME/.local/bin"
  helper_path="$helper_dir/cliorbit-update"
  if mkdir -p "$helper_dir" 2>/dev/null; then
    cat >"$helper_path" <<EOF
#!/bin/sh
# CliOrbit quick updater helper (installed by scripts/install.sh)
exec sh -c 'curl -fsSL "https://raw.githubusercontent.com/${CLIORBIT_REPO_SLUG}/main/scripts/install.sh" | sh -s -- --install-dir "$target_dir" "\$@"' -- "\$@"
EOF
    chmod +x "$helper_path" 2>/dev/null || true
    ok "CLI helper ready at $helper_path (run 'cliorbit-update' or 'cliorbit-update --check')"
  fi
}

is_app_running() {
  pgrep -x "cli-orbit" >/dev/null 2>&1 || pgrep -x "CliOrbit" >/dev/null 2>&1
}

quit_running_app() {
  if is_app_running; then
    info "Stopping running CliOrbit instance..."
    osascript -e 'tell application "CliOrbit" to quit' >/dev/null 2>&1 || true
    waited=0
    while is_app_running && [ "$waited" -lt 10 ]; do
      sleep 0.5
      waited=$((waited + 1))
    done
    if is_app_running; then
      pkill -x "cli-orbit" >/dev/null 2>&1 || true
      pkill -x "CliOrbit" >/dev/null 2>&1 || true
      waited=0
      while is_app_running && [ "$waited" -lt 10 ]; do
        sleep 0.3
        waited=$((waited + 1))
      done
    fi
  fi
}

resolve_target_dir() {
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
  printf '%s' "$target_dir"
}

swap_and_launch_app() {
  built_app="$1"
  install_mode="$2"
  app_version="$3"
  commit_sha="$4"
  short_sha="$5"

  target_dir=$(resolve_target_dir)
  dest_app="$target_dir/CliOrbit.app"
  stage_app="$target_dir/.CliOrbit.app.installing"
  backup_app="$target_dir/.CliOrbit.app.bak"

  info "Staging new bundle at $stage_app..."
  rm -rf "$stage_app"
  cp -R "$built_app" "$stage_app"

  write_install_meta "$stage_app/Contents/Resources/install-meta.json" "$install_mode" "$app_version" "$commit_sha" "$short_sha" "$target_dir"
  if [ -d "$CLIORBIT_SRC_DIR" ]; then
    write_install_meta "$CLIORBIT_SRC_DIR/.install-meta.json" "$install_mode" "$app_version" "$commit_sha" "$short_sha" "$target_dir"
  fi

  xattr -cr "$stage_app" >/dev/null 2>&1 || true
  if command -v codesign >/dev/null 2>&1; then
    codesign --force --deep --sign - "$stage_app" >/dev/null 2>&1 || true
  fi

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
  printf '  Remove: curl -fsSL https://raw.githubusercontent.com/%s/main/scripts/install.sh | sh -s -- --uninstall\n\n' "$CLIORBIT_REPO_SLUG"

  if [ "$CLIORBIT_NO_OPEN" != "1" ]; then
    open "$dest_app" >/dev/null 2>&1 || true
  fi
}

# ==============================================================================
# Prebuilt Release Mode (Default — Zero Rust / Zero Node / ~3s install)
# ==============================================================================

do_prebuilt_install_or_check() {
  arch=$(detect_arch)
  manifest_url="https://github.com/${CLIORBIT_REPO_SLUG}/releases/download/${CLIORBIT_RELEASE_TAG}/latest.json"
  tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/cliorbit-install.XXXXXX")
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  manifest_file="$tmp_dir/latest.json"
  info "Fetching release manifest (${CLIORBIT_RELEASE_TAG}, macOS ${arch})..."
  if ! curl -fsSL --max-time 15 "$manifest_url" -o "$manifest_file"; then
    die "Prebuilt release manifest not found at $manifest_url. Wait a few minutes for GitHub Actions to finish publishing, or pass --from-source to build locally."
  fi

  remote_version=$(read_json_field "$manifest_file" "version")
  remote_commit=$(read_json_field "$manifest_file" "commit")
  remote_short=$(read_json_field "$manifest_file" "shortCommit")
  asset_url=$(read_manifest_asset_field "$manifest_file" "$arch" "url")
  asset_sha256=$(read_manifest_asset_field "$manifest_file" "$arch" "sha256")
  [ -n "$remote_version" ] || remote_version="0.1.4"
  [ -n "$remote_short" ] || remote_short=$(printf '%s' "$remote_commit" | cut -c1-7)
  [ -n "$asset_url" ] || die "No prebuilt macOS ($arch) package listed in latest.json (pass --from-source to build locally)."

  installed_app=$(find_installed_app || true)
  local_commit=""
  local_version=""
  if [ -n "$installed_app" ]; then
    local_commit=$(read_json_field "$installed_app/Contents/Resources/install-meta.json" "commit")
    local_version=$(read_json_field "$installed_app/Contents/Resources/install-meta.json" "version")
  fi
  local_short=$(printf '%s' "$local_commit" | cut -c1-7)

  if [ "$CLIORBIT_CHECK_ONLY" -eq 1 ]; then
    if [ -z "$installed_app" ]; then
      warn "CliOrbit.app is not installed yet."
      printf '  Latest:    v%s (%s)\n' "$remote_version" "$remote_short"
      exit 0
    fi
    if [ -n "$local_commit" ] && [ -n "$remote_commit" ] && [ "$local_commit" = "$remote_commit" ]; then
      ok "CliOrbit is already up to date (v${local_version:-$remote_version} @ $local_short)"
      printf '  App:       %s\n' "$installed_app"
      exit 0
    fi
    warn "Update available for CliOrbit!"
    printf '  Installed: %s (%s)\n' "${local_version:+v$local_version}" "${local_short:-unknown}"
    printf '  Latest:    v%s (%s)\n' "$remote_version" "$remote_short"
    printf '  App:       %s\n' "$installed_app"
    printf '\n  Run without --check (or run cliorbit-update) to upgrade in seconds.\n'
    exit 0
  fi

  if [ "$CLIORBIT_FORCE" -eq 0 ] && [ -n "$installed_app" ] && [ -n "$local_commit" ] && [ -n "$remote_commit" ] && [ "$local_commit" = "$remote_commit" ]; then
    ok "CliOrbit is already up to date (v${local_version:-$remote_version} @ $local_short) at $installed_app"
    printf '  Pass --force to reinstall anyway.\n'
    exit 0
  fi

  archive_path="$tmp_dir/CliOrbit-macos-${arch}.app.tar.gz"
  info "Downloading CliOrbit v${remote_version} (${remote_short}, macOS ${arch})..."
  curl -fSL --progress-bar "$asset_url" -o "$archive_path"

  if [ -n "$asset_sha256" ]; then
    info "Verifying SHA-256 checksum..."
    actual_sha256=$(shasum -a 256 "$archive_path" | awk '{print $1}')
    if [ "$actual_sha256" != "$asset_sha256" ]; then
      die "SHA-256 mismatch! Expected $asset_sha256, got $actual_sha256"
    fi
    ok "SHA-256 verified ($actual_sha256)"
  fi

  info "Extracting CliOrbit.app..."
  extract_dir="$tmp_dir/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive_path" -C "$extract_dir"
  [ -d "$extract_dir/CliOrbit.app" ] || die "Extracted archive does not contain CliOrbit.app"

  swap_and_launch_app "$extract_dir/CliOrbit.app" "prebuilt-release" "$remote_version" "$remote_commit" "$remote_short"
}

# ==============================================================================
# Uninstall
# ==============================================================================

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

# ==============================================================================
# Optional Local Source Build Mode (--from-source)
# ==============================================================================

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

ensure_xcode_clt() {
  if ! xcode-select -p >/dev/null 2>&1; then
    die "Xcode Command Line Tools are required for --from-source. Run 'xcode-select --install' or omit --from-source to install prebuilt binaries."
  fi
  command -v git >/dev/null 2>&1 || die "git not found. Please install Xcode Command Line Tools or omit --from-source."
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

  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1; then
    if cargo --version >/dev/null 2>&1 && rustc --version >/dev/null 2>&1; then
      ok "Rust detected ($(rustc --version), $(command -v cargo))"
      return
    fi
  fi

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
    die "Local cargo binaries failed to run (see error above). Omit --from-source to install prebuilt binaries without Rust."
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
      die "Node.js 20+ is required for --from-source. Omit --from-source to install prebuilt binaries."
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

  command -v pnpm >/dev/null 2>&1 || die "Failed to install pnpm automatically."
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

build_from_source() {
  cd "$CLIORBIT_SRC_DIR"

  stage "deps"
  info "Installing frontend dependencies..."
  if ! CI=true pnpm install --frozen-lockfile; then
    CI=true pnpm install --no-frozen-lockfile
  fi

  stage "building"
  info "Building CliOrbit.app from source..."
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
  [ -n "$app_version" ] || app_version="0.1.4"

  if [ "$CLIORBIT_BUILD_ONLY" -eq 1 ]; then
    printf 'CLIORBIT_BUILT_APP:%s\n' "$built_app"
    printf 'CLIORBIT_BUILT_COMMIT:%s\n' "$commit_sha"
    printf 'CLIORBIT_BUILT_SHORT_COMMIT:%s\n' "$short_sha"
    printf 'CLIORBIT_BUILT_VERSION:%s\n' "$app_version"
    stage "ready"
    ok "Build ready at $built_app (v$app_version @ $short_sha)"
    return 0
  fi

  swap_and_launch_app "$built_app" "script-source" "$app_version" "$commit_sha" "$short_sha"
}

do_source_mode() {
  ensure_xcode_clt

  if [ "$CLIORBIT_CHECK_ONLY" -eq 1 ]; then
    installed_app=$(find_installed_app || true)
    local_commit=""
    if [ -n "$installed_app" ]; then
      local_commit=$(read_json_field "$installed_app/Contents/Resources/install-meta.json" "commit")
    fi
    remote_sha=$(resolve_remote_sha)
    [ -n "$remote_sha" ] || die "Failed to resolve remote ref '$CLIORBIT_BRANCH'"
    if [ -n "$local_commit" ] && [ "$local_commit" = "$remote_sha" ]; then
      ok "CliOrbit is already up to date ($(printf '%s' "$local_commit" | cut -c1-7))"
    else
      warn "Update available ($(printf '%s' "$local_commit" | cut -c1-7) -> $(printf '%s' "$remote_sha" | cut -c1-7))"
    fi
    exit 0
  fi

  if [ "$CLIORBIT_FORCE" -eq 0 ] && [ "$CLIORBIT_BUILD_ONLY" -eq 0 ]; then
    existing_app=$(find_installed_app || true)
    if [ -n "$existing_app" ]; then
      installed_commit=$(read_json_field "$existing_app/Contents/Resources/install-meta.json" "commit")
      remote_sha=$(resolve_remote_sha)
      if [ -n "$installed_commit" ] && [ -n "$remote_sha" ] && [ "$installed_commit" = "$remote_sha" ]; then
        ok "CliOrbit is already up to date ($(printf '%s' "$installed_commit" | cut -c1-7)) at $existing_app"
        printf '  Pass --force to rebuild anyway.\n'
        exit 0
      fi
    fi
  fi

  ensure_rust
  ensure_node_and_pnpm
  sync_source
  build_from_source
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

  if [ "$CLIORBIT_FROM_SOURCE" -eq 1 ]; then
    info "Building CliOrbit from source for macOS ($(uname -m))..."
    do_source_mode
  else
    info "Installing CliOrbit prebuilt release for macOS ($(uname -m))..."
    do_prebuilt_install_or_check
  fi
}

main "$@"
