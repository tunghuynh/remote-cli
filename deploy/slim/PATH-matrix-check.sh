#!/bin/sh
# Prints where gh, glab, wrangler and docker resolve. Run it INSIDE the container from each spawn path:
#   terminal PTY (RemoteCLI shell tab), Claude Bash tool (ask the agent to run it), a plugin process, an MCP stdio server.
# Expected for every path: /usr/local/shims/<cmd>. Anything else (for example ~/.npm-global/bin/<cmd>) means that
# spawn path puts another directory first: the real-binaries-absent rule is what protects, see docs/slim-container.md.
rc=0
echo "PATH=$PATH"
for c in gh glab wrangler docker; do
  p="$(command -v "$c" 2>/dev/null || true)"
  case "$p" in
    /usr/local/shims/"$c") echo "OK    $c -> $p" ;;
    "") echo "NONE  $c -> (not found)"; rc=1 ;;
    *) echo "WRONG $c -> $p"; rc=1 ;;
  esac
done
exit "$rc"
