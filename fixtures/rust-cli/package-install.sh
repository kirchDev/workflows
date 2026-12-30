#!/bin/sh
# Smoke fixture. The test job injects its disposable public key and local base.
set -eu
key='fixture'
base=https://example.invalid/releases/download
dir=$HOME/.local/bin
version=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) dir=$2; shift ;;
    --dir=*) dir=${1#*=} ;;
    --version) version=$2; shift ;;
    --version=*) version=${1#*=} ;;
    *) exit 1 ;;
  esac
  shift
done
[ "${version#v}" = 1.2.3 ]
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target=x86_64-unknown-linux-musl ;;
  Linux:aarch64) target=aarch64-unknown-linux-musl ;;
  Darwin:x86_64) target=x86_64-apple-darwin ;;
  Darwin:arm64) target=aarch64-apple-darwin ;;
  *) exit 1 ;;
esac
asset=probe-$target.tar.gz
mkdir -p "$dir"
work=$(mktemp -d "$dir/.probe.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
(
  cd "$work"
  for file in SHA256SUMS "$asset"; do
    for part in "$file" "$file.sig"; do
      curl -q --globoff --proto '=https' --proto-redir '=https' --max-time 30 -fsSL "$base/v1.2.3/$part" -o "$part"
    done
    hash=$(shasum -a 256 < "$file")
    comment=$(minisign -V -Q -P "$key" -m "$file" -x "$file.sig")
    [ "$comment" = "probe tag=v1.2.3 file=$file sha256=${hash%% *}" ]
  done
  [ "$(awk -v file="$asset" '$2 == file { print $1 }' SHA256SUMS)" = "${hash%% *}" ]
  [ "$(tar -tzf "$asset")" = probe ]
  tar -xOzf "$asset" probe > probe
  chmod 755 probe
  [ "$(./probe --version)" = "probe 1.2.3" ]
)
mv "$work/probe" "$dir/probe"
