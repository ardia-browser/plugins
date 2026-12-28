#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
version=$(sed -n 's/^export const VERSION = "\([^"]*\)";$/\1/p' "$root/ts/src/computer/driver.ts")
cache=${ARDIA_CLI_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/ardia/cli}/cua-driver
[[ -n "$version" && -x "$root/ts/dist/ardia-ts" ]] || { echo "Build the CLI with ts/scripts/build.sh first" >&2; exit 1; }
work=$(mktemp -d "$HOME/ardia-kwin.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
mkdir -m 700 runtime
mkdir -p cli/current/bin "cli/cua-driver/$version" .local/share/applications .config
printf '[Plugins]\noverviewEnabled=false\n' > .config/kwinrc
cp "$root/ts/dist/ardia-ts" cli/current/bin/ardia
cp "$root/ts/dist/ardia-libc.so" cli/current/bin/
if [[ -f "$root/ts/dist/ardia-core" ]]; then cp "$root/ts/dist/ardia-core" cli/current/bin/; fi
if [[ -d "$cache/$version/linux" ]]; then cp -r "$cache/$version/linux" "cli/cua-driver/$version/"; fi

cat > session <<'SESSION'
#!/usr/bin/env bash
set -euo pipefail
cd "$HOME"
for dir in /usr/lib /usr/libexec /usr/lib/at-spi2-core /usr/libexec/at-spi2-core; do
  if [[ -x "$dir/at-spi-bus-launcher" && -x "$dir/at-spi2-registryd" ]]; then break; fi
done
[[ -x "$dir/at-spi-bus-launcher" && -x "$dir/at-spi2-registryd" ]] || { echo "Install AT-SPI 2 first" >&2; exit 1; }
cleanup() {
  if [[ -f setup.log ]]; then ardia computer stop || true; fi
  for child in "${pid:-}" "${registry:-}" "${launcher:-}" "$kwin"; do
    if [[ -n "$child" ]]; then kill "$child" 2>/dev/null || true; fi
  done
  wait
}
kwin_wayland --virtual --socket "$WAYLAND_DISPLAY" --no-lockscreen --no-kactivities --no-global-shortcuts &
kwin=$!
trap cleanup EXIT
gdbus wait --session -t 10 org.kde.KWin
[[ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]]
"$dir/at-spi-bus-launcher" --launch-immediately &
launcher=$!
gdbus wait --session -t 5 org.a11y.Bus
bus=$(gdbus call --session -d org.a11y.Bus -o /org/a11y/bus -m org.a11y.Bus.GetAddress)
[[ "$bus" == *"unix:path=$XDG_RUNTIME_DIR/at-spi/bus"* ]]
"$dir/at-spi2-registryd" &
registry=$!
gdbus wait --address "unix:path=$XDG_RUNTIME_DIR/at-spi/bus" -t 5 org.a11y.atspi.Registry
ardia computer setup | tee setup.log
grep -Fxq 'route: desktop; KDE Plasma on Wayland' setup.log
grep -Fxq 'kwin window capture: off' setup.log
read_window() {
  local args
  args=$(jq -c --argjson capture "$capture" --arg file "$1.png" '
    . + {tree_format:"elements", include_screenshot:$capture} + (if $capture then {screenshot_out_file:$file} else {} end)' <<< "$target")
  ardia computer call get_window_state "$args" > "$1.json"
  jq -e --argjson target "$target" '.window_title == "Ardia Plasma Test" and .window_id == $target.window_id' "$1.json" >/dev/null
  if [[ "$capture" == true ]]; then
    jq -e '.screenshot_frame_valid' "$1.json" >/dev/null
    [[ -s "$1.png" ]]
  fi
}
for capture in false true; do
  if [[ "$capture" == true ]]; then ardia computer kwin-capture on; fi
  QT_QPA_PLATFORM=wayland QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 kdialog --title "Ardia Plasma Test" --inputbox "Test Field" "" > response &
  pid=$!
  deadline=$((SECONDS + 10))
  while :; do
    target=$(ardia computer call list_windows '{}' | jq -c --argjson pid "$pid" '
      .windows[] | select(.pid == $pid and .title == "Ardia Plasma Test") | {pid, window_id, session:"kwin-smoke"}')
    [[ -z "$target" ]] || break
    (( SECONDS < deadline )) || { echo "KDialog did not appear" >&2; exit 1; }
  done
  read_window before
  field=$(jq -er '.elements[] | select(.role == "text" and .label == "Test Field") | .element_token' before.json)
  ardia computer call type_text "$(jq -c --arg token "$field" '. + {element_token:$token, text:"Hello Plasma"}' <<< "$target")" | jq -e '.route == "accessibility"' >/dev/null
  read_window after
  jq -e '.elements[] | select(.role == "text" and .value == "Hello Plasma")' after.json >/dev/null
  button=$(jq -er '.elements[] | select(.role == "push button" and .label == "OK") | .element_token' after.json)
  ardia computer call click "$(jq -c --arg token "$button" '. + {element_token:$token}' <<< "$target")" | jq -e '.route == "accessibility"' >/dev/null
  wait "$pid"
  unset pid
  grep -Fxq 'Hello Plasma' response
done
ardia computer kwin-capture off
kill -0 "$kwin"
SESSION
chmod 700 session
env -i HOME="$work" USER="$(id -un)" PATH="$work/cli/current/bin:/usr/bin:/bin" LANG=C.UTF-8 \
  ARDIA_CLI_HOME="$work/cli" XDG_RUNTIME_DIR="$work/runtime" XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE \
  XDG_MENU_PREFIX=plasma- WAYLAND_DISPLAY=wayland-7 LIBGL_ALWAYS_SOFTWARE=1 timeout -k 5s 90s dbus-run-session -- "$work/session"
echo "PASS  KDE desktop route, KWin window capture, AT-SPI typing and click, KDialog result"
