# BeeCount Cloud on Termux

BeeCount Cloud 1.11.0 runs in PRoot-Distro 5.11.0 on the Android server. Cloud 1.11.0 requires App 4.0.0 or later for sync. The installed Android App is 4.1.1.

The official image is `sunxiao0721/beecount-cloud:1.11.0`. The ARM64 manifest is `sha256:e37aa179f3ece04f6740d90ab183a7f20d9925c09817cae5b873a543183b1f50`. The multi-platform index is `sha256:c55ec26aa27a47e93bcc03f78372e06d5305d8e9528cee287d2a402bd918fe5f`.

```bash
proot-distro install --override-alias beecount-1.11.0 \
  sunxiao0721/beecount-cloud@sha256:e37aa179f3ece04f6740d90ab183a7f20d9925c09817cae5b873a543183b1f50
```

The image includes the Python environment and prebuilt Web frontend. The `android-beecount` runit service applies the bundled schema migrations and binds Uvicorn to Android loopback `127.0.0.1:8869`. Termux Boot invokes the existing AndroidServices startup script. The runner mounts `~/android-services/data/beecount` at `/data`. The SQLite database, attachments and private `instance.env` with the JWT signing key live there. For an empty database, supply the initial administrator login through the bootstrap environment variables and remove those variables after the first successful startup.

## Access

On the management computer, the private LAN relay serves `http://127.0.0.1:18869` through the existing authenticated Termux SSH connection. From the repository root, start it with `python .local/beecount-migration/lan-proxy.py` if it is stopped. It uses Paramiko from `.local/webrtc-python/` and the current management SSH key and known hosts. The migrated ledger login is in `.local/beecount-migration/ledger-login.json`.

Set `sshTunnels.beecountUser` in `.local/deployment.json` to the dedicated Ubuntu account. Run `python scripts/render_tunnel_sshd.py` to generate the private SSH fragment from [the BeeCount template](deploy/beecount-sshd.conf.template). Install it in `/etc/ssh/sshd_config.d/`, validate with `sudo sshd -t`, and reload SSH. The Android runner reads the same username from the deployed configuration. Its dedicated Android key and pinned Ubuntu host key are in `~/android-services/data/beecount-tunnel`. The Android runit service forwards Ubuntu loopback `127.0.0.1:18869` to BeeCount. Check the upstream on Ubuntu with `curl -fsS http://127.0.0.1:18869/healthz`.

When the chosen DNS name points to the VPS, append a separate site block based on [Caddyfile.beecount.template](deploy/Caddyfile.beecount.template). Validate it with `sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` and reload Caddy. Caddy forwards WebSocket upgrades through `reverse_proxy`. Verify HTTPS and WebSocket connectivity using the new hostname. Configure that same HTTPS origin in the App under 我的 → 云服务 → 云端协同 → BeeCount Cloud. Check App-local ledgers before confirming the service switch because first sync can upload local ledgers.

## Migration

Run `python scripts/manage.py backup --transport ssh` and `python scripts/backup_check.py`. Use `data/bookkeeping` from the verified extraction as `--source`. Keep credentials, journals and reports in `.local/beecount-migration/`.

```powershell
python -X utf8 scripts/migrate_beecount.py --source <extracted-data/bookkeeping> --credentials .local/beecount-migration/ledger-login.json --output .local/beecount-migration/full --ledger ezbookkeeping-history --name 历史账本
```

Use `--sample` with a separate user and ledger. The migration uses the Cloud write, attachment and sync APIs. Stable source IDs determine each batch. `journal.json` tracks the committed destination IDs. The same snapshot can be replayed with that journal. For a new snapshot, compare source IDs, amounts, metadata, balances, tags and attachment hashes before applying any delta. An edited or deleted source transaction requires reconciliation with its existing Cloud ID.

The 2026-12-09 source imported 1,818 active transactions, including 37 paired transfers, with 10 accounts, 35 categories, 2 tags and 138 originals. Opening balances were calculated from archived closing balances and ledger movements. All ten openings were zero. The snapshot had zero explicit balance-adjustment rows, cross-currency transfers, and recurring rules. The ezBookkeeping Virtual and Receivables account categories use BeeCount's Other account type. Source icon styles and deleted transactions remain in the source archive. BeeCount stores timestamps in UTC. The per-transaction report retains the source timestamp with offset and its raw ordering value.

## Restore and rollback

The regular AndroidServices backup includes a BeeCount SQLite snapshot, referenced originals verified by SHA-256, private instance settings, and the dedicated tunnel identity. Keep these archives private. Verify them with `python scripts/backup_check.py`.

For a restore drill, extract `./data/beecount` from the archive into a new private directory. Validate it with `python ~/android-services/device/beecount-backup.py <isolated-data-directory>` and start it with `bash ~/android-services/device/beecount.sh <isolated-data-directory> 8870`. Verify login, transaction count and the SHA-256 of a downloaded original. Stop the isolated server after the drill.

For rollback, use ezBookkeeping through the existing `/bookkeeping/` entry. In Termux, run `bash ~/android-services/device/control.sh disable beecount-tunnel` followed by `bash ~/android-services/device/control.sh disable beecount` and retain their data and reports for comparison. If a BeeCount Caddy hostname was added, remove its site block, validate Caddy, and reload. If BeeCount has received new entries since a cutover, reconcile those entries before returning writes to the old ledger. QQ routing changes and formal cutover are deferred.
