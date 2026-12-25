#!/bin/sh
# Installs a digest-pinned rip4 release archive; needs only a POSIX shell and tar.
set -eu

if [ "$#" -ne 2 ]; then
  printf '%s\n' 'Usage: install.sh /path/to/rip4-...tar.gz EXPECTED_SHA256' >&2
  exit 2
fi
bundle=$1
expected=$2
archive=${bundle##*/}
name=${archive%.tar.gz}
case "$name" in
  rip4-*) ;;
  *) echo "Not a rip4 bundle" >&2; exit 2 ;;
esac
case "$name" in
  *[!a-zA-Z0-9.-]*) echo "Invalid bundle name" >&2; exit 2 ;;
esac
case "$expected" in
  *[!a-f0-9]*|'') echo "Invalid expected SHA-256" >&2; exit 2 ;;
esac
[ "${#expected}" -eq 64 ] && [ "$archive" = "$name.tar.gz" ] || exit 2
case "$(uname -s):$(uname -m)" in
  Darwin:arm64) target=darwin-arm64 ;;
  Darwin:x86_64) target=darwin-x64 ;;
  Linux:aarch64) target=linux-arm64-glibc ;;
  Linux:x86_64) target=linux-x64-glibc ;;
  *) echo "Unsupported machine" >&2; exit 2 ;;
esac
case "$name" in
  *-"$target") ;;
  *) echo "Expected a $target bundle" >&2; exit 2 ;;
esac
if [ "$(uname -s)" = Linux ] && ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
  echo "This package requires glibc; native musl is not supported." >&2
  exit 2
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum < "$bundle")
else
  actual=$(shasum -a 256 < "$bundle")
fi
[ "${actual%% *}" = "$expected" ] || { echo "Checksum mismatch; nothing installed." >&2; exit 1; }

prefix=${RIP4_INSTALL_PREFIX:-"$HOME/.local"}
case "$prefix" in /*) ;; *) echo "Install prefix must be absolute" >&2; exit 2 ;; esac
libexec=$prefix/lib/rip4
bin=$prefix/bin
mkdir -p "$libexec" "$bin"
scratch=$(mktemp -d "$libexec/.stage.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
# Extract only known file names, from the digest-verified build.
case "$target" in
  darwin-*) shim=libp4x.dylib ;;
  *) shim=libp4x.so ;;
esac
tar -xf "$bundle" -C "$scratch" "$name/rip4" "$name/$shim" "$name/ffi-rs.node" "$name/LICENSE" "$name/THIRD_PARTY_NOTICES.md" "$name/manifest.json"
[ -f "$scratch/$name/rip4" ] && [ ! -L "$scratch/$name/rip4" ]
[ -f "$scratch/$name/$shim" ] && [ ! -L "$scratch/$name/$shim" ]
[ -f "$scratch/$name/ffi-rs.node" ] && [ ! -L "$scratch/$name/ffi-rs.node" ]
chmod 755 "$scratch/$name/rip4"
"$scratch/$name/rip4" host --probe >/dev/null
if [ -e "$bin/rip4" ] || [ -L "$bin/rip4" ]; then
  [ -L "$bin/rip4" ] || { echo "Will not overwrite $bin/rip4" >&2; exit 1; }
  case "$(readlink "$bin/rip4")" in
    "$libexec"/rip4-*/rip4) ;;
    *) echo "Will not overwrite unrelated link $bin/rip4" >&2; exit 1 ;;
  esac
fi
[ ! -e "$libexec/$name" ] && [ ! -L "$libexec/$name" ] || { echo "$name already installed" >&2; exit 1; }
mv "$scratch/$name" "$libexec/$name"
ln -sfn "$libexec/$name/rip4" "$bin/rip4"
printf 'Installed rip4 at %s\n' "$bin/rip4"
