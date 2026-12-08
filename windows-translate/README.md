# Windows 11 离线翻译交接手册

本工具面向 Windows 11 x86_64，在 CPU 上运行 Hy-MT2-1.8B Q4_K_M 文字翻译和 PP-OCRv6 small 截图识别。把整个 `windows-translate` 目录（约 1.5 GiB）复制到目标设备，即可离线使用网页和命令行。Node.js、Python、OCR 依赖、llama.cpp、运行库和两个模型均在 `runtime` 内。目标设备需要能够打开本机网页的默认浏览器。

## 启动和停止

1. 复制或完整解压目录到本地可写目录，例如 `D:\Tools\windows-translate`。保留全部子目录，特别是 `runtime`。
2. 双击 `start.bat`。服务就绪后自动打开默认浏览器，访问 `http://127.0.0.1:8178/`。再次双击会打开同一份服务的网页。
3. 双击 `stop.bat`，或在网页右上角点击「关闭服务」并确认。停止操作会取消进行中的任务、退出推理进程并释放端口。网页标签可手动关闭。

常规运行无需管理员权限。`start.bat --no-browser` 可只启动后台服务。服务启动日志在 `runtime\service.log`。如果端口 8178 已被其他程序占用，可在 PowerShell 通过打包版 Node 显式指定端口：

```powershell
.\runtime\node\node.exe .\translate.mjs start --port 8180
.\runtime\node\node.exe .\translate.mjs stop --port 8180
```

此时手动打开 `http://127.0.0.1:8180/`。用 `web --port 8180` 可在前台运行，按 `Ctrl+C` 退出。启动 BAT 从自身所在目录解析路径，可从其他工作目录调用。

## 网页使用

将鼠标悬停在控件上可查看说明。用 Tab 键聚焦两个设置开关时也会显示说明。

- 直接输入或粘贴文字，选择目标语言并点击「翻译」。截图可上传或从剪贴板粘贴 PNG/JPEG。点击「仅识别」可编辑识别原文后再翻译，也可直接点击「识别并翻译」。
- 通过 `languages` 命令或 `GET /api/options` 可读取目标语言列表。文字提交上限 20,000 个 UTF-16 代码单元，翻译按最多 1,000 个代码单元分段。图片上限 32 MiB、4,000 万像素且任一边不超过 24,000 像素。长图分块识别并按顺序合并。
- 默认勾选「任务结束后卸载模型」。截图任务会先结束 OCR，再加载翻译模型。关闭该开关后，模型首次使用时加载，后续任务可复用。重新勾选会释放空闲模型。取消任务也会结束推理进程。
- 默认勾选「关闭权重重排」。下一次翻译按当前设置启动，已常驻的翻译进程会在切换配置后重新加载。两个开关按浏览器记住选择。
- 每次点击翻译时检查目标设备当前可用物理内存。关闭重排采用 **1,460 MiB** 参考峰值，开启重排采用 **2,190 MiB**。低于阈值时可取消或继续。阈值来自开发机实测，实际耗时和峰值随设备及输入变化。

## 命令行和验收

从工具目录打开 PowerShell，始终使用随包提供的 Node.js：

```powershell
.\runtime\node\node.exe .\translate.mjs languages
.\runtime\node\node.exe .\translate.mjs text --target en "会议上午九点开始。"
.\runtime\node\node.exe .\translate.mjs text --target zh --file .\article.txt
.\runtime\node\node.exe .\translate.mjs image --target zh --json .\screenshot.png
.\runtime\node\node.exe .\translate.mjs image --ocr-only .\screenshot.png
```

文字输入文件使用 UTF-8。命令行默认关闭权重重排，结束后释放使用过的推理进程。`--json` 返回 `source` 和 `text`。验收可翻译上述短句，再用包含一行清晰英文的截图测试识别和翻译。最后停止服务并确认 `8178` 停止监听。后台启动有问题时，先用前台 `web` 模式查看报错。

## Excel 批量翻译

双击 `excel-translate-gui.bat` 打开图形操作窗口。在「翻译配置」中选用内置的「东南亚语言表」（对应 `UIConfig` 工作表）、通用配置或之前保存的自定义配置。选择源文件和工作表，检查原文列、行范围及各目标列的语言和覆盖选项。点击「预览待翻译数量」查看计划，再点击「开始翻译」写入输出文件。点击「保存为配置」可在本机重用当前设置。选中自定义配置后，可点击「删除配置」并确认。每次任务可独立选择输入和输出文件。运行中点击「停止」会在当前单元格结束后保存已完成的译文。

窗口在检测到 Vulkan 运行包和支持的 GPU 时会显示「GPU 加速」。开关默认关闭，勾选后使用同一个 Hy-MT2 模型，运行记录会显示选用的设备。命令行可以用 `--gpu` 开启。应用启动时会检查 GPU 和模型，开始 GPU 任务时会再次检测；如果加载失败，可释放显存后重试或关闭 GPU 加速。

打包时将 llama.cpp `b12859` Windows x64 Vulkan 版放在 `runtime\llama-vulkan`，开发环境可用 `setup.ps1 -WithVulkan` 获取。携带完整运行包即可离线翻译，目标电脑需有支持 Vulkan 的显卡驱动。

`excel-translate.bat` 使用随包的 Python、Node.js 和 Hy-MT2，可离线运行。指定工作表、原文列和一个或多个 `--target 列=语言`，译文写入各自的同行单元格。原文默认读取 A 列，从第 2 行处理到表尾。`--start-row` 和 `--end-row` 都包含指定行。

`LanguagePackage.xlsx` 的 `UIConfig` 表从第 5 行开始存放数据，A 列为键，B 列为简体中文原文，C 至 H 列依次为英语、西班牙语、印尼语、巴西葡萄牙语、繁体中文和泰语。先预览第 5 至 20 行的待翻译数量：

```powershell
.\excel-translate.bat .\LanguagePackage.xlsx --sheet UIConfig --source B --start-row 5 --end-row 20 --target C=en --target D=es --target E=id --target F=pt-BR --target G=zh-Hant --target H=th --dry-run
```

实际运行时移除 `--dry-run`。默认只填目标列的空白格，输出到 `LanguagePackage.translated.xlsx`。下面的命令重新翻译 C 列已有的文本，同时只补齐 E 列的空白：

```powershell
.\excel-translate.bat .\LanguagePackage.xlsx --sheet UIConfig --source B --start-row 5 --end-row 20 --target C=en --target E=id --overwrite-column C --output .\LanguagePackage.review.xlsx
```

- `--overwrite` 可重译所有指定目标列的已有文本。空白或非文本原文会跳过，目标公式、数值和合并单元格受保护。
- 每次成功写入的译文单元格会标为浅蓝色（`#DDEBF7`）。原有字体、边框及对齐设置保留。
- 常见花括号占位符、格式符和标签须在译文中保留。校验失败会在终端报告单元格位置并跳过该格。
- 输出路径须为尚不存在的 `.xlsx` 文件。按 `Ctrl+C` 或遇到推理错误时，已完成的译文仍会写入副本。没有可写译文时不生成文件。批量任务退出后释放模型。

## 给维护此工具的 AI

| 文件或目录 | 用途 |
|---|---|
| `start.bat`、`stop.bat` | 使用随包提供的 Node.js 启停本机网页服务 |
| `translate.mjs` | 命令行、网页静态文件、HTTP 路由及启停控制 |
| `excel-translate.bat`、`excel-translate.py`、`excel-worker.mjs` | Excel 参数、按列填充及复用本地翻译模型 |
| `excel-translate-gui.bat`、`excel-translate-gui.ps1` | Windows 桌面操作窗口和本机翻译配置 |
| `engine.mjs`、`translation-input.mjs` | 运行时路径、单任务串行控制、推理进程生命周期、语言和分段 |
| `ocr.py` | 以标准输入输出交换 JSON，用 Python、RapidOCR 和 ONNX Runtime 识别截图 |
| `index.html`、`app.js`、`style.css` | 纯静态前端，无构建步骤和外部资源 |
| `runtime\node` | Node.js 24.13.0 x64 |
| `runtime\python` | CPython 3.13.13 x64 嵌入版，含隔离的 `site-packages` |
| `runtime\llama` | llama.cpp b12859 Windows x64 CPU 版及所需 DLL |
| `runtime\Hy-MT2-1.8B-Q4_K_M.gguf` | 翻译权重，约 1.13 GB |
| `runtime\python\site-packages\rapidocr\models` | PP-OCRv6 small ONNX 权重，由 RapidOCR 3.10.0 提供 |
| `runtime\ppocrv6_dict.txt` | PP-OCRv6 字典 |

网页服务绑定 `127.0.0.1`。`GET /api/options` 返回语言和输入上限，`GET /api/memory` 返回 `availableBytes` 和两档 `peakBytes`。`POST /api/translate` 接受 `{text, target, repack}`，`POST /api/ocr` 接受原始图片字节，两者返回 `{text}`。`POST /api/unload` 释放空闲模型，`POST /api/shutdown` 关闭整个服务。写操作要求匹配本机网页地址的 `Origin` 和页面会话的 `X-Local-Token`。`X-Keep-Loaded: 1` 可请求模型常驻。`GET /api/service` 用于同一目录的 BAT 识别服务实例并取得关闭令牌。llama-server 另用随机回环端口与令牌。处理截图时，图片会短暂写入 Windows 临时目录并在任务结束后删除。

运行路径相对于脚本文件解析。`WINDOWS_TRANSLATE_HOME` 可覆盖模型与 Python 路径。搬运和验收时保持这个环境变量未设置，即使用 `runtime`。`setup.ps1` 是原仓库联网开发时使用的下载脚本，目标设备直接运行随包程序即可。搬运时应使用实物目录或完整压缩包，源码检出默认不带 `runtime`。

如果报错，先确认系统是 Windows 11 x86_64、目录可读写、`runtime` 完整、端口归属正确，再检查日志和前台报错。CPU 翻译推理默认使用 4 个线程。若首条任务失败，可分别运行 `.\runtime\llama\llama-server.exe --version` 和 `.\runtime\python\python.exe -B -c "import rapidocr, onnxruntime; print(onnxruntime.__version__)"` 检查 DLL 和 Python 模块加载情况。验证 GGUF 的 SHA-256 可用 `Get-FileHash .\runtime\Hy-MT2-1.8B-Q4_K_M.gguf`，预期为 `dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699`。
