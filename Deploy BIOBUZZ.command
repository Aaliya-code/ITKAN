#!/bin/bash
set -e
cd "$(dirname "$0")"

clear
echo "╔══════════════════════════════════════════╗"
echo "║    BIOBUZZ 2026 — Deploy to GitHub Pages ║"
echo "╚══════════════════════════════════════════╝"
echo ""

# Published files only — nothing else from this folder ever goes out.
PUBLISHED_FILES=(biobuzz.html biobuzz-manifest.json biobuzz-sw.js Velocity.png Delta.png icon-192.png icon-512.png apple-touch-icon.png vendor)
LIVE_URL="https://aaliya-code.github.io/ITKAN/biobuzz.html"

BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
if [ "$BRANCH" != "main" ]; then
  echo "⚠  Not on main (currently on '${BRANCH:-detached HEAD}')."
  echo "   Switch to main before deploying — refusing to run."
  echo ""
  read -p "Press Enter to close..."
  exit 1
fi

DIRTY=$(git status --porcelain -- "${PUBLISHED_FILES[@]}")
if [ -n "$DIRTY" ]; then
  echo "⚠  main has uncommitted changes to a published file — refusing to run:"
  echo ""
  echo "$DIRTY" | sed 's/^/     /'
  echo ""
  echo "   Commit (or discard) those changes first, then run this again."
  echo ""
  read -p "Press Enter to close..."
  exit 1
fi

MAIN_SHA=$(git rev-parse --short HEAD)
echo "✓ On main, published files are clean (commit $MAIN_SHA)."
echo ""

WORKDIR=$(mktemp -d)
cleanup() { git worktree remove "$WORKDIR" --force >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "Checking out gh-pages..."
if ! git worktree add "$WORKDIR" gh-pages >/dev/null 2>&1; then
  echo "⚠  Could not check out the gh-pages branch/worktree. Is it fetched locally?"
  echo "   Try: git fetch origin gh-pages:gh-pages"
  echo ""
  read -p "Press Enter to close..."
  exit 1
fi

# Did the live app's own code actually change this deploy, and if so, did
# the service worker's cache name change along with it? If not, devices
# that already installed the old service worker won't see the update.
OLD_SW_CACHE=""
if [ -f "$WORKDIR/biobuzz-sw.js" ]; then
  OLD_SW_CACHE=$(grep -o "CACHE = '[^']*'" "$WORKDIR/biobuzz-sw.js" | head -1)
fi
NEW_SW_CACHE=$(grep -o "CACHE = '[^']*'" biobuzz-sw.js | head -1)
HTML_CHANGED="no"
if [ ! -f "$WORKDIR/biobuzz.html" ] || ! diff -q biobuzz.html "$WORKDIR/biobuzz.html" >/dev/null 2>&1; then
  HTML_CHANGED="yes"
fi

echo "Copying published files..."
for f in "${PUBLISHED_FILES[@]}"; do
  if [ -d "$f" ]; then
    rm -rf "${WORKDIR:?}/$f"
    mkdir -p "$WORKDIR/$f"
    cp -R "$f/." "$WORKDIR/$f/"
  else
    cp "$f" "$WORKDIR/$f"
  fi
done

cd "$WORKDIR"
git add "${PUBLISHED_FILES[@]}"

if git diff --cached --quiet; then
  echo ""
  echo "Nothing changed — gh-pages already matches main's published files."
  echo ""
  echo "Live: $LIVE_URL"
  read -p "Press Enter to close..."
  exit 0
fi

git commit -m "Deploy: sync published files from main ($MAIN_SHA)" >/dev/null
echo "Pushing..."
git push origin gh-pages

echo ""
echo "✅ Deployed."
echo ""
echo "Live: $LIVE_URL"
echo ""
if [ "$HTML_CHANGED" = "yes" ] && [ "$OLD_SW_CACHE" = "$NEW_SW_CACHE" ]; then
  echo "⚠  biobuzz.html changed but biobuzz-sw.js's CACHE version did NOT."
  echo "   Devices with the old service worker already installed may keep"
  echo "   serving stale cached files. Bump CACHE in biobuzz-sw.js, commit,"
  echo "   and run this again."
else
  echo "Reminder: whenever the app changes, bump CACHE in biobuzz-sw.js"
  echo "before deploying, so devices with it already installed pick up the"
  echo "update instead of serving stale cached files."
fi
echo ""
read -p "Press Enter to close..."
