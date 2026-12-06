#!/bin/sh
# Fail closed: FreeSWITCH must never start with an empty ESL password, because
# mod_event_socket would then fall back to an empty or vendor-default password.
# The value itself is read by vars.xml via `env-set` (no config rendering needed),
# and freeswitch.xml clears the global var again at the end of pre-processing (spec 20 D11).
set -eu

if [ -z "${FS_ESL_PASSWORD:-}" ]; then
  echo "docker-entrypoint: FS_ESL_PASSWORD is required" >&2
  exit 64
fi
if [ "${#FS_ESL_PASSWORD}" -lt 16 ]; then
  echo "docker-entrypoint: FS_ESL_PASSWORD must be at least 16 characters" >&2
  exit 64
fi

umask 077

# D11: fs_cli reads $HOME/.fs_cli_conf, so `fs_cli -x status` (healthcheck) needs no -p in argv.
# HOME is /var/lib/freeswitch for uid 499 (docker exec sets it from /etc/passwd).
FS_CLI_CONF="${HOME:-/var/lib/freeswitch}/.fs_cli_conf"
rm -f "$FS_CLI_CONF"
printf '[default]\nhost => 127.0.0.1\nport => 8021\npassword => %s\n' "$FS_ESL_PASSWORD" > "$FS_CLI_CONF"
chmod 0600 "$FS_CLI_CONF"

# D11: FreeSWITCH writes the pre-processed config (freeswitch.xml.fsxml, which holds the expanded
# ESL password) into its log dir. Point the log dir at a directory on the /dev/shm tmpfs, so it never
# reaches disk. Every file FS creates there is 0600 (umask 077 above), so only uid 499 can read it.
# The dir itself is 0755, not 0700: with cap_drop ALL even `docker exec -u 0` has no
# CAP_DAC_READ_SEARCH, and audits (find as root) must still be able to see the file exists.
# mod_logfile keeps writing to /var/log/freeswitch (absolute path in logfile.conf.xml).
FS_RUNTIME_DIR=/dev/shm/azid-fs
mkdir -p "$FS_RUNTIME_DIR"
chmod 0755 "$FS_RUNTIME_DIR"
rm -f "$FS_RUNTIME_DIR/freeswitch.xml.fsxml"
# Remove any copy left on disk by an older image or config.
rm -f /var/log/freeswitch/freeswitch.xml.fsxml

# Disable external trunk registration cleanly when the Telnyx trunk is not configured (e.g. CI/smoke).
if [ -z "${TELNYX_SIP_HOST:-}" ] || [ -z "${TELNYX_SIP_USERNAME:-}" ]; then
  export TELNYX_SIP_HOST="unconfigured.invalid"
  export TELNYX_SIP_USERNAME="unconfigured"
  
fi

# Telnyx registration verifies the carrier TLS certificate (tls-verify-policy=out). FreeSWITCH finds its CA roots
# in certs_dir as cafile.pem; without it the REGISTER never leaves the box and the gateway stays down.
if [ -r /etc/ssl/certs/ca-certificates.crt ]; then
  cp /etc/ssl/certs/ca-certificates.crt /var/lib/freeswitch/certs/cafile.pem && chmod 0644 /var/lib/freeswitch/certs/cafile.pem
fi

if [ "${1:-}" = "freeswitch" ]; then
  shift
  # stdbuf: line-buffer the console logger so `docker compose logs freeswitch` shows lines
  # (e.g. AZID_STATS) as they are logged instead of in 4 KiB blocks.
  # FS requires -conf, -log and -db together; -conf and -db are the image defaults.
  exec stdbuf -oL -eL freeswitch -conf /etc/freeswitch -log "$FS_RUNTIME_DIR" -db /var/lib/freeswitch/db "$@"
fi

exec "$@"
