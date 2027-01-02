#!/bin/bash
# Live only. The old byle-production project has a different PostgreSQL volume.
set -euo pipefail
umask 077
dir=/root/backups/byle-live
key=/root/.byle-live-backup.key
container=byle-live-postgres-1
test -s "$key"
test "$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$container")" = byle-live
install -d -m 700 "$dir" "$dir/gnupg"
exec 9>"$dir/backup.lock"
flock -n 9

archive="$dir/byle-live-$(date -u +%Y%m%dT%H%M%SZ).dump.gpg"
tmp=$(mktemp "$dir/.incomplete.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
gpg_args=(--no-options --homedir "$dir/gnupg" --batch --pinentry-mode loopback --no-symkey-cache --passphrase-file "$key")
docker exec "$container" pg_dump -U byle -d byle -Fc |
  gpg "${gpg_args[@]}" --symmetric --cipher-algo AES256 --output - > "$tmp"
# Verify the complete stream before publishing the archive or pruning older live copies.
gpg "${gpg_args[@]}" --quiet --decrypt "$tmp" |
  docker exec -i "$container" pg_restore --file=/dev/null
mv "$tmp" "$archive"
find "$dir" -maxdepth 1 -type f -name 'byle-live-????????T??????Z.dump.gpg' -mtime +14 -delete
echo "$(date -u +%FT%TZ) verified $archive"
