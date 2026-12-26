#!/usr/bin/env bash
# Idempotent installer & uninstaller for Kraal's fail-open agent telemetry collector.
# Configures Claude Code and/or Antigravity CLI (agy) statusLine hooks without
# clobbering existing settings or duplicating chained statusLine commands.
set -euo pipefail

src_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
default_bin_dir="${KRAAL_TELEMETRY_BIN_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kraal/telemetry/bin}"
bin_dir="$default_bin_dir"
mode="install"
want_claude=0
want_agy=0
want_all=0

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Install or uninstall Kraal's fail-open agent telemetry statusLine hook.

Options:
  --claude            Configure Claude Code settings.json
  --agy               Configure Antigravity CLI (agy) settings.json
  --all               Configure both Claude Code and agy
  --bin-dir <dir>     Install collector scripts into <dir>
  --target-dir <dir>  Alias for --bin-dir <dir>
  --uninstall         Restore previous statusLine and remove Kraal hook
  -h, --help          Show this help message

Environment overrides:
  CLAUDE_CONFIG_DIR         Claude config dir (default: ~/.claude)
  AGY_CONFIG_DIR            Antigravity CLI config dir (default: ~/.gemini/antigravity-cli)
  KRAAL_TELEMETRY_BIN_DIR   Collector install directory
  XDG_CONFIG_HOME           Base directory for chain.<engine> files
  XDG_DATA_HOME             Base directory for default collector bin dir
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --claude)
      want_claude=1
      shift
      ;;
    --agy)
      want_agy=1
      shift
      ;;
    --all)
      want_all=1
      shift
      ;;
    --bin-dir|--target-dir)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        printf 'Error: %s requires a directory argument\n' "$1" >&2
        exit 2
      fi
      bin_dir="$2"
      shift 2
      ;;
    --uninstall)
      mode="uninstall"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v jq >/dev/null 2>&1; then
  printf 'Error: jq is required to safely update harness settings.json\n' >&2
  exit 1
fi

claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
agy_dir="${AGY_CONFIG_DIR:-$HOME/.gemini/antigravity-cli}"
chain_dir="${XDG_CONFIG_HOME:-$HOME/.config}/kraal/telemetry"

engines=()
if [ "$want_all" -eq 1 ]; then
  engines=(claude agy)
elif [ "$want_claude" -eq 1 ] || [ "$want_agy" -eq 1 ]; then
  [ "$want_claude" -eq 1 ] && engines+=(claude)
  [ "$want_agy" -eq 1 ] && engines+=(agy)
else
  if [ -d "$claude_dir" ] || [ -f "$claude_dir/settings.json" ] || [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    engines+=(claude)
  fi
  if [ -d "$agy_dir" ] || [ -f "$agy_dir/settings.json" ] || [ -n "${AGY_CONFIG_DIR:-}" ]; then
    engines+=(agy)
  fi
fi

settings_path_for() {
  case "$1" in
    claude) printf '%s/settings.json' "$claude_dir" ;;
    agy) printf '%s/settings.json' "$agy_dir" ;;
    *) return 1 ;;
  esac
}

validate_settings_file() {
  local file="$1"
  [ -e "$file" ] || return 0
  if [ ! -f "$file" ]; then
    printf 'Error: %s exists and is not a regular file\n' "$file" >&2
    return 1
  fi
  if ! jq -e 'type == "object"' "$file" >/dev/null 2>&1; then
    printf 'Error: %s is not a valid JSON object; refusing to modify it\n' "$file" >&2
    return 1
  fi
}

resolve_symlink_target() {
  local path="$1"
  local resolved=""
  if [ -L "$path" ]; then
    if command -v readlink >/dev/null 2>&1; then
      resolved="$(readlink -f "$path" 2>/dev/null || true)"
    fi
    if [ -z "$resolved" ] && command -v realpath >/dev/null 2>&1; then
      resolved="$(realpath "$path" 2>/dev/null || true)"
    fi
    if [ -n "$resolved" ]; then
      printf '%s' "$resolved"
      return 0
    fi
  fi
  printf '%s' "$path"
}

write_file_atomic() {
  local dest="$1"
  local content="$2"
  local mode_override="${3:-}"
  local target dir tmp orig_mode=""
  target="$(resolve_symlink_target "$dest")"
  dir="$(dirname "$target")"
  mkdir -p "$dir"
  if [ -f "$target" ] && [ -z "$mode_override" ]; then
    orig_mode="$(stat -c '%a' "$target" 2>/dev/null || stat -f '%Lp' "$target" 2>/dev/null || true)"
  fi
  tmp="$(mktemp "${target}.tmp.XXXXXX")"
  printf '%s\n' "$content" > "$tmp"
  if [ -n "$mode_override" ]; then
    chmod "$mode_override" "$tmp"
  elif [ -n "$orig_mode" ]; then
    chmod "$orig_mode" "$tmp" 2>/dev/null || true
  fi
  mv -f "$tmp" "$target"
}

install_binaries() {
  mkdir -p "$bin_dir"
  local src_real bin_real
  src_real="$(cd "$src_dir" && pwd -P)"
  bin_real="$(cd "$bin_dir" && pwd -P)"
  local script tmp
  for script in kraal-telemetry-statusline kraal-telemetry-collect; do
    if [ ! -f "$src_dir/$script" ]; then
      printf 'Error: collector script not found: %s\n' "$src_dir/$script" >&2
      exit 1
    fi
    if [ "$src_real" != "$bin_real" ]; then
      tmp="$(mktemp "$bin_dir/.${script}.tmp.XXXXXX")"
      cp "$src_dir/$script" "$tmp"
      chmod 0755 "$tmp"
      mv -f "$tmp" "$bin_dir/$script"
    else
      chmod 0755 "$bin_dir/$script"
    fi
  done
}

extract_statusline_command() {
  local file="$1"
  [ -f "$file" ] || return 0
  jq -r '
    if (.statusLine | type) == "object" and (.statusLine.command | type) == "string" then
      .statusLine.command
    elif (.statusLine | type) == "string" then
      .statusLine
    else
      ""
    end
  ' "$file"
}

install_engine() {
  local engine="$1"
  local settings_file chain_file prev_sl_file existing_cmd target_cmd updated
  settings_file="$(settings_path_for "$engine")"
  chain_file="$chain_dir/chain.${engine}"
  prev_sl_file="$chain_dir/prev-statusline.${engine}.json"
  target_cmd="$bin_dir/kraal-telemetry-statusline $engine"

  existing_cmd="$(extract_statusline_command "$settings_file")"

  if [ -n "$existing_cmd" ]; then
    case "$existing_cmd" in
      *kraal-telemetry-statusline*)
        # Already pointing to Kraal's wrapper: preserve existing chain files untouched.
        ;;
      *)
        write_file_atomic "$chain_file" "$existing_cmd" 0600
        if [ -f "$settings_file" ]; then
          write_file_atomic "$prev_sl_file" "$(jq -c '.statusLine' "$settings_file")" 0600
        fi
        ;;
    esac
  fi

  if [ "$engine" = "agy" ]; then
    if [ -f "$settings_file" ]; then
      updated="$(jq --arg cmd "$target_cmd" '
        .statusLine = ((.statusLine | if type == "object" then . else {} end) + {type: "command", command: $cmd, enabled: true})
      ' "$settings_file")"
    else
      updated="$(jq -n --arg cmd "$target_cmd" '{statusLine: {type: "command", command: $cmd, enabled: true}}')"
    fi
  else
    if [ -f "$settings_file" ]; then
      updated="$(jq --arg cmd "$target_cmd" '
        .statusLine = ((.statusLine | if type == "object" then . else {} end) + {type: "command", command: $cmd})
      ' "$settings_file")"
    else
      updated="$(jq -n --arg cmd "$target_cmd" '{statusLine: {type: "command", command: $cmd}}')"
    fi
  fi

  write_file_atomic "$settings_file" "$updated"
}

uninstall_engine() {
  local engine="$1"
  local settings_file chain_file prev_sl_file existing_cmd prev_cmd updated
  settings_file="$(settings_path_for "$engine")"
  chain_file="$chain_dir/chain.${engine}"
  prev_sl_file="$chain_dir/prev-statusline.${engine}.json"

  [ -f "$settings_file" ] || return 0

  existing_cmd="$(extract_statusline_command "$settings_file")"
  case "$existing_cmd" in
    *kraal-telemetry-statusline*) ;;
    *)
      # Not configured by Kraal; leave settings.json untouched.
      return 0
      ;;
  esac

  prev_cmd=""
  if [ -r "$chain_file" ]; then
    prev_cmd="$(< "$chain_file")"
    case "$prev_cmd" in
      *kraal-telemetry-statusline*) prev_cmd="" ;;
    esac
  fi

  if [ -n "$prev_cmd" ] && [ -r "$prev_sl_file" ] && jq -e '.' "$prev_sl_file" >/dev/null 2>&1; then
    updated="$(jq --slurpfile prev "$prev_sl_file" '.statusLine = $prev[0]' "$settings_file")"
  elif [ -n "$prev_cmd" ]; then
    updated="$(jq --arg cmd "$prev_cmd" '
      .statusLine = ((.statusLine | if type == "object" then . else {} end) + {type: "command", command: $cmd})
    ' "$settings_file")"
  else
    updated="$(jq 'del(.statusLine)' "$settings_file")"
  fi

  write_file_atomic "$settings_file" "$updated"
  rm -f "$chain_file" "$prev_sl_file"
}

# Validate all target settings.json files before mutating anything.
if [ "${#engines[@]}" -gt 0 ]; then
  for engine in "${engines[@]}"; do
    validate_settings_file "$(settings_path_for "$engine")"
  done
fi

if [ "$mode" = "install" ]; then
  install_binaries
  if [ "${#engines[@]}" -gt 0 ]; then
    for engine in "${engines[@]}"; do
      install_engine "$engine"
    done
  fi
else
  if [ "${#engines[@]}" -gt 0 ]; then
    for engine in "${engines[@]}"; do
      uninstall_engine "$engine"
    done
  fi
fi
