#!/usr/bin/env bash
# Uninstall wrapper for Kraal's agent telemetry statusLine hook.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "$here/install.sh" --uninstall "$@"
