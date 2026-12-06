#!/bin/sh
# AZID TALK - coturn entrypoint (spec 20 D9, closes L4 for coturn).
# Renders the static conf plus `static-auth-secret=` into a 0600 file on the /run/azid tmpfs,
# drops the secret from the environment, then execs turnserver. The secret never appears in argv.
set -eu

: "${TURN_AUTH_SECRET:?TURN_AUTH_SECRET is required}"
REALM="${TURN_REALM:-azidtalk.local}"
CONF=/run/azid/turnserver.conf

umask 077
{
  cat /etc/coturn/turnserver.conf
  printf '\nstatic-auth-secret=%s\n' "$TURN_AUTH_SECRET"
} > "$CONF"
chmod 600 "$CONF"

unset TURN_AUTH_SECRET

exec turnserver -c "$CONF" --log-file=stdout --realm="$REALM" "$@"
