# Android Services

将 Android 手机作为服务器使用，包含网站、Node.js API、SQLite、下载管理、网页文件共享和 SSH/SFTP。运行于 Termux，无需 root，支持局域网和 EasyTier 私有虚拟网访问。

## 访问地址示例

| 功能 | 地址 |
| --- | --- |
| 首页 | http://192.0.2.10:8080/ |
| API 健康检查 | http://192.0.2.10:8080/api/health |
| API 与资源状态 | http://192.0.2.10:8080/api/status |
| 本地 AI 对话与识图 | http://192.0.2.10:8080/ai/ |
| 模型原生聊天 | http://192.0.2.10:8080/ai-native/ |
| 本地生图 | http://192.0.2.10:8080/image/ |
| 本地翻译 | http://192.0.2.10:8080/translate/ |
| 截图翻译 | http://192.0.2.10:8080/translate/screenshot/ |
| 语音转写与文字朗读 | http://192.0.2.10:8080/speech/ |
| 爱丽丝书屋爬虫 | http://192.0.2.10:8080/crawler/ |
| 服务管理 | http://192.0.2.10:8080/services/ |
| 账号管理 | http://192.0.2.10:8080/accounts/ |
| 文件管理 / WebDAV | http://192.0.2.10:8080/files/ |
| 下载管理 | http://192.0.2.10:8080/downloads/ |
| SSH / SFTP | 192.0.2.10:8022，用户名 `termux-user` |

网页通过首页跳转至登录页。内置管理员 `admin` 继续使用本机 `.local/credentials.json` 中的原有密码。管理员可在「账号管理」创建账号、修改服务权限、重设密码、停用和删除账号。网页会话有效期为 12 小时，权限更新会影响当前会话的后续请求。停用、删除和重设密码会结束该账号已有会话。

可分别授权文件空间、下载管理、爬虫、本地 AI 和语音工具。账号管理、服务管理、运行状态和爬虫的设备传书设置及手动传书需要管理员权限。每项权限覆盖整个服务。同一服务的授权账号共用文件、下载任务和爬虫任务。文件空间包含下载目录，需要独立的文件空间授权才能从网页下载其中的文件。普通账号的下载任务支持公开的 HTTP(S) 链接，使用固定下载目录。磁力、种子、Metalink、FTP、局域网下载和全局下载设置由管理员操作。

管理员可继续用 HTTP Basic Auth 调用 WebDAV 和程序接口。普通账号通过网页登录。SSH/SFTP 使用 `.local/id_ed25519` 中的密钥。

表中的地址和账号均为示例。首次配置时，将 `config/deployment.example.json` 复制到 `.local/deployment.json`，填入实际设备地址、Termux 用户名及各网段。跨网段客户端的来源地址或网段填入 `additionalClients`。Nginx 和 SSH 使用这些配置限制来源。部署脚本会把配置上传到手机端的 `config/deployment.json`。

可以在路由器为手机和管理电脑保留地址。地址变化后，更新本地部署配置并重新部署。

站点使用 HTTP。局域网访问请使用可信网络。异地访问使用 EasyTier 加密通道。SFTP 自身也使用加密传输。

### EasyTier 异地访问

手机在 Termux 中运行 `android-easytier` 服务，通过公共 WSS 共享节点中转。虚拟地址为 `203.0.113.10`，EasyTier 访问规则只放行网站及 WebDAV 的 TCP `8080` 和 SSH/SFTP 的 TCP `8022`。客户端先加入私网，再使用网站账号或 SSH 密钥。

| 客户端 | 网站和 WebDAV | SSH / SFTP |
| --- | --- | --- |
| 导入 `client.toml` 的 EasyTier 客户端 | `http://203.0.113.10:8080/` 与 `/files/` | `203.0.113.10:8022` |
| Windows 命令行客户端 | `http://127.0.0.1:18080/` 与 `/files/` | `127.0.0.1:18022` |

- 在支持 TOML 配置导入的 EasyTier Android 客户端中导入 `.local/easytier/client.toml`，然后启动网络并允许系统 VPN 连接。该配置供一台设备使用。
- 当前 Windows 电脑执行 `python scripts/easytier.py client` 可启动本机客户端。另一台 Windows x64 电脑可解压官方 Windows 压缩包，将 `.local/easytier/windows-remote.toml` 私下复制到解包目录，再执行下方命令。SSH/SFTP 用户名为 `termux-user`。

```powershell
.\easytier-core.exe -c .\windows-remote.toml -r 127.0.0.1:15888 --disable-env-parsing --console-log-level error
```

`.local/easytier/` 中的 TOML 含组网密钥。请私下传递客户端配置，单独保存 `server.toml` 以便恢复。公共共享节点的可用性由运营方维护。

```powershell
python scripts/easytier.py status
python scripts/easytier.py disable
python scripts/easytier.py enable
```

上述维护命令通过手机的局域网 SSH 执行。重新部署时将 [官方发布包](THIRD_PARTY.md) 放入 `artifacts/easytier/`，在管理电脑执行 `python scripts/easytier.py install`。安装先备份项目，校验并上传 ARM64 程序，生成私有配置，然后部署服务。地址和共享节点在 `.local/deployment.json` 的 `easytier` 中配置，更新后重新分发客户端配置。

### WebRTC 文件直传试点

外网浏览器可通过 Ubuntu 的公网 HTTPS 根路径访问 AndroidServices 主页。文件直传入口在 `/direct/`。打洞成功后，文件经 WebRTC 直接到达 Android。部署与验收见 [公网主页与 WebRTC 文件直传](webrtc/README.md)。

## 运行结构

手机项目目录：`/data/data/com.termux/files/home/android-services`。

```text
局域网设备 → Nginx :8080（网段限制、统一登录）
               ├─ /                  静态首页
               ├─ /crawler/          Python 小说爬虫与任务队列
               ├─ /ai/、/ai-native/  llama.cpp :8091 + Qwen3.5-2B
               ├─ /image/            按需运行文生图与图生图模型
               ├─ /translate/        本地翻译 → /api/translate
               ├─ /accounts/         静态账号管理 → /api/accounts
               ├─ /speech/           静态语音工具 → /api/speech/
               ├─ /api/              Node.js :3000 + SQLite
               ├─ /files/            Dufs :5000
               └─ /downloads/        AriaNg → API RPC 桥 → aria2 :6800

管理电脑   → SSH / SFTP :8022（密钥登录）
```

API、爬虫、llama.cpp、Dufs 和 aria2 RPC 仅监听 `127.0.0.1`。aria2 密钥由 API 代持，不发给浏览器。AriaNg 首次通过 `/downloads/` 访问时自动配置连接。新增下载内容保存在 `data/shared/downloads`，可在文件页直接读取。

爱丽丝书屋爬虫可通过首页同名入口访问，复用统一登录与 LAN 来源限制。任务和 TXT 保存在手机 `data/crawler/`，网页可显示进度、恢复中断任务并下载文件；`/api/status` 同时检查爬虫服务。首次部署会安装 Termux Python 虚拟环境及 `crawler/requirements.txt` 中的依赖。将 NewAI 项目保留在本机 `E:\AIProjects\NewAI`，执行 `python scripts/manage.py deploy --transport ssh` 部署服务，再执行 `python scripts/migrate_crawler.py` 导入已有任务、传书设置和 TXT。迁移经 SSH 进行，不依赖变化中的无线 ADB 端口，且保留电脑上的原始数据。

新版书籍使用站点登录会话读取完整目录和当前账号可读的章节。通过站点登录后，可将登录接口返回的 `access_token` 与 `refresh_token` 写入手机 `data/crawler/.alicesw-session.json`，文件权限设为 `0600`。爬虫会刷新并保存会话。会话失效时重新登录、替换该文件，再从网页恢复任务。该会话文件不进入设备备份。

aria2 默认同时下载两个任务、每个服务器最多四个连接。HTTP/HTTPS/FTP 下载可用。为限制额外网络发现，默认关闭 BT DHT、PEX、LPD 和下载完成后的做种；磁力链接在没有 tracker 等有效来源时可能无法取得元数据，BT 能力未作验收。

API 提供健康检查、服务状态和下载管理桥接，前端首页位于 `web/`。

## 本地 AI

首页的「本地问答」打开带联网开关的中文界面，「模型原生聊天」打开 llama.cpp 自带的界面。两个页面共用本地 AI 权限和同一个 Qwen3.5-2B 进程。模型在手机上使用 CPU 进行对话和图片问答，一次处理一个请求，上下文为 4,096 个词元。程序接口位于 `/ai/v1/chat/completions`，模型标识为 `Qwen3.5-2B`。

「联网」默认关闭。开启后，输入关键词可搜索网页，粘贴公开的 HTTP 或 HTTPS 链接可读取网页，回复下方会列出来源。联网由手机调用 Exa 的免密钥搜索与网页读取服务，受该服务的请求额度限制。仅本条问题的搜索词或网址用于检索，对话历史、图片和模型推理保留在本地。联网失败时页面会显示原因。

两个聊天页面分别在当前浏览器配置中保存对话历史。在同一个浏览器配置切换账号时，仍会看到该配置中对应页面的历史。在同一浏览器首次打开中文界面时，旧版界面保存的对话、分组及消息分支会被导入。

在新设备上完成项目部署后，可在 Termux 安装并启用此服务：

```bash
apt-get install -y --no-install-recommends llama-cpp
bash ~/android-services/device/ai.sh fetch
bash ~/android-services/device/control.sh enable ai
```

模型权重和视觉组件约占 2 GB，保存在 `data/models/qwen3.5-2b/`。下载支持续传并校验两个文件的 SHA-256。更换下载源时可以通过 `QWEN_MODEL_SOURCE` 指向提供同一组文件的目录。换机恢复后重新执行 `fetch` 补齐这组文件。

## 本地生图

从首页或「本地问答」打开「本地生图」。具有本地 AI 权限的账号可以选择已安装的模型，输入图片描述，设置宽和高并下载 PNG。宽高以 64 像素为单位，还需符合所选模型的总像素上限。手机用 CPU 一次生成一张，任务结束后退出推理进程。

网页和 QQ 共用一个生图队列，手机按接收顺序逐张生成，最多可同时等待 8 项。网页可以连续提交，查看自己的任务及排位，并取消等待中或正在生成的任务。页面显示翻译、加载、采样、解码与保存阶段，生成耗时从开始处理时算起。刷新或重新打开页面可查看同一账号的任务。API 服务重启会中断尚未完成的任务。生图历史随账号保存在手机端，记录图片、描述、模型、尺寸和耗时，支持查看、下载、复用参数和删除。

| 模型 | 默认尺寸 | 宽高范围 | 总像素上限 |
| --- | --- | --- | --- |
| 通用 · SDXL-Lightning 4 步 Q4_0 | 1024 × 1024 | 512–1280 | 1,048,576 |
| 漫画 · Comic Diffusion V2 | 512 × 512 | 384–768 | 327,680 |
| 二次元 · Anima Turbo v1.1 Q4_0 | 512 × 640 | 512–768 | 393,216 |
| 图生图 · SD-Turbo Q4_0 | 512 × 512 | 384–512 | 262,144 |

选择「图生图 · SD-Turbo」，上传一张 PNG、JPEG 或 WebP 参考图并描述想要的画面。网页将参考图按输出比例居中裁切，预览会显示裁切范围。重绘强度默认 50%，数值越高，图片改动越大。历史记录保存处理后的参考图和重绘强度，支持直接复用。

图片描述默认开启「自动翻译成英文」。生图模型共用腾讯混元 Hy-MT2-1.8B Q4_K_M 翻译模型。含中文的描述会先在手机上翻译成英文，翻译进程退出后再开始生图。英文描述和关闭开关后的描述直接使用原文。浏览器会记住开关设置。即使本地问答服务暂停，也可以自动翻译。

首次部署生图后，在 Termux 中安装运行库并下载所需权重。各模型的文件存放在 `data/models/` 下，下载支持续传并校验 SHA-256。Anima Turbo 的权重适用 CircleStone Labs 非商用许可。

```bash
bash ~/android-services/device/image.sh build
bash ~/android-services/device/image.sh fetch lightning
bash ~/android-services/device/image.sh fetch comic
bash ~/android-services/device/image.sh fetch anime
bash ~/android-services/device/image.sh fetch turbo
apt-get install -y --no-install-recommends llama-cpp
bash ~/android-services/device/image.sh fetch translation
bash ~/android-services/device/control.sh enable image
```

`GET /api/image/models` 返回已安装的模型和尺寸设置。向 `/api/image/generate` 发送 JSON `POST` 请求可生成 PNG，例如 `{"prompt":"...","model":"comic","width":512,"height":640}`。省略 `model` 时使用 SDXL-Lightning，省略宽或高时使用所选模型的默认值。传入 `"autoTranslate": false` 可使用原文。

向 `/api/image/jobs` 发送相同的 JSON 可提交排队任务，返回 `202` 和任务编号。通过 `GET /api/image/jobs/<编号>` 查询状态，`queued` 状态下的 `queuePosition` 从 1 开始。任务成功后通过 `/api/image/jobs/<编号>/image.png` 读取 PNG。同步接口 `/api/image/generate` 在忙时仍返回 `429`。

网页向 `POST /api/image/jobs` 提交相同参数，收到 `202` 后通过 `GET /api/image/jobs/<id>` 查询进度或结果。`GET /api/image/jobs` 返回当前任务和分批读取的历史记录。图片可从 `/api/image/jobs/<id>/image.png` 获取。

使用 `"model": "turbo"` 时，`referenceImage` 传入 `data:image/png;base64,` 开头的 PNG 数据 URL。PNG 须与输出尺寸相同，且不超过 2 MiB。`strength` 支持 0.25 至 0.95，省略时使用 0.5。同一账号可从 `/api/image/jobs/<id>/reference.png` 读取任务使用的参考图。

## 本地翻译

Windows 11 x86_64 可在电脑上独立运行文字翻译和截图翻译，支持命令行、网页及任务结束后自动卸载模型。参见 [Windows 11 本地翻译](windows-translate/README.md)。

具有本地 AI 权限的账号可从首页打开「本地翻译」。选择目标语言，输入最多 1,000 个字符，再点击「翻译」。Hy-MT2-1.8B 自动识别原文语言，支持译为简体中文、繁体中文、英语、日语和韩语等。原文在手机上处理，任务可取消，译文可复制。

页面与生图提示词翻译共用 `device/image.sh fetch translation` 安装的模型。为控制手机的内存占用，文字翻译与生图按次运行。`GET /api/translate` 返回目标语言及字符上限，JSON `POST /api/translate` 接收 `{"text":"Good morning.","target":"zh"}`，以 `{"text":"早上好。"}` 的格式返回译文。

截图翻译与文字翻译共用 `ai` 权限。上传或粘贴 PNG 或 JPEG 后，浏览器会在需要时压缩、裁去空白边缘或按阅读顺序分块识别。`POST /api/translate/ocr` 接收单张不超过 5 MiB 的图片原始字节并返回 `{"text":"识别原文"}`。页面合并识别原文后翻译，默认译成简体中文。原文可编辑，超过单次翻译的 1,000 字符上限时会分段翻译并合并译文。识字使用手机上由 `device/receipt-ocr.sh fetch` 安装的 PP-OCRv6，截图和识别结果不写入应用数据库。

## 语音工具

首页的「语音工具」使用 Whisper Base INT8 转写音频。网页转换浏览器能解码的音频，每段最多 30 秒、20 MiB。朗读可选 Kokoro v1.1 INT8 或 MeloTTS，均支持中英文。Kokoro 提供 55 个中文女声、45 个中文男声和 3 个英文女声。朗读每次最多 5000 字，服务按句分批合成一份可播放、可下载的 WAV。网页显示生成耗时，支持停止任务。语速、音色和句间停顿均写入生成的音频，音色选项调整所选说话人的频率平衡。模型在手机上按请求启动，每次处理一项语音任务。

选择说话人后可直接播放预生成的试听音频。同语言使用统一试听稿和默认朗读设置。Kokoro 的普通话合成及试听使用 Misaki v1.1 分词和变调，合成时保留词组边界与句内标点。中英混读复用 Kokoro 英文词典。电话号码等长数字、前端无法处理的文本以及缺少前端组件的安装使用 Sherpa-ONNX 内置词典和规范化规则。Kokoro 中文音色按同组样音的中位基频、朗读时长标注音区和快慢，并保留官方编号。英文音色使用 Maple、Sol 和 Vale 三个官方名称。

语音接口和 `/speech/previews/` 试听音频复用局域网登录和 `speech` 权限。`GET /api/speech/models` 返回已安装的模型、说话人和默认说话人，已安装样音的说话人附带 `previewUrl`。`POST /api/speech/transcribe` 接收 `audio/wav`，需要 16 kHz 单声道、16 位 PCM，包含标准 44 字节 WAV 头，返回 `text` 和 `language`。`POST /api/speech/synthesize` 接收 `application/json`，必填 `text`，返回 `audio/wav`。可传 `model`（`kokoro` 或 `melo`，API 默认 `melo`）、`speaker`（所选模型的说话人 ID，默认为该模型的默认说话人）、`speed`（`0.8` 至 `1.4`，默认 `1`）、`tone`（`original`、`warm` 或 `bright`，默认 `original`）和 `pause`（`short`、`normal` 或 `long`，默认 `normal`）。网页优先选择已安装的 MeloTTS。合成推理超时为 30 分钟。

运行包和模型放在 Termux 私有目录 `data/models/speech/`。换机恢复后，把本机保留的 `runtime-verified.tar.bz2` 和 `speech-models.tar` 放到 `artifacts/speech/`，在配置好的 ADB 环境中执行 `python scripts/install_speech.py`。将 `kokoro-int8-multi-lang-v1_1.tar.bz2` 放在同一目录，再执行 `python scripts/install_speech.py --kokoro` 通过 LAN SSH 安装 Kokoro。安装器验证电脑端和手机端的压缩包 SHA-256。

手机安装 Kokoro 后，在 Termux 安装 `clang`，部署应用代码，并将离线依赖包 `kokoro-frontend-wheels.tar.gz` 放在电脑的 `artifacts/speech/`。执行 `python scripts/install_speech.py --kokoro-frontend`，安装器校验依赖包、编译音素合成程序并用中文短句验收。

试听包 `artifacts/speech/previews.tar.gz` 含 104 段 WAV 和音区、快慢数据。用 `python scripts/install_speech.py --previews` 安装到手机，更新旧试听包时加 `--replace`。重新生成时，在电脑的 Python 3.12 环境安装 `sherpa-onnx==2.0.3`、`praat-parselmouth==0.4.7` 和离线包内的 Misaki 中文依赖，再执行 `python scripts/generate_speech_previews.py`。

## QQ 助手与完成通知

将 QQ 机器人的 `AppID` 和 `AppSecret` 按 `字段: 值` 格式放在 `.local/qq_robot.txt`。部署时会将凭据写入手机端私有配置。QQ 与服务端通过出站连接通信。

1. 在管理电脑上运行 `python scripts/manage.py qq-pair --transport ssh`，获取一小时内有效的一次性绑定消息。
2. 用接收通知的 QQ 账号打开机器人私聊，在机器人设置中开启「允许主动发送」，把整条绑定消息发给机器人。可再发送 `通知测试` 验证主动发送权限。
3. 用 `python scripts/manage.py qq-status --transport ssh` 查看绑定和最近发送结果。运行 `python scripts/manage.py qq-unbind --transport ssh` 可以解除绑定。

绑定后，在机器人私聊里直接发送文字。本地 Qwen3.5-2B 会判断这条消息需要问答、翻译还是生图。向任一机器人发送 `帮助` 或 `/help`，可查看两个机器人的功能、命令示例和通知用法。回复会先显示当前机器人的功能。

- 问答示例 `为什么月亮有时白天也能看见？`
- 翻译示例 `把「今天阳光很好」翻译成日语。`
- 截图翻译在通用助手私聊直接发一张不超过 5 MiB 的 JPG 或 PNG，默认译成简体中文。也可先发 `截图翻译成日语`，再在 5 分钟内发图，或在同一条消息里附图并写 `截图翻译 en`。机器人用手机上的 PP-OCRv6 识字，再用本地翻译模型生成译文。长图分块识别，长译文按顺序分条回复。更大的原图可用网页「截图翻译」自动压缩。
- 生图示例 `生图 一只坐在窗边的橘猫`。此命令使用首个已安装的文生图模型和默认尺寸，无需本地问答服务运行。问答服务运行时，也可以用自然语言指定参数，例如 `画一只坐在窗边的橘猫，512×512。`

生图任务会返回任务编号和提交时的排位，结束后通过 QQ 发送结果。网页「本地生图」可通过管理员账号查看 QQ 提交的任务、取消任务或查看生成后的图片。机器人仅处理已绑定 QQ 账号的私聊。

管理员提交的生图任务完成后发送文字和生成图。管理员的本地问答、翻译、语音朗读和转写用时满 30 秒时发送完成通知。共用的下载和小说抓取任务发送任务编号。生图以外的通知仅包含任务类型、编号或耗时。

图片使用 QQ 富媒体接口直接上传，程序将直传限制为 5 MiB。超过上限时仍发送文字，图片可在网页查看。发送失败可通过 QQ 通知状态和 API 日志排查。

### 彩票数据与下一期候选

在已绑定账号与通用助手的私聊中发送以下命令。

- `彩票更新` 抓取大乐透和双色球开奖历史，校验期号、日期及号码后一起写入 SQLite。等待机器人回复更新结果。
- `彩票分析` 显示末期开奖号码和近 100 期分区频次。可指定彩种，例如 `彩票分析 双色球`。
- `彩票预测` 根据已入库末期生成下一期的 5 组候选号码。可指定彩种，例如 `彩票预测 大乐透`。

服务器使用 `lottery/` 中移植自 LotteryAnalysis 的抓取与边际频率模型。大乐透使用滚动 768 期，双色球使用全历史。回复会标明已入库的末期，历史模型候选仅供参考。开奖数据库位于 `~/android-services/data/lottery/lottery.sqlite3`，随服务备份。新安装后可发送 `彩票更新` 初始化，无需启动本地问答服务。

通用助手启动时及之后每 10 分钟检查官方开奖。每个彩种有新一期入库后，向已绑定的 QQ 私聊推送开奖号码、上期留档 5 注的逐注命中数和奖级，以及下一期的 5 注候选。首次启用会推送两个彩种的最新一期。手动和自动预测共用同一期留档，核对只采用当期开奖前的留档。请在 QQ 开放平台开启「允许主动发送」。

## 个人记账

ezBookkeeping 使用 SQLite，在 Termux 中运行官方 ARM64 二进制。先在 `/login/` 以 AndroidServices 管理员登录，再从首页打开「个人记账」，使用 `.local/bookkeeping-login.json` 中的账本账号登录。记账入口要求有效的管理员网页会话，会话到期时可刷新页面重新登录。服务只监听手机回环地址，网页沿用首页的访问限制。

QQ 记账由专用机器人提供。在 `.local/qq_robot.txt` 的助手凭据之后另起一行写 `记账专用`，接着填写专用机器人的 `AppID` 和 `AppSecret`，再部署。运行 `python scripts/manage.py qq-pair --robot bookkeeping --transport ssh`，用自己的 QQ 账号把绑定消息发到专用机器人私聊。查询状态和解绑时，在 `qq-status` 或 `qq-unbind` 后加同样的 `--robot bookkeeping`。

1. 用已绑定的 QQ 账号私聊记账机器人，一次写一笔已完成的人民币收支，例如 `昨天 18:45 在便利店买咖啡，花了 18.50 元`，也可发送一张不超过 5 MiB 的 JPG 或 PNG 小票、付款或收款截图。
2. 核对草稿中的金额、收支方向、交易日期和时间、分类、商户和购买内容。「今天」「昨天」「前天」根据消息的北京时间确定。只识别到日期时，账本用当天中午保存。缺少明确日期时，草稿会标注使用消息日期。本地模型根据账单用途从账本当前可用的同方向子分类中选择。用途不明时使用已有的「其他收入」或「其他支出」。缺少合适的分类时，机器人会提示补充用途或设置分类。
3. 确认前可以直接说「把金额改成 42.50，分类改成餐饮，备注写午餐」。支持修改金额、收支方向、日期、时间、分类、商户和备注，也可以说「清空备注」。发送「分类重新判断」会根据草稿里已有的商户和备注重新选择分类。只有一份待确认草稿时可省略编号。有多份时可说「草稿 <编号> 分类重新判断」或「把草稿 <编号> 的时间改成昨晚七点半」。机器人会用原编号回复更新后的草稿。
4. 发送 `查询草稿` 查看待确认列表，发送 `查询草稿 <编号>` 查看详情。列表较长时按回复提示翻页，例如 `查询草稿 第2页`。
5. 草稿保留 30 分钟。只有一份待确认草稿时，发送 `确认记账` 入账，或发送 `删除草稿` 放弃。有多份时，使用 `确认记账 <编号>` 或 `删除草稿 <编号>`。原有的 `取消记账 <编号>` 也可删除草稿。有小票图片时，确认后可在账本交易详情查看原图。相同图片和草稿的重复提交会返回已有结果。

发送 `指令` 或 `查询指令` 可查看记账操作列表。发送 `帮助` 可查看两个机器人的完整用法。机器人无法从发来的文字识别出账单时，也会附上记账操作列表。

记账机器人在北京时间上午 9 点向已绑定的 QQ 私聊发送昨日的记账日报，每周一发送上周一至周日的周报，每月 1 日发送上个自然月的月报。报告按币种汇总账本中的收支笔数、收入、支出和净额。手机当天恢复运行时会检查当天应发的报告。收到报告需要在记账机器人的设置中开启「允许主动发送」，也可在私聊发送 `通知测试` 检查权限。

文字账单由手机上的 Qwen3.5-2B 直接提取交易字段。图片先用 PP-OCRv6 small 转录。订单规则核实人民币实付金额及支付时间后，程序直接采用核实后的支出字段，Qwen 负责提取商户、用途和分类。订单的「实付合计」可与微信支付或支付宝的金额核对，缺少支付日期时草稿会标注使用发图日期。单笔人民币退款到账截图在核实退款金额和到账时间后生成「退款收入」草稿。其他账单可由 Qwen 从转录原文提取交易字段。OCR 将较大的普通图片等比缩小，把长图和超大图用有重叠的区域分块识别，再按阅读顺序合并。草稿临时保存收到的图片供确认，原始账单文字只在识别时使用。批量账单、待支付单、转账及其他币种可在网页手工录入。

首次配置或恢复 QQ 记账时，在 Termux 安装 `clang`、`cmake` 和 `ninja`，再运行 `bash ~/android-services/device/receipt-ocr.sh fetch` 构建 OCR 并校验模型。OCR 运行器和模型保存在 `data/models/receipt-ocr/`，可用同一条命令重新准备。

首次安装或换机时，将[官方 Linux ARM64 发布包](https://github.com/mayswind/ezbookkeeping/releases/tag/v2.2.0)保存为 `artifacts/ezbookkeeping/ezbookkeeping-v2.2.0-linux-arm64.tar.gz`，运行 `python scripts/install_bookkeeping.py`。安装器通过 LAN SSH 备份、验证安装包、部署服务并配置 QQ 记账账户和常见账单分类。已有账本的数据库、交易图片和头像等文件随常规备份保存，恢复时保留 `data/bookkeeping/`、`config/ezbookkeeping.ini` 和 `config/bookkeeping.json`。

已安装的账本可在 Termux 中运行 `SERVICES_ROOT="$HOME/android-services" node ~/android-services/device/bookkeeping-setup.mjs --add-default-categories` 补齐常见分类。仅补「退款收入」分类时使用 `--add-refund-category`。

## 日常操作

在首页点「服务管理」，管理员可查看运行状态，并启停本地 AI、本地生图、爱丽丝书屋爬虫、文件服务、下载服务、SSH/SFTP 和自动备份。API 和 Nginx 提供管理页面的连接，由终端维护。手机重启和重新部署会应用保存在 `data/service-state/` 的启停设置。

可用内存不足时，会先检查本地 AI 和爬虫的空闲状态，再按此顺序尝试暂停，释放足够内存后结束回收。进行中的对话、抓取、传书和文件传输会继续运行。手机会保留自动暂停状态，使用已停止或暂停的服务时会显示提示，管理员可以从提示里开启服务。

在本机项目目录执行：

```powershell
python scripts/manage.py status --transport ssh
python scripts/manage.py restart --transport ssh
python scripts/manage.py stop --transport ssh
python scripts/manage.py start --transport ssh
python scripts/manage.py deploy --transport ssh
```

`deploy` 会校验传输 SHA256，安装/更新项目文件，创建爬虫虚拟环境及依赖，生成配置，校验 Nginx/SSH，并重启服务；不会清理共享文件、数据库或下载任务。更新存在短暂服务中断。

无线 ADB 端口变化后可临时覆盖：

```powershell
adb devices -l
python scripts/manage.py status --serial 192.0.2.10:新的端口
```

网站的 8080 端口与 ADB 调试端口独立，服务运行不需要电脑保持 ADB 连接。日常维护也可完全使用 SSH 通道：`python scripts/manage.py status --transport ssh`。

Windows OpenSSH 示例：

```powershell
ssh -i .local/id_ed25519 -p 8022 termux-user@192.0.2.10
sftp -i .local/id_ed25519 -P 8022 termux-user@192.0.2.10
```

手机 Termux 里可直接运行：

```bash
bash ~/android-services/device/control.sh status
bash ~/android-services/device/control.sh restart
```

日志位于手机的 `~/android-services/logs/<服务名>/current`。每种服务约 1 MiB 轮转，保留五个轮转文件。

## 首次安装与开机启动

已使用官方 GitHub APK 安装 Termux 0.118.3 和 Termux:Boot 0.8.1，校验了上游 SHA256，两者证书一致。2026-11-20 用户确认完成自启动测试；2026-11-23 复核七个服务已连续运行约 2.6 天，API、爬虫、文件、下载、SSH 与数据库健康检查均通过，Termux 前台服务和 CPU 唤醒锁持续生效。

从新设备开始时，安装同来源的 Termux 与 Termux:Boot，打开 Termux 完成初始化。软件包清单在 `device/packages.sh`：先将脚本放入 Termux 执行，再运行电脑端 `deploy`。`deploy` 本身不安装系统软件包，仅部署项目。

新设备安装或重装时的设置步骤：

1. 解锁手机，在“下载”中打开 `termux-boot.apk` 完成安装，并打开 Termux:Boot 一次，解除 Android 对新装应用的停止状态。
2. 在小米系统为 Termux 与 Termux:Boot 允许自启动、允许后台运行，并将省电策略设为“不限制”。ADB 已给 Termux 加入 Doze 白名单和后台运行允许项，小米自己的省电策略仍需确认。
3. 重启手机并首次解锁，确认在未手动打开 Termux 的情况下首页恢复可访问。

启动脚本已配置在 `~/.termux/boot/20-android-services`。另有 `.bashrc` 备用启动方式：手动打开 Termux 即可恢复服务。运行时会获取 CPU 唤醒锁，服务子进程退出后由 runit 恢复。**Termux 整个应用被系统强停时，子进程管理器无法自行恢复，需要重新打开 Termux。**

## 备份与恢复

```powershell
python scripts/manage.py backup --transport ssh
python scripts/manage.py backup --include-files --transport ssh
python scripts/backup_check.py
```

默认备份包含代码、配置、服务数据库在线快照、爬虫任务库与已导出 TXT、aria2 已保存任务、SSH 授权公钥和主机密钥，并复制到本机 `backups/`，附带 SHA256。`--include-files` 还包含共享文件和下载内容。完整备份在手机暂存时会额外占用文件副本和压缩包空间，大量数据建议使用 SFTP 增量复制。

手机每六小时自动备份一次配置与数据库，保留七份。**自动备份暂存在手机上，不会自动复制到电脑；共享文件不包含在自动备份中。** 重要文件需要定期执行完整电脑备份。备份含有凭据和密钥，与 `.local/` 一样需要妥善保管。

备份验证会在本机 `.local/restore-check-*` 隔离目录解包，验证 SHA256、关键文件和 SQLite `integrity_check`。这是恢复演练，不覆盖正在运行的数据。

原设备恢复步骤：

1. 将选定备份通过 SFTP 放到 Termux 用户目录，在 Termux 执行 `bash ~/android-services/device/control.sh stop`。
2. 将现有 `~/android-services` 改名保留。新建相同目录，把备份解包进去；不带共享文件的备份需要另行恢复 `data/shared/`。
3. 将备份中的 `ssh/authorized_keys` 恢复到 `~/.ssh/authorized_keys`，主机密钥恢复到 `$PREFIX/etc/ssh/`，私钥与授权文件权限设为 `600`。
4. 将本机 `.local/id_ed25519.pub` 上传到项目 `config/admin.pub`，在 Termux 执行 `bash ~/android-services/device/install.sh` 和 `bash ~/android-services/device/start.sh`。
5. 运行健康检查、文件访问与 `python scripts/verify.py`。跨设备恢复还需更新项目路径、SSH 用户名、地址，并重新生成配置。

## 验证

```powershell
node --test api/*.test.mjs
python scripts/verify.py
python scripts/resilience.py
python scripts/backup_check.py
```

已完成：统一登录、API/SQLite、8 MiB 文件上传下载、中文文件名、WebDAV、Range 读取、aria2 下载与暂停续传、暂停任务跨服务重启恢复、API 异常自动恢复、SSH/SFTP、小说爬虫迁移、电脑备份和隔离恢复检查。浏览器检查涵盖桌面/390px 移动布局、爬虫页面登录与任务列表、AriaNg 自动连接、文件列表，截图位于 `artifacts/`。

Termux:Boot 自启动已通过整机重启和局域网健康检查。无线 ADB 调试端口可能变化，管理脚本读取 `.local/deployment.json` 中的 `adbSerial`。未设置时请用 `--serial` 或 `--transport ssh`。

尚需：过夜稳定性以及更大文件的实际场景验证。当前 8 MiB 验证不代表已完成 GB 级传输验收。
