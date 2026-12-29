#!/bin/sh
# Installs the Mergery CLI from the latest GitHub release.
#
#   curl -fsSL https://mergery.dev/install.sh | sh
#
# Settings (environment variables):
#   MERGERY_VERSION      a version such as 0.1.0 (default: the latest release)
#   MERGERY_INSTALL_DIR  where to put the binary (default: ~/.local/bin)
#
# Linux and macOS only. On Windows, download the .zip from
# https://mergery.dev/cli#downloads.
set -eu

repo="GeraniumLabs/git-for-agents"
dir="${MERGERY_INSTALL_DIR:-$HOME/.local/bin}"

say() { printf '%s\n' "$*" >&2; }
fail() { say "mergery install: $*"; exit 1; }

case "$(uname -s)" in
  Linux) os="unknown-linux-gnu" ;;
  Darwin) os="apple-darwin" ;;
  *) fail "unsupported system $(uname -s); see https://mergery.dev/cli#downloads" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch="x86_64" ;;
  arm64 | aarch64) arch="aarch64" ;;
  *) fail "unsupported machine $(uname -m); see https://mergery.dev/cli#install" ;;
esac
# A shell under Rosetta reports x86_64 on Apple Silicon: prefer the native build.
if [ "$os" = "apple-darwin" ] && [ "$arch" = "x86_64" ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
  arch="aarch64"
fi

target="$arch-$os"
file="mergery-$target.tar.gz"
if [ -n "${MERGERY_VERSION:-}" ]; then
  base="https://github.com/$repo/releases/download/cli-v${MERGERY_VERSION#v}"
else
  base="https://github.com/$repo/releases/latest/download"
fi

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  fail "needs curl or wget"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

say "Downloading $file"
fetch "$base/$file" "$tmp/$file" || fail "could not download $base/$file"
fetch "$base/$file.sha256" "$tmp/$file.sha256" || fail "could not download the checksum for $file"

want="$(cut -d' ' -f1 < "$tmp/$file.sha256")"
if command -v sha256sum >/dev/null 2>&1; then
  got="$(sha256sum "$tmp/$file" | cut -d' ' -f1)"
else
  got="$(shasum -a 256 "$tmp/$file" | cut -d' ' -f1)"
fi
[ "$want" = "$got" ] || fail "checksum mismatch for $file (expected $want, got $got)"

tar -xzf "$tmp/$file" -C "$tmp" mergery
mkdir -p "$dir"
mv "$tmp/mergery" "$dir/mergery"
chmod 755 "$dir/mergery"

say "Installed $("$dir/mergery" --version 2>/dev/null || echo mergery) to $dir/mergery"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) say "Add it to your PATH:  export PATH=\"$dir:\$PATH\"" ;;
esac
