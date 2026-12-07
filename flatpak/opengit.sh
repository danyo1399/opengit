#!/bin/sh
set -eu

# Ensure the built-in terminal gets a shell that exists inside the Flatpak sandbox.
if [ -z "${SHELL:-}" ] || [ ! -x "${SHELL:-}" ]; then
  export SHELL=/bin/bash
fi

export TMPDIR="${XDG_RUNTIME_DIR:-/tmp}/app/${FLATPAK_ID:-ai.opengit.desktop}"
mkdir -p "$TMPDIR"

unset ELECTRON_RUN_AS_NODE

exec zypak-wrapper /app/lib/opengit/opengit --ozone-platform-hint=auto "$@"
