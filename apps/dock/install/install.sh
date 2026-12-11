#!/bin/sh
set -eu

main() {
  origin="@ORIGIN@"
  convex_url="@CONVEX_URL@"
  version="@VERSION@"
  script_sha="@SCRIPT_SHA@"
  node_version="@NODE_VERSION@"
  signer="HX7739G8FX"
  install_root="${AUTOPR_DOCK_HOME:-$HOME/.autopr/dock-install}"
  bin_dir="${AUTOPR_BIN_DIR:-$HOME/.autopr/bin}"

  modify_path=1
  [ "${AUTOPR_NO_MODIFY_PATH:-}" = 1 ] && modify_path=0
  for arg in "$@"; do
    case "$arg" in
      --no-modify-path) modify_path=0 ;;
      *) fail "unknown option: $arg" ;;
    esac
  done

  case "$origin" in
    https://*) proto='=https' ;;
    http://127.0.0.1:* | http://localhost:*) proto='=http' ;;
    *) fail "Autopr must be served over https: $origin" ;;
  esac

  [ "$(id -u)" != 0 ] || fail "do not install as root; threads run commands with this user's permissions, so install it as the user that should host them"
  command -v curl >/dev/null 2>&1 || fail "curl is required"
  command -v tar >/dev/null 2>&1 || fail "tar is required"

  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) fail "unsupported system $(uname -s); this installer supports Linux and macOS" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) cpu=x64 ;;
    arm64 | aarch64) cpu=arm64 ;;
    *) fail "unsupported architecture $(uname -m)" ;;
  esac
  if [ "$os" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    cpu=arm64
  fi
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    fail "musl-based Linux, such as Alpine, is not supported; use a glibc distribution"
  fi

  case "$os-$cpu" in
@NODE_CASES@
  esac

  if command -v sha256sum >/dev/null 2>&1; then
    digest() { sha256sum "$1" | cut -d ' ' -f 1; }
  elif command -v shasum >/dev/null 2>&1; then
    digest() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
  else
    fail "sha256sum or shasum is required to check the download"
  fi

  umask 077
  mkdir -p "$install_root" "$bin_dir"
  umask 022
  install_root="$(cd "$install_root" && pwd)"
  bin_dir="$(cd "$bin_dir" && pwd)"
  stage="$(mktemp -d "$install_root/.new.XXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  trap 'exit 1' INT TERM HUP

  step "Downloading autopr dock $version"
  fetch "$proto" "$origin/dock/autopr-dock" "$stage/autopr-dock.mjs"
  check "$stage/autopr-dock.mjs" "$script_sha" "autopr dock"

  for installed in "$install_root"/*/node; do
    if [ -f "$installed" ] && [ "$(digest "$installed")" = "$node_sha" ]; then
      cp "$installed" "$stage/node"
      break
    fi
  done
  if [ ! -f "$stage/node" ]; then
    name="node-$node_version-$os-$cpu"
    step "Downloading Node.js $node_version for $os-$cpu"
    fetch '=https' "https://nodejs.org/dist/$node_version/$name.tar.gz" "$stage/node.tar.gz"
    check "$stage/node.tar.gz" "$archive_sha" "Node.js"
    tar -xzf "$stage/node.tar.gz" -C "$stage" "$name/bin/node"
    mv "$stage/$name/bin/node" "$stage/node"
    rm -rf "$stage/node.tar.gz" "${stage:?}/$name"
    check "$stage/node" "$node_sha" "Node.js"
  fi
  if [ "$os" = darwin ]; then
    step "Checking the code signature"
    codesign --verify --strict "$stage/node" 2>/dev/null || fail "the code signature of Node.js is invalid"
    team="$(codesign -dv "$stage/node" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
    [ "$team" = "$signer" ] || fail "Node.js is signed by team $team, expected $signer"
  fi

  printf '{"origin":"%s","convexUrl":"%s"}\n' "$origin" "$convex_url" > "$stage/site.json"
  printf '{"version":"%s","files":{"node":"%s","autopr-dock.mjs":"%s"}}\n' "$version" "$node_sha" "$script_sha" > "$stage/manifest.json"
  chmod 755 "$stage" "$stage/node"
  "$stage/node" "$stage/autopr-dock.mjs" dock version >/dev/null || fail "the downloaded program does not run on this machine"

  dest="$install_root/$version"
  step "Installing to $dest"
  rm -rf "$dest"
  mv "$stage" "$dest"
  quoted="$(printf '%s' "$dest" | sed "s/'/'\\\\''/g")"
  launcher="$bin_dir/.autopr.$$"
  printf "#!/bin/sh\nexec '%s/node' '%s/autopr-dock.mjs' \"\$@\"\n" "$quoted" "$quoted" > "$launcher"
  chmod 755 "$launcher"
  mv -f "$launcher" "$bin_dir/autopr"
  for old in "$install_root"/*/; do
    [ "$old" = "$dest/" ] || [ ! -f "${old}autopr-dock.mjs" ] || rm -rf "$old"
  done

  printf 'Installed autopr dock %s to %s\n' "$("$bin_dir/autopr" dock version)" "$bin_dir/autopr"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *)
      if [ "$modify_path" = 0 ] || ! add_to_path; then
        printf 'Add it to your PATH: export PATH="%s:$PATH"\n' "$bin_dir"
      fi
      ;;
  esac
  printf 'Run autopr dock in a terminal to pair this machine.\n'
}

fail() {
  printf 'autopr dock install: %s\n' "$1" >&2
  exit 1
}

step() {
  printf '%s\n' "$1" >&2
}

fetch() {
  progress=-sS
  [ -t 2 ] && progress=--progress-bar
  curl --proto "$1" --proto-redir "$1" "$progress" -fL --retry 3 -o "$3" "$2" || fail "download failed: $2"
}

check() {
  actual="$(digest "$1")"
  [ "$actual" = "$2" ] || fail "the checksum of $3 does not match: expected $2, got $actual. Run the installer again"
}

add_to_path() {
  case "$bin_dir" in
    *'"'* | *'$'* | *'`'* | *\\*) return 1 ;;
    "$HOME"/*) shown="\$HOME/${bin_dir#"$HOME"/}" ;;
    *) shown="$bin_dir" ;;
  esac
  line="export PATH=\"$shown:\$PATH\""
  case "$(basename "${SHELL:-sh}")" in
    fish)
      profile="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/autopr.fish"
      line="contains -- \"$shown\" \$PATH; or set -gx PATH \"$shown\" \$PATH"
      ;;
    zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash)
      profile="$HOME/.bashrc"
      if [ "$os" = darwin ]; then
        profile="$HOME/.bash_profile"
        for login in .bash_profile .bash_login .profile; do
          if [ -f "$HOME/$login" ]; then profile="$HOME/$login"; break; fi
        done
      fi
      ;;
    *) profile="$HOME/.profile" ;;
  esac
  if [ -f "$profile" ] && grep -qxF "$line" "$profile"; then
    printf '%s already adds %s to PATH. Open a new terminal to use it.\n' "$profile" "$bin_dir"
    return 0
  fi
  mkdir -p "$(dirname "$profile")" 2>/dev/null || return 1
  printf '\n# autopr dock\n%s\n' "$line" >> "$profile" 2>/dev/null || return 1
  printf 'Added this line to %s:\n  %s\nOpen a new terminal, or run that line, to use autopr.\n' "$profile" "$line"
}

main "$@"
