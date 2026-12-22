#!/usr/bin/env bash
# Installs (or updates) / uninstalls the memory OpenCode adapter (Linux / macOS).
#
# Usage:
#   ./install.sh [--config-dir <dir>] [--uninstall] [--purge-data] [--help]
#
# Default config dir: ${XDG_CONFIG_HOME:-$HOME/.config}/opencode
#
# Installed:
#   <config>/plugins/memory/
#     index.ts                     entry (re-exports the OpenCode adapter; auto-discovered by OpenCode)
#     core/*.ts                    host-agnostic core (layout / ops / api / tools / storage / ...)
#     adapters/opencode/index.ts   OpenCode V2 adapter (9 tools + 3 session hooks)
#   <config>/AGENTS.md                        memory policy, merged by markers
#   <config>/commands/{remember,recall,memory}.md
#   <config>/memory/                          memory store (README.md from memory-template, never overwritten)
#
# Install also removes legacy v0.2 root modules (types.ts, text.ts, storage.ts,
# search.ts, domain.ts, review.ts, source.ts) if they are left at the plugin root,
# the legacy plugin directory (<config>/plugins/global-memory) and legacy AGENTS.md
# markers (<!-- global-memory:begin/end -->). It never touches core/ or adapters/.
#
# Uninstall (--uninstall) removes:
#   <config>/plugins/memory/ (whole directory; plus legacy plugins/global-memory if present)
#   <config>/commands/{remember,recall,memory}.md (only these three)
#   the <!-- memory:begin --> ... <!-- memory:end --> section in <config>/AGENTS.md
# Memory data (<config>/memory) is KEPT by default; pass --purge-data to delete it too.
#
# The adapter imports the core with relative paths (../../core/*.ts), so the layout above
# must be kept as-is when copying the files.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CONFIG_DIR=""
UNINSTALL=0
PURGE_DATA=0
TMP_FILE=""
MERGE_RESULT=""

MARKER_BEGIN='<!-- memory:begin -->'
MARKER_END='<!-- memory:end -->'
LEGACY_MARKER_BEGIN='<!-- global-memory:begin -->'
LEGACY_MARKER_END='<!-- global-memory:end -->'
LEGACY_ROOT_MODULES="types.ts text.ts storage.ts search.ts domain.ts review.ts source.ts"

usage() {
  cat <<'EOF'
Usage: ./install.sh [options]

Options:
  --config-dir <dir>   OpenCode config directory (default: ${XDG_CONFIG_HOME:-$HOME/.config}/opencode)
  --uninstall          remove plugin, the 3 slash commands and the AGENTS.md marker section
  --purge-data         with --uninstall: also delete the memory store directory
  --help               show this help

Installs / updates the memory OpenCode adapter:
  <config>/plugins/memory/{index.ts,core/,adapters/opencode/}
  <config>/AGENTS.md (policy section merged between memory:begin/end markers)
  <config>/commands/{remember,recall,memory}.md
  <config>/memory/ (initialized from memory-template/README.md; existing data kept)

Memory data is kept by default on uninstall; pass --purge-data to delete it.
EOF
}

cleanup() {
  if [ -n "$TMP_FILE" ] && [ -f "$TMP_FILE" ]; then
    rm -f "$TMP_FILE"
  fi
}
trap cleanup EXIT

make_tmp() {
  TMP_FILE="$(mktemp "${TMPDIR:-/tmp}/memory.XXXXXX")"
}

# 0 = file has a line equal to the begin marker (ignoring CR), 1 = not found
# Usage: has_begin_marker <file> [begin_marker]
has_begin_marker() {
  local target="$1"
  local begin="${2:-$MARKER_BEGIN}"
  awk -v begin="$begin" '
    {
      s = $0
      sub(/\r$/, "", s)
      if (s == begin) { found = 1; exit }
    }
    END { exit(found ? 0 : 1) }
  ' "$target"
}

# Merge the policy section into target AGENTS.md by markers.
# - markers present: replace that section (markers included), keep everything else
# - markers absent: append the policy (separated by a blank line), keep existing content
# - target missing: create it from the policy file
# Sets MERGE_RESULT to created | updated | appended.
merge_agents_md() {
  local policy_file="$1"
  local target="$2"

  if [ ! -f "$target" ]; then
    make_tmp
    cat "$policy_file" > "$TMP_FILE"
    mv -f "$TMP_FILE" "$target"
    TMP_FILE=""
    MERGE_RESULT="created"
    return 0
  fi

  if has_begin_marker "$target"; then
    MERGE_RESULT="updated"
  else
    MERGE_RESULT="appended"
  fi

  make_tmp
  awk -v begin="$MARKER_BEGIN" -v end="$MARKER_END" '
    NR == FNR { policy[++np] = $0; next }
    {
      printed = 1
      s = $0
      sub(/\r$/, "", s)
      if (skipping) {
        if (s == end) skipping = 0
        next
      }
      if (!found && s == begin) {
        found = 1
        for (i = 1; i <= np; i++) print policy[i]
        skipping = 1
        next
      }
      print $0
    }
    END {
      if (!found) {
        if (printed) print ""
        for (i = 1; i <= np; i++) print policy[i]
      }
    }
  ' "$policy_file" "$target" > "$TMP_FILE"
  mv -f "$TMP_FILE" "$target"
  TMP_FILE=""
}

# Remove the marker section (markers included) from target AGENTS.md; keep the rest.
# Trailing blank lines left behind by the removed section are trimmed.
# Usage: remove_agents_section <file> [begin_marker] [end_marker]
remove_agents_section() {
  local target="$1"
  local begin="${2:-$MARKER_BEGIN}"
  local end="${3:-$MARKER_END}"
  make_tmp
  awk -v begin="$begin" -v end="$end" '
    {
      s = $0
      sub(/\r$/, "", s)
      if (skipping) {
        if (s == end) skipping = 0
        next
      }
      if (!found && s == begin) {
        found = 1
        skipping = 1
        next
      }
      lines[++n] = $0
    }
    END {
      if (!found) {
        for (i = 1; i <= n; i++) print lines[i]
        exit
      }
      while (n > 0 && lines[n] ~ /^[ \t\r]*$/) n--
      for (i = 1; i <= n; i++) print lines[i]
    }
  ' "$target" > "$TMP_FILE"
  mv -f "$TMP_FILE" "$target"
  TMP_FILE=""
}

# ------------------------------------------------------------------ arguments

while [ $# -gt 0 ]; do
  case "$1" in
    --config-dir)
      if [ $# -lt 2 ] || [ -z "$2" ]; then
        echo "error: --config-dir requires a directory" >&2
        exit 2
      fi
      CONFIG_DIR="$2"
      shift 2
      ;;
    --config-dir=*)
      CONFIG_DIR="${1#--config-dir=}"
      if [ -z "$CONFIG_DIR" ]; then
        echo "error: --config-dir requires a directory" >&2
        exit 2
      fi
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --purge-data)
      PURGE_DATA=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$CONFIG_DIR" ]; then
  CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
fi
# strip trailing slashes (keep a lone "/" so the guard below can reject it)
while [ "${#CONFIG_DIR}" -gt 1 ] && [ "${CONFIG_DIR%/}" != "$CONFIG_DIR" ]; do
  CONFIG_DIR="${CONFIG_DIR%/}"
done
if [ -z "$CONFIG_DIR" ] || [ "$CONFIG_DIR" = "/" ]; then
  echo "error: refusing to use '$CONFIG_DIR' as config dir" >&2
  exit 2
fi

PLUGIN_DIR="$CONFIG_DIR/plugins/memory"
LEGACY_PLUGIN_DIR="$CONFIG_DIR/plugins/global-memory"
CORE_DIR="$PLUGIN_DIR/core"
ADAPTER_DIR="$PLUGIN_DIR/adapters/opencode"
COMMANDS_DIR="$CONFIG_DIR/commands"
AGENTS_PATH="$CONFIG_DIR/AGENTS.md"
MEMORY_DIR="$CONFIG_DIR/memory"

# ------------------------------------------------------------------ uninstall

uninstall_all() {
  echo "config dir: $CONFIG_DIR"
  echo "Uninstalling memory ..."

  # 1. plugin directory (current + legacy location)
  if [ -d "$PLUGIN_DIR" ]; then
    rm -rf "$PLUGIN_DIR"
    echo "  [ok] removed plugin  -> $PLUGIN_DIR"
  else
    echo "  [skip] plugin not found: $PLUGIN_DIR"
  fi
  if [ -d "$LEGACY_PLUGIN_DIR" ]; then
    rm -rf "$LEGACY_PLUGIN_DIR"
    echo "  [ok] removed legacy plugin -> $LEGACY_PLUGIN_DIR"
  fi
  # remove the plugins directory if it is now empty (only if empty - user files are never touched)
  PLUGINS_DIR="$CONFIG_DIR/plugins"
  if [ -d "$PLUGINS_DIR" ] && [ -z "$(ls -A "$PLUGINS_DIR" 2>/dev/null)" ]; then
    rmdir "$PLUGINS_DIR"
    echo "  [ok] removed empty dir -> $PLUGINS_DIR"
  fi

  # 2. commands (only the three files we install)
  removed_commands=""
  for name in remember.md recall.md memory.md; do
    if [ -f "$COMMANDS_DIR/$name" ]; then
      rm -f "$COMMANDS_DIR/$name"
      removed_commands="$removed_commands $name"
    fi
  done
  if [ -n "$removed_commands" ]; then
    echo "  [ok] removed commands:$removed_commands"
  else
    echo "  [skip] no memory commands found in $COMMANDS_DIR"
  fi
  if [ -d "$COMMANDS_DIR" ] && [ -z "$(ls -A "$COMMANDS_DIR" 2>/dev/null)" ]; then
    rmdir "$COMMANDS_DIR"
    echo "  [ok] removed empty dir -> $COMMANDS_DIR"
  fi

  # 3. AGENTS.md marker section (current + legacy markers; other content kept)
  if [ -f "$AGENTS_PATH" ]; then
    changed=0
    if has_begin_marker "$AGENTS_PATH" "$MARKER_BEGIN"; then
      remove_agents_section "$AGENTS_PATH" "$MARKER_BEGIN" "$MARKER_END"
      changed=1
    fi
    if has_begin_marker "$AGENTS_PATH" "$LEGACY_MARKER_BEGIN"; then
      remove_agents_section "$AGENTS_PATH" "$LEGACY_MARKER_BEGIN" "$LEGACY_MARKER_END"
      changed=1
    fi
    if [ "$changed" -eq 1 ]; then
      if [ -s "$AGENTS_PATH" ]; then
        echo "  [ok] removed memory section from AGENTS.md"
      else
        # the file only held our section - delete it to leave no residue
        rm -f "$AGENTS_PATH"
        echo "  [ok] removed memory section from AGENTS.md (empty file deleted)"
      fi
    else
      echo "  [skip] no memory section markers in AGENTS.md"
    fi
  else
    echo "  [skip] AGENTS.md not found: $AGENTS_PATH"
  fi

  # 4. memory data: kept by default, deleted only with --purge-data
  if [ "$PURGE_DATA" -eq 1 ]; then
    if [ -d "$MEMORY_DIR" ]; then
      rm -rf "$MEMORY_DIR"
      echo "  [ok] purged memory data -> $MEMORY_DIR"
    else
      echo "  [skip] memory data not found: $MEMORY_DIR"
    fi
  else
    echo "  [keep] memory data kept at: $MEMORY_DIR"
    echo "         (re-run with --uninstall --purge-data to delete it)"
  fi

  echo ""
  echo "Uninstall done. Restart the OpenCode service:"
  echo "  opencode service restart"
}

# ------------------------------------------------------------------ install

install_all() {
  echo "config dir: $CONFIG_DIR"
  mkdir -p "$CONFIG_DIR"

  # 1. plugin (entry + core + OpenCode adapter)
  mkdir -p "$CORE_DIR" "$ADAPTER_DIR"
  cp "$SCRIPT_DIR"/core/*.ts "$CORE_DIR"/
  cp "$SCRIPT_DIR/adapters/opencode/index.ts" "$ADAPTER_DIR/index.ts"
  # Entry: re-export the OpenCode adapter (OpenCode auto-discovers <plugin>/index.ts)
  printf '%s\n' 'export { default } from "./adapters/opencode/index.ts"' > "$PLUGIN_DIR/index.ts"
  echo "  [ok] plugin  -> $PLUGIN_DIR (core + adapters/opencode + index.ts)"

  # 1a. remove the legacy plugin directory (plugins/global-memory) if present
  if [ -d "$LEGACY_PLUGIN_DIR" ]; then
    rm -rf "$LEGACY_PLUGIN_DIR"
    echo "  [ok] removed legacy plugin -> $LEGACY_PLUGIN_DIR"
  fi

  # 1b. remove legacy v0.2 root modules left at the plugin root
  #     (only these exact file names; core/ and adapters/ are untouched)
  removed_legacy=""
  for name in $LEGACY_ROOT_MODULES; do
    if [ -f "$PLUGIN_DIR/$name" ]; then
      rm -f "$PLUGIN_DIR/$name"
      removed_legacy="$removed_legacy $name"
    fi
  done
  if [ -n "$removed_legacy" ]; then
    echo "  [ok] removed legacy v0.2 root modules:$removed_legacy"
  else
    echo "  [ok] no legacy v0.2 root modules to clean"
  fi

  # 2. global AGENTS.md (merge by markers, keep unrelated user content)
  #    first migrate away the legacy global-memory marker section if present
  if [ -f "$AGENTS_PATH" ] && has_begin_marker "$AGENTS_PATH" "$LEGACY_MARKER_BEGIN"; then
    remove_agents_section "$AGENTS_PATH" "$LEGACY_MARKER_BEGIN" "$LEGACY_MARKER_END"
    echo "  [ok] removed legacy AGENTS.md section (migrated)"
    if [ -f "$AGENTS_PATH" ] && [ ! -s "$AGENTS_PATH" ]; then
      rm -f "$AGENTS_PATH"
    fi
  fi
  merge_agents_md "$SCRIPT_DIR/instructions/AGENTS.md" "$AGENTS_PATH"
  case "$MERGE_RESULT" in
    created) echo "  [ok] AGENTS.md created" ;;
    updated) echo "  [ok] AGENTS.md section updated" ;;
    *) echo "  [ok] AGENTS.md section appended (existing content kept)" ;;
  esac

  # 3. global slash commands
  mkdir -p "$COMMANDS_DIR"
  cp "$SCRIPT_DIR"/commands/*.md "$COMMANDS_DIR"/
  echo "  [ok] commands -> $COMMANDS_DIR (/remember /recall /memory)"

  # 4. memory store
  mkdir -p "$MEMORY_DIR/entries" "$MEMORY_DIR/archive"
  if [ ! -f "$MEMORY_DIR/README.md" ]; then
    cp "$SCRIPT_DIR/memory-template/README.md" "$MEMORY_DIR/README.md"
  fi
  echo "  [ok] memory  -> $MEMORY_DIR"

  # 5. global skills (optional, same as install.ps1)
  if [ -d "$SCRIPT_DIR/skills" ]; then
    mkdir -p "$CONFIG_DIR/skills"
    cp -R "$SCRIPT_DIR"/skills/. "$CONFIG_DIR/skills"/
    echo "  [ok] skills  -> $CONFIG_DIR/skills"
  fi

  echo ""
  echo "Done. Restart the OpenCode service so the new tools are picked up:"
  echo "  opencode service restart"
}

if [ "$UNINSTALL" -eq 1 ]; then
  uninstall_all
  exit 0
fi

if [ "$PURGE_DATA" -eq 1 ]; then
  echo "Note: --purge-data only takes effect together with --uninstall; nothing purged."
fi

install_all
