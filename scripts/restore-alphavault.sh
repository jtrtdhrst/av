#!/usr/bin/env bash
# Exact release-managed file restoration from an independently verified backup pair.
# Runtime data, user uploads, logs, secrets not managed by the release, and vendor
# dependencies are never pruned. This script runs on the LH host via SSH stdin.
set -euo pipefail
umask 077

[ "$#" -eq 4 ] || { echo "Expected backup directory, public path, app path and backup ID" >&2; exit 2; }
BACKUP_DIR="$1"
DEPLOY_PATH="$2"
APP_PATH="$3"
BACKUP_ID="$4"
[[ "$BACKUP_ID" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || { echo "Invalid backup ID" >&2; exit 2; }
[ "$APP_PATH" = "$DEPLOY_PATH/.app" ] || { echo "Invalid AlphaVault app path" >&2; exit 2; }
[ "${DEPLOY_PATH##*/}" = "alphavault.pl" ] || { echo "Invalid AlphaVault public path" >&2; exit 2; }

PUBLIC_ARCHIVE="$BACKUP_DIR/$BACKUP_ID-public.tar.gz"
APP_ARCHIVE="$BACKUP_DIR/$BACKUP_ID-app.tar.gz"
[ -s "$PUBLIC_ARCHIVE" ] && [ -s "$APP_ARCHIVE" ] || { echo "Missing exact backup pair" >&2; exit 2; }

RESTORE_STAGE="$(mktemp -d "$BACKUP_DIR/.restore-$BACKUP_ID.XXXXXXXX")"
trap 'rm -rf -- "$RESTORE_STAGE"' EXIT
mkdir -p "$RESTORE_STAGE/public" "$RESTORE_STAGE/app"
tar -xzf "$PUBLIC_ARCHIVE" -C "$RESTORE_STAGE/public"
tar -xzf "$APP_ARCHIVE" -C "$RESTORE_STAGE/app"

BACKED_PUBLIC="$RESTORE_STAGE/public/${DEPLOY_PATH##*/}"
BACKED_APP="$RESTORE_STAGE/app/${APP_PATH##*/}"
[ -d "$BACKED_PUBLIC" ] && [ -d "$BACKED_APP" ] || { echo "Backup structure mismatch" >&2; exit 2; }
for dir in app bin cron db config; do
  [ -d "$BACKED_APP/$dir" ] || { echo "Backup lacks release-managed directory $dir" >&2; exit 2; }
done
[ -f "$BACKED_APP/config.json" ] && [ -f "$BACKED_APP/.htaccess" ] || {
  echo "Backup lacks protected app configuration" >&2; exit 2;
}

# The same exclusions apply to normal deploy rsync. User-owned runtime data
# must outlive a rollback; newly introduced release files must not.
rsync -a --delete --checksum \
  --exclude='/.well-known/' --exclude='/.app/' \
  --exclude='/uploads/' --exclude='/tmp/' --exclude='/app-path.php' \
  "$BACKED_PUBLIC/" "$DEPLOY_PATH/"

for dir in app bin cron db config; do
  mkdir -p "$APP_PATH/$dir"
  if [ "$dir" = "config" ]; then
    rsync -a --delete --checksum --exclude='/discord_event_rules.json' "$BACKED_APP/$dir/" "$APP_PATH/$dir/"
  else
    rsync -a --delete --checksum "$BACKED_APP/$dir/" "$APP_PATH/$dir/"
  fi
done

# These two files are controlled by the app release, not user content.
cp -p "$BACKED_APP/.htaccess" "$APP_PATH/.htaccess"
cp -p "$BACKED_APP/config.json" "$APP_PATH/config.json"
chmod 600 "$APP_PATH/config.json"
echo "Restored exact release-managed tree from backup pair $BACKUP_ID"
