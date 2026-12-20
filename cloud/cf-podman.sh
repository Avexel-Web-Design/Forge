#!/usr/bin/env bash
# cf's Vite plugin sends a Dockerfile on stdin. Podman needs a regular file
# when the parent process connects stdin through a Node socket.
set -euo pipefail
toolsdir=$(mktemp -d)
trap 'rm -f "$toolsdir/docker" "$toolsdir/Dockerfile"; rmdir "$toolsdir"' EXIT
cat > "$toolsdir/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
args=()
for arg in "$@"; do
  if [[ "$1" == build && "$arg" == - ]]; then
    cat > "$(dirname "$0")/Dockerfile"
    arg="$(dirname "$0")/Dockerfile"
  fi
  # Podman does not emit Docker BuildKit provenance by default.
  if [[ "$arg" != --provenance=false ]]; then args+=("$arg"); fi
done
# cf looks up the registry digest after pushing. Podman keeps the original
# uncompressed manifest as well. Refresh the tag from the registry first.
if [[ "$1" == push ]]; then
  podman "${args[@]}"
  for arg in "$@"; do
    if [[ "$arg" == registry.cloudflare.com/* ]]; then podman pull --quiet "$arg" >/dev/null; fi
  done
  exit 0
fi
if [[ "$*" == *inspect* && "$*" == *RepoDigests* ]]; then
  for arg in "$@"; do
    if [[ "$arg" == registry.cloudflare.com/*:* ]]; then
      digest=$(podman image inspect "$arg" --format '{{.Digest}}')
      printf '["%s@%s"]\n' "${arg%:*}" "$digest"
      exit 0
    fi
  done
fi
exec podman "${args[@]}"
SH
chmod +x "$toolsdir/docker"
PATH="$toolsdir:$PATH" cf "$@"
