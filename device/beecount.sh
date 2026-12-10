#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export PATH=/data/data/com.termux/files/usr/bin:/system/bin
root="$HOME/android-services"
data="${1:-$root/data/beecount}"
port="${2:-8869}"

exec proot-distro login --isolated --bind "$data:/data" --work-dir /app \
    --env APP_ENV=production --env APP_VERSION=1.11.0 \
    --env DATA_DIR=/data --env DATABASE_URL=sqlite:////data/beecount.db \
    --env ATTACHMENT_STORAGE_DIR=/data/attachments --env BACKUP_STORAGE_DIR=/data/backups \
    --env BACKUP_STAGING_DIR=/data/backup-staging --env RESTORE_DIR=/data/restore \
    --env RCLONE_CONFIG_PATH=/data/rclone.conf --env RAG_INDEX_CACHE_DIR=/data/rag-index \
    --env RAG_INDEX_REFRESH_INTERVAL_SECONDS=0 --env WEB_STATIC_DIR=/app/static \
    --env ALLOW_APP_RW_SCOPES=true --env REGISTRATION_ENABLED=false \
    --env TZ=Asia/Shanghai --env SCHEDULER_TIMEZONE=Asia/Shanghai \
    beecount-1.11.0 -- /bin/sh -ec '
        set -a
        . /data/instance.env
        set +a
        alembic upgrade head
        exec uvicorn server:app --host 127.0.0.1 --port "$1"
    ' beecount "$port"
