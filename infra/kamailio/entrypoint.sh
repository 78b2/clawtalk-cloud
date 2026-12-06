#!/bin/sh
# AZID TALK Kamailio entrypoint (spec 20 §4, §16.10).
# Secrets reach kamailio.cfg only through env (#!defenvs), never argv (L4).
# Extra args (the dev-only define from compose.dev.yaml `command:`) are passed through unchanged.
set -eu
exec kamailio -DD -E -f /etc/kamailio/kamailio.cfg "$@"
