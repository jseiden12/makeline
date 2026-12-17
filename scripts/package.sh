#!/usr/bin/env bash
# Build dist/makeline-<version>.zip for the Chrome Web Store or for sharing.
# The version comes from manifest.json. Run from anywhere.
set -euo pipefail

cd "$(dirname "$0")/.."

version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' manifest.json | head -n 1)"
if [ -z "$version" ]; then
  echo "Could not read \"version\" from manifest.json" >&2
  exit 1
fi

for f in manifest.json src popup icons; do
  [ -e "$f" ] || { echo "Missing $f" >&2; exit 1; }
done

mkdir -p dist
out="dist/makeline-$version.zip"
rm -f "$out"
if command -v zip >/dev/null 2>&1; then
  zip -r -X -q "$out" manifest.json src popup icons -x '*.DS_Store'
else
  # No zip binary: use Python's zipfile instead.
  python3 - "$out" <<'PY'
import os, sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.write("manifest.json")
    for top in ("src", "popup", "icons"):
        for root, dirs, files in os.walk(top):
            dirs.sort()
            for name in sorted(files):
                if name != ".DS_Store":
                    z.write(os.path.join(root, name))
PY
fi
echo "Wrote $out"
