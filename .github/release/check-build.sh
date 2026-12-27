#!/usr/bin/env bash
# Usage: .github/release/check-build.sh <out dir> <version>
#   Checks what plugins/cli/build.sh <out dir> left for this host's platform: the ardia command says <version>, the
#   addon and esbuild are there, no Python, plugin.json carries <version>, every .sha256 matches and the plugin tarball
#   lists cleanly with no symbolic or hard links. Appends a size line to $GITHUB_STEP_SUMMARY when it is set.
set -euo pipefail

case "${1:-}" in ''|-h|--help) sed -n '2,5s/^# \{0,1\}//p' "$0"; exit 0 ;; esac
out=$(cd "$1" && pwd)
version=$2
suffix=
case $(uname -s)-$(uname -m) in
  Darwin-arm64) platform=macos-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  MINGW*-*|MSYS*-*)
    suffix=.exe
    case ${PROCESSOR_ARCHITEW6432:-${PROCESSOR_ARCHITECTURE:-}} in
      ARM64) platform=windows-arm64 ;;
      *) platform=windows-x64 ;;
    esac ;;
  *) echo "Unsupported host: $(uname -s) $(uname -m)" >&2; exit 64 ;;
esac

test "$("$out/cli/bin/ardia$suffix" --version)" = "ardia $version"
if [ -z "$suffix" ]; then
  test -f "$out/cli/bin/ardia-libc.so"
else
  grep -Fq '"path": "bin/ardia.exe"' "$out/cli/plugin.json"
  smoke=$(mktemp -d "$out/.cli-smoke.XXXXXX")
  trap 'rm -rf "$smoke"' EXIT
  ARDIA_DATA_DIR="$smoke" ARDIA_CLI_HOME="$smoke/cli-home" ARDIA_TELEMETRY=off "$out/cli/bin/ardia.exe" computer refresh
  result=$(ARDIA_DATA_DIR="$smoke" ARDIA_CLI_HOME="$smoke/cli-home" ARDIA_TELEMETRY=off "$out/cli/bin/ardia.exe" browse \
    --ws ws://127.0.0.1:1/devtools/browser/unused --session release-smoke script -e 'return 1 + 1')
  grep -Fxq '2' <<<"$result"
  ARDIA_DATA_DIR="$smoke" ARDIA_CLI_HOME="$smoke/cli-home" ARDIA_TELEMETRY=off "$out/cli/bin/ardia.exe" browse \
    --ws ws://127.0.0.1:1/devtools/browser/unused --session release-smoke close
  for _ in 1 2 3 4 5; do
    if ! compgen -G "$smoke/Browse/*.json" >/dev/null; then break; fi
    sleep 1
  done
  leftover=$(compgen -G "$smoke/Browse/*.json" || true)
  if [ -n "$leftover" ]; then
    echo "::error::release smoke check left files behind:" >&2
    printf '%s\n' "$leftover" >&2
    exit 1
  fi
fi
test "$("$out/cli/libexec/esbuild$suffix" --version)" = 0.28.2
test ! -e "$out/cli/python"
grep -q "\"version\": \"$version\"" "$out/cli/plugin.json"
(cd "$out" && { command -v sha256sum >/dev/null && sha256sum -c ./*.sha256 || shasum -a 256 -c ./*.sha256; })
packed="$out/cli-plugin-$version-$platform.tar.gz"
listing=$(tar -tvzf "$packed")
links=$(grep -c '^[lh]' <<<"$listing" || true)
[ "$links" = 0 ] || { echo "::error::the plugin folder has $links links: Ardia refuses them"; exit 1; }
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "- $platform: $(du -sh "$out/cli" | cut -f1) folder, bin/ardia $(wc -c < "$out/cli/bin/ardia$suffix") bytes, plugin tarball $(wc -c < "$packed") bytes" >> "$GITHUB_STEP_SUMMARY"
fi
