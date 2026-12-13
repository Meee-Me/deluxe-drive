#!/bin/sh
# Copies Deluxe Main's server code into this Worker, which keeps Deluxe Main's
# data (accounts, sign-ins, every website's saved data) at /main/api. Deluxe
# Main's pages are on Vercel. Deluxe-Main is the source; run this after
# changing it:   sh tools/sync-main.sh ../Deluxe-Main
set -e
SRC="${1:-../Deluxe-Main}"
here="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$here/worker/main"
# Not core.js: this repo's worker/main/core.js is its own (it takes options.repo, so Main can run on Blob).
# Deluxe-Main's worker/core.js is the old SQL-only copy and breaks every request here.
cp "$SRC/worker/apps.js" "$here/worker/main/"
echo "Copied Deluxe Main's app list from $SRC (core.js is kept as it is)"
