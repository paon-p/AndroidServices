# AndroidServices 爬取

用 Firefox Nightly 打开爱丽丝书屋的书籍、目录或章节页，点右下角的「爬取」。首次使用时，在打开的服务器页面登录有爬虫权限的 AndroidServices 账号，然后回到书页再次点击。服务器接受请求后，按钮显示「已加入队列」。

扩展通过 AndroidServices 的公网 HTTPS 入口访问服务，并在同一站点发送请求以复用登录会话。首次使用时，请在该入口登录。

在仓库根目录执行 `python scripts/package_firefox_crawler.py`。脚本从 `.local/deployment.json` 读取 `publicIpv4`，在 `artifacts/firefox/` 生成配置好端点和主机权限的 XPI。公网地址变化后，更新本地配置、重新部署并重新打包。安装本地未签名扩展使用 Firefox Nightly。在「关于 Firefox Nightly」连续点标志五次，返回设置，进入「从文件安装扩展」。Nightly 需要在 `about:config` 将 `xpinstall.signatures.required` 设为 `false` 才允许安装未签名的 XPI，这项设置作用于整个 Nightly 浏览器。安装后确认已授权该公网入口，并刷新已打开的书页。
