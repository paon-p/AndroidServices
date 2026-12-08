# AndroidServices 爬取

用 Firefox Nightly 打开爱丽丝书屋的书籍、目录或章节页，点右下角的「爬取」。首次使用时，在打开的服务器页面登录有爬虫权限的 AndroidServices 账号，然后回到书页再次点击。服务器接受请求后，按钮显示「已加入队列」。

扩展通过 Ubuntu 公网入口 `https://198.51.100.10/` 访问 AndroidServices，并在该站点内发送请求以复用其登录会话。首次切换到公网入口时，请在公网登录页登录。公网入口以仓库的 `.local/webrtc-url.txt` 为准，改址时同步修改 `background.js` 的 `server`、`manifest.json` 的 `host_permissions` 和 `config/deployment.json` 的 `publicIpv4`。部署配置时，爬虫服务将该 IPv4 加入 Host 白名单。

打包时，将 `manifest.json` 和三个 JavaScript 文件放在 ZIP 根目录并使用 `.xpi` 扩展名。本地未签名版本使用 Firefox Nightly 安装。在「关于 Firefox Nightly」连续点标志五次，返回设置，进入「从文件安装扩展」。Nightly 需要在 `about:config` 将 `xpinstall.signatures.required` 设为 `false` 才允许安装未签名的 XPI，这项设置作用于整个 Nightly 浏览器。更新扩展后，打开扩展详情的「权限」，确认已开启公网地址 `https://198.51.100.10/*`，并刷新已打开的书页。
