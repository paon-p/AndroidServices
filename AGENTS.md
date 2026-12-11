# Repository Guidelines

## Project Structure & Module Organization

- `api/`: Node.js 24 ES modules, SQLite state, RPC authorization, and colocated `*.test.mjs` tests.
- `web/`: buildless HTML/CSS/JavaScript dashboard; `web/downloads/` contains vendored AriaNg and its license.
- `firefox-crawler/`: Firefox for Android extension that submits the current AliceSW page to the crawler.
- `webrtc/`: browser upload client, Ubuntu signaling broker, Android receiver, and public HTTPS deployment configuration.
- `device/`: Termux package installation, configuration rendering, runit services, startup, and backup scripts.
- `lottery/`: Python draw-history updates, frequency analysis, and candidate generation for the QQ assistant.
- `scripts/`: Python deployment, integration checks, recovery checks, and browser verification.
- `config/`: public deployment settings and Nginx template.
- `.local/`, `artifacts/`, and `backups/`: ignored credentials, downloaded assets/screenshots, and backup archives.

Nginx exposes port 8080; API, Dufs, and aria2 RPC listen on loopback. SSH/SFTP uses port 8022.

## Build, Test, and Development Commands

Run from the repository root. No frontend build or npm dependency installation is required.

- `npm --prefix api test`: run Node's built-in unit tests.
- `node --check api/server.mjs`: check JavaScript syntax.
- Run `python scripts/manage.py status --transport ssh` to inspect device services over LAN. ADB is the default transport and `--serial` overrides its device.
- Run `python scripts/manage.py deploy --transport ssh` for a full deployment after Termux package setup. It transfers files, renders and validates configuration, and restarts live services.
- `python scripts/verify.py`: exercise authentication, API, WebDAV, transfers, and downloads.
- `python scripts/resilience.py`: terminate/recover API and restart downloads to check persistence.
- Run `python scripts/manage.py backup --transport ssh` to create and verify a backup on the computer. Add `--include-files` to include shared files.
- `python scripts/backup_check.py`: extract the latest backup separately and validate SQLite integrity.

For static-only UI changes, back up first and transfer the changed `web/` files over SSH. Verify the served files and exercise the updated page. These changes can be published while the services are running.

## Coding Style & Naming Conventions

Use two-space JavaScript indentation, ES modules, single quotes, and semicolons. Use four-space Python/Bash indentation, Python `snake_case`, and descriptive filenames matching neighboring modules. Keep shell files UTF-8 with LF endings, retain Termux shebangs, and quote paths. No formatter or linter is configured. Preserve vendored licenses and record component updates in `THIRD_PARTY.md`.

## Testing Guidelines

Name unit tests `api/*.test.mjs` using `node:test` and `node:assert/strict`. Cover authorization failures alongside successful requests. No coverage threshold exists. Device checks change live state; use disposable files/tasks and clean them up. UI changes should include desktop/mobile verification and screenshots. Browser checks require Chrome CDP on port 9223 and Python `websockets`.

For chat UI changes, check progress before the first reply, the stop and error paths, and both message timestamps after reloading. Use a separate browser context and a small test image when verifying the visual input path.

## Local AI and Service Management

- Use `android-services-local-ai` for Termux deployment, verification, and troubleshooting of local chat, image generation, text and screenshot translation, QQ bookkeeping, and historical ledger imports.
- `web/ai/` contains the Chinese chat UI. The authenticated `/ai/v1/chat/completions` route and `/ai-native/` share the single Qwen3.5-2B inference slot configured in `device/ai.sh`.
- Request `return_progress: true` in the chat stream. Use `prompt_progress.processed` and `prompt_progress.total` for the input percentage, with an indeterminate bar and elapsed time while waiting for progress or generating text. Store user timestamps on send and assistant timestamps on the first text chunk. Display them in the browser's time zone and preserve stored timestamps for earlier messages and branches.
- For stalled chat, inspect service status over SSH and check `/ai-native/health` and `/ai-native/slots` on the phone's loopback port `8091`. Match the client's time to the UTC records in `~/android-services/logs/{ai,api,nginx}/current` and check task start, completion or cancellation, and slot release. Verify a short authenticated SSE request returns both text and `[DONE]`. Earlier images may still be part of the submitted context. Limit diagnostic output to request timing, status, and task identifiers.
- `/image/` reads installed models and dimensions from `GET /api/image/models` and posts to `/api/image/generate`. Preserve the model defaults, the 64-pixel width and height increment, and the per-model side and pixel limits in `api/image.mjs`.
- The homepage entry `/translate/` and both methods on `/api/translate` use the `ai` permission. `GET` returns `languages` and `maxLength` for the UI. JSON `POST` accepts `{text, target}` and returns `{text}`.
- Screenshot translation at `/translate/screenshot/` and `POST /api/translate/ocr` also use the `ai` permission. Upload or paste PNG or JPEG. The OCR endpoint accepts raw image bytes, up to 5 MiB per request, and returns `{text}`. Preserve the shared `api/receipt-ocr.mjs` worker and its single recognition slot with QQ bookkeeping. The pinned ARM64 runtime uses `PPOCR_DISABLE_CTC_VOCAB_SPLIT=1` to preserve single-line recognition.
- `web/translate/screenshot/image.js` compresses oversized images in the browser before OCR, retries with blank margins cropped when useful, and splits long or unreadable images into tiles. Keep the original decoded image for crops, preserve reading order and deduplicate overlapping lines. The screenshot page displays all recognized text for editing and uses `maxLength` from `/api/translate` to translate longer text in order and combine the results. Keep cancellation available through OCR and translation.
- Run `python -B scripts/browser_check.py --screenshot-translation` with Chrome CDP on port 9223 after screenshot translation changes. The check covers desktop single-line PNG paste, mobile upload of a JPEG larger than 5 MiB and 4,000 pixels tall, ordered OCR tile results, blank-margin retry, long-text partitioning, cancellation and copying. Use disposable images for any additional live checks.
- The translation page and image prompt pipeline share the on-demand Hy-MT2-1.8B Q4_K_M worker in `api/translation.mjs`. It runs independently of the Qwen chat process. The image translation switch defaults to on and is saved in the browser. Translate prompts containing Han characters to English and honor `autoTranslate: false` to use the original text. Keep translation and diffusion mutually exclusive, wait for the translator child to close before releasing its slot, and check diffusion memory after prompt translation exits.
- Keep low-memory reclamation in `api/memory.mjs` and `api/services.mjs`. They attempt to pause idle AI before the crawler while protecting active work. Use the shared service-unavailable UI and the API's `canStart` flag to show the start button to an administrator for a stopped or paused controllable service. Verify the prompt with both administrator and regular accounts.

## QQ Robot Connections

- Use `android-services-qq-connection` for QQ robot credential setup, deployment, private-chat pairing, help menu maintenance, and gateway troubleshooting. See the README's “QQ 助手与完成通知” and “个人记账” sections.
- `.local/qq_robot.txt` stores the general assistant's `AppID` and `AppSecret` first. The `记账专用` section uses its own credentials and a distinct AppID. `qq-status`, `qq-pair`, and `qq-unbind` in `scripts/manage.py` default to `assistant`. Pass `--robot bookkeeping` for the dedicated robot.
- Keep bindings and reply queues scoped by AppID in `api/qq-notifications.mjs`. The general assistant handles Q&A, translation, image generation, lottery commands, and task notifications. The dedicated robot handles bookkeeping and automatic reports for its bound QQ account.
- The general assistant translates one attached PNG or JPEG up to 5 MiB by default into Simplified Chinese. `截图翻译成日语` selects the target for the next successful screenshot within five minutes for the same binding. A caption such as `截图翻译 en` selects a target for that message. `api/qq-screenshot.mjs` uses the existing QQ attachment allowlist, the shared OCR worker, and Hy-MT2 directly. Multiple text replies to the same incoming message keep their `msg_seq` through retries.
- `帮助` and `/help` return both robots' usage instructions from `api/qq-assistant.mjs`, starting with the receiving robot's functions. Keep command examples and robot labels current. Preserve immediate help replies while another request is running. The bookkeeping aliases `指令` and `查询指令` show the focused list from `api/qq-bookkeeping.mjs`.
- Check binding and recent deliveries with `qq-status`. Check the current API log for `QQ notifications gateway ready` or `QQ bookkeeping gateway ready` and verify a reply in the corresponding private chat. Keep credentials and pairing messages private.

## QQ Lottery

- The general assistant routes `彩票更新`, `彩票分析`, and `彩票预测` through `api/qq-lottery.mjs` to `lottery/service.py` without Qwen. Analysis and prediction accept `大乐透` or `双色球`. With no game selected, return both. Analysis reports the latest stored draw and frequencies from the last 100 draws.
- `lottery/scrape_lottery.py` validates draw dates, issue continuity, and ball ranges for both games before writing them in one SQLite transaction. Keep updates serialized and preserve the existing database on fetch or validation failure. The server database is `~/android-services/data/lottery/lottery.sqlite3`. Keep it in device backups and validate it with `python scripts/backup_check.py`.
- The general assistant runs `lottery/service.py auto` at startup and every 10 minutes. Probe the latest official issues before fetching full histories. For each newly reported issue, push the winning numbers, the previous prediction's five ticket results, and the next five candidates to the bound QQ private chat. On first enable, report each game's latest stored issue. Keep QQ outbox enqueue and the `qq_lottery_reports` issue marker in the same transaction so polling and API restarts do not enqueue duplicates.
- Preserve the rolling 768-draw marginal model for 大乐透 and the full-history marginal model for 双色球. Manual and automatic prediction share the five saved tickets in `predictions`, keyed by game and the last draw used. Review the saved set keyed by the immediately preceding draw only if it was saved before the evaluated draw's Beijing-time cutoff. Report missing or late records explicitly. Use the prize rules in effect for that issue, including 双色球福运奖 when confirmed by the official issue data in `ssq_prize_rules`.
- Run `python -B -m unittest discover -s lottery` and `node --test api/qq-notifications.test.mjs` for lottery review and push changes. Exercise `auto` against a copy of the database, check both games and a single-game manual prediction, and verify the live QQ delivery result for an actual push. Compare model output with LotteryAnalysis when changing the scoring logic.

## QQ Bookkeeping

- The homepage entry “个人记账” opens `/bookkeeping/`. Keep the AndroidServices administrator gate and the separate ezBookkeeping login. The SQLite backend listens on `127.0.0.1:8092`. Use `scripts/install_bookkeeping.py` and the README's “个人记账” section for installation and recovery.
- `api/qq-notifications.mjs` handles attachments from the bound QQ account in private chats. `api/qq-client.mjs` downloads JPG or PNG images up to 5 MiB from allowed QQ domains. `device/receipt_ocr.cc` transcribes locally with PP-OCRv6 before `api/qq-assistant.mjs` uses the shared Qwen3.5-2B slot to extract fields. Apply resizing and tiling to the OCR input. Keep the received image in the draft until it is canceled, expires, or is uploaded to the ledger.
- One completed CNY income or expense per image or text message becomes a 30-minute draft. Pass bill text directly to Qwen. Use the paid or received amount and any explicit transaction heading to determine the direction. Resolve relative dates in the message's Beijing time, preserve a stated transaction time, select a matching category, and include the purchase in the comment. A single CNY refund arrival screenshot with a verified refund amount and arrival time becomes an income draft in `退款收入`. Reject pending payments and refunds, refunded purchase receipts, transfers, batch statements, and unsupported currencies. Post the entry and any receipt picture on `确认记账 <编号>` and discard a pending draft on `取消记账 <编号>`. Reuse the uploaded picture and transaction for retries. Reconcile uncertain writes by looking up `QQ-<编号>` in the ledger.
- Run `node --test api/qq-bookkeeping.test.mjs` for bookkeeping changes. For live verification, send synthetic text bills and receipt images from a bound QQ client. Check that confirmation adds exactly one matching transaction per draft and that any receipt opens in the transaction details. Clean up the test entries.

## Historical Ledger Imports

- Use the historical import workflow in `android-services-local-ai` for QianJi, WeChat Pay, and bank statements. Keep source files, extracted rows, and reconciliation workbooks in `.local/`.
- Reconcile each statement against the live ledger and prior import workbooks. Match rows one-to-one using direction, amount, time, payment account, and available order or merchant details. Preserve QianJi remarks on overlaps. When the user requests direct entry from available information, post the remaining rows with classifications supported by the statement and record any account assumptions in the reconciliation sheet.
- Before writing, run `python scripts/manage.py backup --transport ssh` and verify the archived ezBookkeeping database. Write through the ledger API over LAN SSH. Use a stable source marker per row and look it up before retrying an uncertain write. Verify the imported entries through the authenticated Web route for the same ledger user and record each outcome with its source row and ledger transaction ID.

## BeeCount Cloud

- Use `android-services-local-ai` for BeeCount deployment, ezBookkeeping migration and App sync checks. See [the BeeCount runbook](webrtc/BEECOUNT.md) for the pinned official ARM64 image and recovery commands. `device/beecount.sh` runs the image in PRoot-Distro and binds `127.0.0.1:8869`. Persist SQLite, attachments and private instance settings under `~/android-services/data/beecount/`.
- Keep the dedicated runit services, SSH keys, and Ubuntu accounts. Store the actual SSH usernames under `sshTunnels` in `.local/deployment.json`. The account may open the reverse listener only at Ubuntu `127.0.0.1:18869`. Deploy a separate Caddy hostname with WebSocket upgrades. Preserve the portal, `/bookkeeping/`, and `/direct/` routes. BeeCount DNS, public HTTPS, and mobile-data verification are pending.
- Use the verified archive's ezBookkeeping database and attachments with `scripts/migrate_beecount.py`. Keep the source-ID journal and reconciliation results under `.local/beecount-migration/`. Verify original hashes and require zero new transactions on replay of the same snapshot. Compare a fresh source snapshot before any cutover. QQ routing is deferred and the bot still writes to ezBookkeeping.
- When the App cannot see migrated history, check the Cloud ledger, handset sync mode, signed-in account, reachable origin and selected ledger. The handset used an independent sample account and was returned to offline mode after testing. Its first sync of the full `历史账本` with the migration account is pending. Inspect App-local ledgers before enabling sync because first sync can upload local data. The management computer's loopback relay is local to that computer.
- Verify a historical receipt opens, offline history remains visible, one offline write appears once in Web after reconnect, and a Web edit reaches the App. When disconnecting Wi-Fi on a wireless ADB device, arrange autonomous Wi-Fi recovery and rediscover the TLS debug port afterward. Use a server address independent of ADB reverse for automatic resync.
- `scripts/backup_check.py` checks the BeeCount archive's SQLite, private instance configuration and original attachment hashes. For recovery acceptance, start an isolated loopback instance from the archive and verify login, transaction count and authenticated original retrieval.

## Android Client Access

- Use `easytier-android-access` to configure Android clients. Check the deployment settings in `.local/deployment.json` and run `python scripts/easytier.py status` over LAN SSH to confirm the server and existing peers.
- Identify the client with `adb devices -l` and target it with `adb -s <serial>`. Before switching a client from Wi-Fi to mobile data, confirm how Wi-Fi and wireless ADB will be restored. Rediscover the ADB endpoint after the switch if the port changes.
- Keep `.local/easytier/client.toml` private. The profile is assigned to one client at a time. Remove temporary copies after import.
- For login keyboard reports, compare the username field, browser address bar, and password field on the affected handset. Check which input method is active and whether the keyboard is actually visible before editing `web/login/`.

## Firefox Crawler Extension

- Use `android-services-firefox-crawler` for extension maintenance, local XPI installation, and Android verification. See [the extension README](firefox-crawler/README.md) for usage and installation.
- Keep `firefox-crawler/book-url.js` aligned with `normalize_book_url` in `crawler/novel_crawler/alicesw.py`. Submit through the server origin to reuse the browser session and existing crawler permissions on `POST /crawler/api/jobs`. Keep the extension endpoint and manifest host permission aligned with the deployment address.
- Verify on Android that the button appears on an eligible book page and stays hidden on the site homepage. Check the signed-out login flow, then submit a disposable URL with a crawler-authorized account and confirm the server records the task. Clean up test data and distinguish successful queue submission from successful content retrieval.

## Public HTTPS and WebRTC Access

- Use `easytier-android-access` and [the public access runbook](webrtc/README.md) for browser access and direct connectivity checks. Read the current public URL from `.local/webrtc-url.txt` and keep Ubuntu login details, SSH keys, and tokens private. Ordinary browsers use the public HTTPS root with an existing AndroidServices account.
- The Ubuntu Caddy root proxies to `127.0.0.1:18080`. The Termux portal tunnel service opens that loopback listener using a dedicated, public-key-only SSH account and forwards it to Android Nginx at `127.0.0.1:8080`. Keep the SSH account limited to that remote listener. Keep public TCP `443` for HTTPS and TCP `80` for ACME validation. Caddy renews the short-lived public IP certificate. Preserve the exact public-origin translation for the Android HTTP upstream and the `Secure` AndroidServices session cookie on public HTTPS.
- `/direct/` serves the separate browser upload pilot. Caddy strips that prefix when proxying to the Ubuntu broker on `127.0.0.1:8787`. Use `/direct/health` for signaling readiness. Keep the browser and receiver tokens separate and keep the receiver signaling base at `/direct`. Termux `android-webrtc` receives one file per session into `~/android-services/data/webrtc/inbox/`, with a 512 MiB limit and atomic publication without overwriting. The pilot uses STUN and has no TURN or HTTP upload fallback.
- After public routing changes, use a disposable account to check the HTTPS login redirect, session cookie, permission-filtered homepage, and logout. Check WebDAV methods when changing that path. Run `node --test webrtc/broker/server.test.mjs` for signaling changes and `go test ./...` from `webrtc/receiver` for receiver changes. A live direct-upload check must confirm a selected ICE pair with no relay candidate, Android save acknowledgment, and a matching SHA-256. Remove disposable files and accounts after checks.
- For full-site direct HTTPS, verify that Android has a globally reachable IPv6 address or that the Android-side router can map an inbound public IPv4 port. Test from a separate network with the appropriate address family. On 2026-12-08, Android Wi-Fi had link-local IPv6 only and the Ubuntu host had no public IPv6 route. Recheck those conditions after network changes. Adding IPv6 to Ubuntu alone only adds a client path to the existing proxy.

## Commit & Pull Request Guidelines

No Git history exists yet; commit conventions are unestablished. Use concise imperative subjects, such as `Fix paused download recovery`. Describe behavior, affected services, validation, and deployment impact; link relevant issues and attach screenshots for UI changes.

## Security & Configuration

Never commit credentials, SSH keys, backups, or generated runtime data. Preserve LAN restrictions and loopback listeners. Update `.local/deployment.json` for address changes. Back up before deployment or recovery changes.

If `.codegraph/` exists, use CodeGraph before searching or reading code; otherwise skip it.
