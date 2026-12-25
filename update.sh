#!/usr/bin/env bash
# Updates this folder from the newest kunai*.zip in the folder that holds it (~/code/kunai.zip for ~/code/kunai).
#   ./update.sh            the zip with the highest version
#   ./update.sh file.zip   that zip
#   --force                also with uncommitted changes, or to go back to an older version
# It never touches .git, node_modules or files that git does not track.
set -euo pipefail

REMOTE="https://github.com/rbc33/kunai.git"

fail() { echo "✖ $*" >&2; exit 1; }
version_in() { sed -n 's/^ *"version": *"\([0-9.]*\)".*/\1/p' | head -1; }
# True if version $1 is lower than $2.
lower() { awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 < y[i] + 0); exit 1 }'; }

# In a function: bash has read all of it before the script replaces itself.
main() {
  local here zip="" version="" force="" candidate found current tmp name
  here="$(cd "$(dirname "$0")" && pwd)"
  for name in "$@"; do
    case "$name" in
      --force) force=1 ;;
      *) [ -f "$name" ] || fail "There is no file $name"; zip="$(cd "$(dirname "$name")" && pwd)/$(basename "$name")" ;;
    esac
  done
  cd "$here"

  if [ -n "$zip" ]; then
    version="$(unzip -p "$zip" kunai/package.json 2>/dev/null | version_in || true)"
  else
    for candidate in "$here"/../kunai*.zip; do
      [ -f "$candidate" ] || continue
      found="$(unzip -p "$candidate" kunai/package.json 2>/dev/null | version_in || true)"
      [ -n "$found" ] || continue
      if [ -z "$zip" ] || lower "$version" "$found" || { [ "$version" = "$found" ] && [ "$candidate" -nt "$zip" ]; }; then
        zip="$candidate"
        version="$found"
      fi
    done
    [ -n "$zip" ] || fail "There is no kunai*.zip in $(cd .. && pwd)"
  fi
  [ -n "$version" ] || fail "$zip is not a Kunai zip"

  current="$(version_in < package.json)"
  echo "→ $(basename "$zip"): $version (this folder: $current)"
  if [ -z "$force" ]; then
    if lower "$version" "$current"; then fail "The zip is older than this folder. Download the new one, or use --force."; fi
    if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
      git status --short --untracked-files=no
      fail "There are uncommitted changes. Commit them first, or use --force to replace them."
    fi
  fi

  tmp="$(mktemp -d)"
  trap "rm -rf '$tmp'" EXIT
  unzip -q "$zip" 'kunai/*' -d "$tmp"
  rm -rf "$tmp/kunai/.git" "$tmp/kunai/node_modules"
  # Files that the new version no longer has.
  git ls-files -z | while IFS= read -r -d '' name; do
    if [ ! -e "$tmp/kunai/$name" ]; then rm -f "$name"; fi
  done
  cp -R "$tmp/kunai/." "$here/"
  chmod +x update.sh

  if ! git remote get-url origin >/dev/null 2>&1; then
    git remote add origin "$REMOTE"
    echo "→ Added the missing remote: $REMOTE"
  fi

  if [ -z "$(git status --porcelain)" ]; then
    echo "✔ Already up to date: $version"
  else
    git status --short
    echo "✔ Updated to $version"
  fi
}

main "$@"
exit
