#!/bin/sh
# Downloads the pinned official p4 and p4d for this Linux architecture into $1 and
# checks each against its SHA-256 in toolchain.json. Changed vendor content fails
# the image build, as it fails `vp run lab:fetch`.
set -eu
out=${1:?usage: fetch-p4.sh OUTPUT_DIR [toolchain.json]}
manifest=${2:-toolchain.json}
case "$(uname -m)" in
  x86_64 | amd64) key=linux-x64 ;;
  aarch64 | arm64) key=linux-arm64 ;;
  *) echo "no pinned Perforce toolchain for $(uname -m)" >&2; exit 1 ;;
esac
base=$(jq -er --arg k "$key" '.platforms[$k].vendorBase' "$manifest")
mkdir -p "$out"
for name in p4 p4d; do
  path=$(jq -er --arg k "$key" --arg n "$name" '.platforms[$k].artifacts[$n].path' "$manifest")
  sha=$(jq -er --arg k "$key" --arg n "$name" '.platforms[$k].artifacts[$n].sha256' "$manifest")
  curl -fsSL --retry 4 --retry-delay 5 -o "$out/$path.part" "$base$path"
  echo "$sha  $out/$path.part" | sha256sum -c -
  mv "$out/$path.part" "$out/$path"
  chmod 0755 "$out/$path"
done
echo "pinned $(jq -r '.release + "/" + .build' "$manifest") $key tools in $out"
