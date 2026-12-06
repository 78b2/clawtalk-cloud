#!/bin/sh
# AZID TALK Redis entrypoint (spec 20 D8, spec 21 D3). Builds the ACL file from env on tmpfs, as #sha256 hashes
# only, then drops cleartext passwords from the environment before exec'ing redis-server (L4: nothing in argv).
#   default  = Kamailio's read-only revocation user (ndb_redis can only send `AUTH <pw>`).
#   azid_api = the API user.
set -eu

: "${REDIS_API_PASSWORD:?REDIS_API_PASSWORD is required}"
: "${REDIS_KAMAILIO_PASSWORD:?REDIS_KAMAILIO_PASSWORD is required}"

umask 077
kam_hash=$(printf '%s' "$REDIS_KAMAILIO_PASSWORD" | sha256sum | cut -d' ' -f1)
api_hash=$(printf '%s' "$REDIS_API_PASSWORD" | sha256sum | cut -d' ' -f1)

cat > /run/azid/users.acl <<EOF
user default on #${kam_hash} resetkeys ~revoked:* resetchannels -@all +get +ping
user azid_api on #${api_hash} ~* &* +@all -@dangerous
EOF

unset REDIS_API_PASSWORD REDIS_KAMAILIO_PASSWORD kam_hash api_hash

exec redis-server --aclfile /run/azid/users.acl --appendonly yes
