#!/bin/sh
set -eu

REPO_RAW="https://raw.githubusercontent.com/mantrakp04/ardia-plugins/main"
SOURCE="${ARDIA_PLUGINS_SOURCE:-$REPO_RAW}"
PLUGINS="compact-command-bar arc-ify"
FILE_RULE='^[a-z0-9_-]+(/[a-z0-9_-]+)*\.json$'
MAX_FILE_BYTES=1048576

say() { printf '%s\n' "$*"; }
fail() { printf 'ardia-plugins: %s\n' "$*" >&2; exit 1; }

usage() {
  say "Installs an Ardia plugin. A settings plugin is written into ~/.config/ardia/config.json with the"
  say "ardia command, and a running Ardia applies it at once. A folder plugin is copied into the"
  say "plugins folder in ~/.config/ardia, and you turn it on in Ardia's Settings › Plugins."
  say ""
  say "usage: install.sh <plugin>            install a plugin"
  say "       install.sh --remove <plugin>   put back what the plugin changed"
  say "       install.sh --list              list the plugins"
  say ""
  say "ARDIA_PLUGINS_SOURCE=<folder> installs from a local checkout instead of GitHub."
  say "ARDIA_DATA_DIR=<folder> installs a folder plugin into <folder>/config/plugins instead."
}

locate_ardia() {
  if command -v ardia >/dev/null 2>&1; then command -v ardia; return 0; fi
  for candidate in "$HOME/.local/bin/ardia" "/usr/local/bin/ardia" "/opt/homebrew/bin/ardia"; do
    if [ -x "$candidate" ]; then say "$candidate"; return 0; fi
  done
  return 1
}

find_ardia() {
  locate_ardia || fail "the ardia command isn't installed. In Ardia, open Settings, search for \"command line\", and install it."
}

check_name() {
  case "$1" in
    ''|*[!a-z0-9-]*) fail "\"$1\" isn't a plugin name (try --list)" ;;
  esac
}

check_file_path() {
  case "$1" in
    /*|*..*|*//*) fail "the plugin lists a file outside its folder: $1" ;;
  esac
  [ "${#1}" -le 200 ] || fail "the plugin lists a file with too long a name"
  printf '%s\n' "$1" | grep -Eq "$FILE_RULE" || fail "the plugin lists a file this installer won't copy: $1"
}

check_no_links() {
  path="$1"
  rest="$2"
  [ ! -L "$path" ] || fail "$path is a link; this installer only copies plain files"
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) part="${rest%%/*}"; rest="${rest#*/}" ;;
      *) part="$rest"; rest="" ;;
    esac
    path="$path/$part"
    [ ! -L "$path" ] || fail "$path is a link; this installer only copies plain files"
  done
}

fetch_plugin() {
  check_name "$1"
  case "$SOURCE" in
    http://*|https://*)
      curl -fsSL --max-filesize "$MAX_FILE_BYTES" "$SOURCE/plugins/$1/plugin.json" -o "$2" 2>/dev/null \
        || fail "no plugin named \"$1\" (try --list)" ;;
    *)
      check_no_links "$SOURCE/plugins/$1" plugin.json
      [ -f "$SOURCE/plugins/$1/plugin.json" ] || fail "no plugin named \"$1\" in $SOURCE"
      cp "$SOURCE/plugins/$1/plugin.json" "$2" ;;
  esac
  check_fetched "$2" plugin.json
}

check_fetched() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then fail "couldn't fetch $2"; fi
  size=$(wc -c < "$1" | tr -d ' ')
  [ "$size" -le "$MAX_FILE_BYTES" ] || fail "$2 is larger than 1 MB"
}

fetch_plugin_file() {
  name="$1"
  rel="$2"
  dest="$3"
  case "$rel" in
    */*) mkdir -p "${dest%/*}" ;;
  esac
  case "$SOURCE" in
    http://*|https://*)
      curl -fsSL --max-filesize "$MAX_FILE_BYTES" "$SOURCE/plugins/$name/$rel" -o "$dest" 2>/dev/null \
        || fail "couldn't download $rel" ;;
    *)
      check_no_links "$SOURCE/plugins/$name" "$rel"
      [ -f "$SOURCE/plugins/$name/$rel" ] || fail "the plugin lists $rel, which isn't in $SOURCE/plugins/$name"
      cp "$SOURCE/plugins/$name/$rel" "$dest" ;;
  esac
  check_fetched "$dest" "$rel"
}

plugin_entries() {
  osascript -l JavaScript - "$1" "$2" <<'JS'
function run(argv) {
  const text = $.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, null);
  if (text.isNil()) throw new Error("can't read the plugin file");
  const plugin = JSON.parse(text.js);
  if (argv[1] === "manifest") {
    if (plugin.manifest === undefined) return "";
    return Number.isInteger(plugin.manifest) ? String(plugin.manifest) : "unknown";
  }
  if (argv[1] === "files") {
    const contributes = plugin.contributes === undefined ? {} : plugin.contributes;
    if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) throw new Error("bad contributes");
    const themes = contributes.themes === undefined ? [] : contributes.themes;
    if (!Array.isArray(themes) || themes.length > 8) throw new Error("bad themes");
    const key = plugin.manifest === 3 ? "path" : "file";
    const options = contributes.options === undefined ? [] : contributes.options;
    if (!Array.isArray(options) || options.length > 24) throw new Error("bad options");
    const partials = options.filter((option) => option && option.theme !== undefined).map((option) => option.theme);
    const files = ["plugin.json"].concat(themes.map((theme) => theme && theme[key]), partials);
    const rule = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*\.json$/;
    if (!files.every((file) => typeof file === "string" && file.length <= 200 && rule.test(file))) throw new Error("bad file");
    return files.filter((file, i) => files.indexOf(file) === i).join("\n");
  }
  const section = plugin[argv[1]];
  const plain = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
  if (argv[1] === "title") return plain(plugin.title || plugin.name);
  if (argv[1] === "requires") return plain(plugin.requires || "");
  if (!section || typeof section !== "object" || Array.isArray(section)) return "";
  return Object.keys(section).map((key) => key + "\t" + JSON.stringify(section[key])).join("\n");
}
JS
}

apply_section() {
  ardia_bin="$1"; file="$2"; section="$3"; requires="$4"
  entries=$(plugin_entries "$file" "$section") || fail "the plugin file doesn't parse"
  [ -n "$entries" ] || fail "the plugin has no $section"
  printf '%s\n' "$entries" | while IFS="$(printf '\t')" read -r key value; do
    if ! output=$("$ardia_bin" config set "$key" "$value" 2>&1); then
      printf '%s\n' "$output" >&2
      if [ -n "$requires" ]; then
        fail "this Ardia doesn't know \"$key\" yet. Update Ardia to $requires or later (Settings › General › Check for Updates; the nightly channel gets it first), then run this again."
      fi
      fail "couldn't set $key"
    fi
    say "  set $key"
  done
}

config_dir() {
  if [ -n "${ARDIA_DATA_DIR:-}" ]; then
    say "$ARDIA_DATA_DIR/config"
  else
    say "$HOME/.config/ardia"
  fi
}

install_folder() {
  name="$1"
  title="$2"
  files=$(plugin_entries "$tmp/plugin.json" files) || fail "the plugin file lists files this installer won't copy"
  mkdir "$tmp/$name"
  for rel in $files; do
    check_file_path "$rel"
    if [ "$rel" = plugin.json ]; then
      cp "$tmp/plugin.json" "$tmp/$name/plugin.json"
    else
      fetch_plugin_file "$name" "$rel" "$tmp/$name/$rel"
    fi
  done

  plugins_dir="$(config_dir)/plugins"
  mkdir -p "$plugins_dir"
  target="$plugins_dir/$name"
  if [ -L "$target" ]; then
    fail "$target is a link to another folder. Update that folder, or delete the link and run this again."
  fi
  if [ -e "$target" ] && [ ! -d "$target" ]; then
    fail "$target is in the way and isn't a folder"
  fi

  stage="$plugins_dir/.$name.new.$$"
  mkdir "$stage" || fail "couldn't make $stage"
  for rel in $files; do
    case "$rel" in
      */*) mkdir -p "$stage/${rel%/*}" ;;
    esac
    cp "$tmp/$name/$rel" "$stage/$rel"
  done

  if [ -d "$target" ]; then
    old="$plugins_dir/.$name.old.$$"
    mv "$target" "$old"
  fi
  mv "$stage" "$target"
  stage=""
  if [ -n "$old" ]; then
    rm -rf "$old"
    old=""
  fi
  say "Installed $title in $target"
  if [ "$manifest" = 3 ]; then
    say "Turn it on in Ardia: Settings › Plugins › Plugin Access › $title. An update asks you to approve it again."
  else
    say "Turn it on in Ardia: Settings › Plugins › $title. An update asks you to approve it again."
  fi
}

remove_v3_folder() {
  name="$1"
  title="$2"
  plugins_dir="$(config_dir)/plugins"
  target="$plugins_dir/$name"
  if [ -L "$target" ]; then
    fail "$target is a link to another folder. Delete the link yourself."
  fi
  if [ ! -d "$target" ]; then
    say "  $title isn't installed in $plugins_dir"
    return 0
  fi
  old="$plugins_dir/.$name.old.$$"
  mv "$target" "$old" || fail "couldn't move $target"
  rm -rf "$old"
  old=""
  say "  removed it. Ardia puts back the theme and settings it changed."
}

remove_folder() {
  name="$1"
  title="$2"
  refusal="Turn $title off in Settings › Plugins first, then run this again, or use Remove on its page there."
  if ! ardia_bin=$(locate_ardia); then
    fail "the ardia command isn't installed, so this can't turn $title off. $refusal"
  fi
  if ! output=$("$ardia_bin" plugins disable "$name" 2>&1); then
    printf '%s\n' "$output" >&2
    fail "couldn't turn $title off (Ardia isn't running, or its command line control is off). $refusal"
  fi
  say "  turned it off"
  if ! output=$("$ardia_bin" plugins remove "$name" 2>&1); then
    printf '%s\n' "$output" >&2
    fail "$title is off, but couldn't be removed. Remove it in Settings › Plugins."
  fi
  say "  removed it"
}

cleanup() {
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
  if [ -n "$old" ] && [ -d "$old" ]; then
    if [ -e "$target" ] || [ -L "$target" ]; then rm -rf "$old"; else mv "$old" "$target"; fi
  fi
  if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
}

[ $# -gt 0 ] || { usage; exit 1; }
mode=install
case "$1" in
  -h|--help) usage; exit 0 ;;
  --list)
    for name in $PLUGINS; do say "$name"; done
    exit 0 ;;
  --remove) mode=remove; shift; [ $# -gt 0 ] || { usage; exit 1; } ;;
esac
name="$1"
check_name "$name"

tmp=""
stage=""
old=""
target=""
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
tmp=$(mktemp -d)
fetch_plugin "$name" "$tmp/plugin.json"
manifest=$(plugin_entries "$tmp/plugin.json" manifest) || fail "the plugin file doesn't parse"
title=$(plugin_entries "$tmp/plugin.json" title) || fail "the plugin file doesn't parse"
requires=$(plugin_entries "$tmp/plugin.json" requires) || fail "the plugin file doesn't parse"

case "$manifest" in
  3)
    if [ "$mode" = install ]; then
      say "Installing $title"
      install_folder "$name" "$title"
    else
      say "Removing $title"
      remove_v3_folder "$name" "$title"
      say "Done."
    fi
    exit 0 ;;
  2)
    if [ "$mode" = install ]; then
      say "Installing $title"
      install_folder "$name" "$title"
    else
      say "Removing $title"
      remove_folder "$name" "$title"
      say "Done."
    fi
    exit 0 ;;
  ''|0|1) ;;
  *) fail "this plugin needs a newer installer. Get the latest install.sh and run it again." ;;
esac

ardia_bin=$(find_ardia)

if [ "$mode" = install ]; then
  say "Installing $title"
  apply_section "$ardia_bin" "$tmp/plugin.json" settings "$requires"
  say "Done. Ardia picks it up at once; to remove it: install.sh --remove $name"
else
  say "Removing $title"
  apply_section "$ardia_bin" "$tmp/plugin.json" reset "$requires"
  say "Done."
fi
