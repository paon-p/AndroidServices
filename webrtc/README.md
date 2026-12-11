# WebRTC 文件直传试点

Ubuntu 的公网 HTTPS 根路径打开 AndroidServices 主页，使用已有的站点账号登录。`/direct/` 是独立的 WebRTC 文件直传入口，使用访问令牌。每次最多 512 MiB。Ubuntu 提供页面和 SDP 信令，文件通过 WebRTC DataChannel 写入 Termux 私有目录 `~/android-services/data/webrtc/inbox/`。当前没有 TURN 或 HTTP 上传回退。无法建立点对点连接时，页面会报错。

## Ubuntu

- 开放 TCP `443` 供访问，TCP `80` 供 ACME 验证。Caddy 使用 `deploy/Caddyfile.template`，将 `__PUBLIC_IP__` 替换为服务器的公网 IPv4，向 Let’s Encrypt 申请并自动续签短期 IP 证书。
- 将 `broker/` 和 `browser/` 放到 `/opt/android-services-webrtc/`，将 `deploy/android-services-webrtc.service` 安装为 systemd 服务。信令监听 `127.0.0.1:8787`，公网就绪路径为 `/direct/health`。
- 在 `/etc/android-services-webrtc/` 下创建独立的 `browser.token` 和 `receiver.token`，并设为仅 root 可读。部署服务读取两个文件，访问者只需要浏览器令牌。
- 主页经过 Android 发起的 SSH 反向隧道回源。Ubuntu 的主页隧道使用专用公钥账号，只能远程监听 `127.0.0.1:18080`。在 `.local/deployment.json` 的 `sshTunnels.portalUser` 填实际账号，在仓库根目录运行 `python scripts/render_tunnel_sshd.py`，将生成的 SSH 片段安装到 Ubuntu 的 `/etc/ssh/sshd_config.d/`。安装后先用 `sudo sshd -t` 验证再重载 SSH。公网请求继续使用 Android 上的账号和权限校验。

## Android

- 在 `receiver/` 用 Go 构建 ARM64 接收端。纯 Go Android 构建需要为网络接口兼容库禁用链接名检查。

  ```sh
  GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build -ldflags='-checklinkname=0 -s -w' -o receiver .
  ```

- 将二进制、`url` 和 `receiver.token` 放到 `~/android-services/data/webrtc/`。`url` 填 Ubuntu 的 HTTPS 信令地址 `https://<公网 IPv4>/direct`，`receiver.token` 使用 Ubuntu 同名文件的内容。用 `deploy/receiver-run.sh` 作为 Termux runit 服务 `android-webrtc` 的启动脚本。脚本用已有的 Termux Node 解析 STUN 主机名。
- 接收端在写完、同步和原子发布后才确认成功。同名文件会保留，传输失败或取消后会清理临时文件。
- 主页隧道的启用脚本是 `deploy/portal-tunnel-run.sh`，启动脚本从手机端 `config/deployment.json` 的 `sshTunnels.portalUser` 读取账号。在 `~/android-services/data/portal-tunnel/` 内保存目标 `host`、独立的 `id_ed25519` 及经核对的 Ubuntu `known_hosts`。

## 验证

运行 `node --test webrtc/broker/server.test.mjs` 和 `cd webrtc/receiver && go test ./...`。外网验收时，用浏览器上传一次性文件，检查页面显示「已保存到 Android」及「P2P 直连」，再比对接收文件的 SHA-256。接收端日志位于 Android 的 `~/android-services/logs/webrtc/current`。
