# 本机模型

在 bridge 服务器这台电脑的显卡上跑开源模型，给 Claude、dimensio、Codex 用。同一时间一张卡只跑一个模型：谁要用就自动加载，换模型时等手上的请求做完再换，没人用一段时间自动卸载。只对服务器主机开放；成员能不能用由主机在「运行方式」里开关。

## 能做什么

- **帮我装好**：空页面只有一个大按钮。点下去依次是体检 → 装引擎 → 下推荐模型 → 加载 → 测速 → 验收 → 勾给 Claude 和 dimensio。每一步有进度；哪一步出错就停在那一步、告诉你怎么修，修好再点一次从那一步接着来；已经有的（引擎、模型）自动跳过。
- **体检**：系统与架构、是不是在 Docker 里、显卡（型号、显存、驱动）、内存、模型目录所在盘的剩余空间与能不能写、到 GitHub / ModelScope / Hugging Face 的速度（直连和走代理各试一次，后面下载挑快的那条）、路由端口、Windows Defender 有没有隔离过引擎文件。每项不过关都带一句「怎么修」。
- **自动装引擎**：从 llama.cpp 官方 GitHub 发布挑适合这台机器的包——N 卡按驱动支持的 CUDA 版本挑 CUDA 版（连同 CUDA 运行库），AMD / Intel 显卡用 Vulkan 版，Mac 用自带 Metal 的版本，都不行用 CPU 版。装完先试运行、看它认不认得显卡，认不得就自动换下一档（CUDA → Vulkan → CPU）并说明原因。下载后核对 sha256。
- **推荐模型**：内置一份推荐清单，按显存档位给一个默认、其余放「更多」，并把上下文等参数收到这张卡放得下。清单里每个文件都在 ModelScope 和 Hugging Face 上核对过文件名、大小、sha256。官方量化优先；发布不满两周、要同意条款、放不下的都不当默认。
- **添加模型**：从 ModelScope / Hugging Face 搜仓库或贴仓库名，按量化列出文件、标出这张卡放不放得下、推荐哪个，自动带上同仓库的识图模块和 MTP 头；也可以扫本机目录里的 `.gguf`、接已经在跑的 Ollama / LM Studio。下载支持断点续传，bridge 重启后接着下，下完核对大小与 sha256。
- **防「没跑对」**：读 GGUF 里的聊天模板和官方仓库的对照，对不上就改用官方模板（量化作者注明是有意修过的保留）；思考档位按模板的写法改好；上下文显式给；加完自动验收（调一次工具、思考开 / 关、长文找暗号、一段中文）。
- **参数自己调到刚好**：第一次用 32k 上下文起，读真实显存，按「剩余 − 1.5 GB」开到放得下的最大一档（32k / 64k / 128k / 192k / 256k），之后发现借了系统内存（速度会掉一半）就降一档。手动改过参数的不再自动改。
- **每天核对一次**：已下载模型的远端文件变了（作者重新上传）会提示；llama.cpp 出了新版会提示。
- **Media Studio 的本机图像模型（0.2.0 起）**：Qwen Image 2.1 也归插件管，和文本模型轮流用一张显卡——Studio 要出图时按需加载，文本模型在回话就等它说完再换；图正在画时不打断，画完再换回去。Studio 以前装好的（例如 `E:\LLM\qwen-image-2.1`）第一次启用时自动登记进来；没装过的在「添加模型 › 图像模型」里一键安装（Windows），别的系统给照着做的说明。图像模型只给 Media Studio 用。
- **已在跑的服务认得出 vLLM / SGLang**：上下文按它报的 `max_model_len`，思考写法按型号名猜（详情里可改）。
- **一个模型多份部署（0.3.0 起）**：模型（一套权重）和引擎分开。每个模型可以有几份部署——用 llama.cpp 还是 Strata、哪档文件、启动参数、实测——同一时间用一份，详情页「部署」一节并排对比、一键换。Strata 能跑的模型多一列「用 Strata 试一下」：先算清要下哪些文件、哪些和现有那份共用（硬链接），再试加载、测速、长文找暗号，留下一份带实测的部署，改不改用由你定。改过的权重（微调版）另起「<文件夹>-Strata」硬链接成 Strata 认的名字、单独一份配置和引擎视图，不和官方那份共用。agent 菜单里的名字是「模型名 · 引擎」。
- **Strata 页（0.3.0 起）**：认出官方发行版 Strata（装在 `%LOCALAPPDATA%\Strata`，端口 8082）和以前从源码装的旧版（`E:\Strata`，端口 8081），两版并存；新部署用哪版、查更新、Strata 自己的模型清单（装好挂到已有模型下）、清它准备出来的文件。旧版上的部署不自动迁。
- **Basalt 引擎（0.4.0 起，NVIDIA Blackwell / RTX 50 系专用）**：与 llama.cpp / Strata 并列的第三种部署引擎（`kind: 'basalt'`，默认端口 8083）。面向 RTX 50 系（`sm_120` + CUDA 13 + Python 3.12+），支持原生 NVFP4、连续批处理（`--max-running`）、`--vision dynamic` 与 DFlash 2 块级投机解码。可在引擎页查新与一键安装（独立 `.venv` 虚拟环境），从 `jesdga/*` 官方清单下载单文件 `.basalt` 并自动试加载测速，也可在「添加模型 › 本机文件」中识别任意本地 `.basalt`（含 Heretic 等社区无审查包）挂到已有模型下或新建为独立模型。
- **Qwen4（0.2.2 起）**：认 Qwen4 的思考档位（模板只收 xhigh / high / low / off，默认 high；agent 发来 medium 按 high、max 按 xhigh，关思考时采样换成官方「不思考」那组）；MTP 层在模型文件里，不用另挂草稿；约 11.5 GB 的 n-gram 表（最后一个分片）用 `-ot per_layer_token_embd=CPU` 留在内存，显存估算与「放不放得下」都把它扣掉。要 llama.cpp b12972 以上。

## 怎么开始

1. 在 bridge 的「设置 › 扩展」里装上并打开「本机模型」。
2. 打开插件页面，点「帮我装好」。第一次会下载引擎（几十到几百 MB）和一个推荐模型（1–20 GB，看显卡），ModelScope 直连一般很快。
3. 装好后，Claude、dimensio 的模型菜单里会出现「本机模型」下的模型。

会手动配置的，用右上角「添加模型」。

## 支持的平台

| 平台 | 引擎包 | 实测 |
|---|---|---|
| Windows x64 + N 卡 | CUDA 13.x / 12.4（按驱动挑） | 实测（RTX 5090，驱动 621.40，b11435 / b12774） |
| Windows x64 + AMD / Intel | Vulkan | **没实测**（只在 N 卡上装过 Vulkan 版、冒烟通过） |
| Windows x64 只有 CPU | CPU | **没实测**整套，安装流程用假包测过 |
| Windows arm64 | CPU / Vulkan / CUDA 13（arm64） | **没实测** |
| Linux x64（Ubuntu 构建）+ N 卡 / AMD / 只有 CPU | CUDA 12.8 / 13.x、Vulkan、CPU | **没实测** |
| Linux arm64 | CPU / Vulkan / CUDA 13 | **没实测** |
| macOS Apple 芯片 | macos-arm64（Metal） | **没实测** |
| macOS Intel | macos-x64（CPU） | **没实测** |
| Docker | 看容器里的系统 | **没实测**；容器里看不到显卡时体检会给出 compose 里要加的几行 |

体检和推荐逻辑用假硬件数据测过（8 GB N 卡、AMD 16 GB、Mac 32 GB、没有显卡、Docker 里）；真机上目前只走过 Windows + RTX 5090。Linux 的官方包是在 Ubuntu 上编的，太老的发行版（glibc 不够新）可能跑不起来。

推荐清单里只有「Qwen3.8 27B」在真机上实测过，而且测的是作者 2026-11-12 重传前的旧文件；其余条目只核对了文件，没有实测。

## 数据放在哪

插件数据目录 `<数据根>/plugin-data/local-models/`：`models.json`（模型登记，`v:2` 起每个模型带 `deploys[]` 与 `active`；`migrations` 记做过的迁移步；升级前的一层结构备份在 `models.v1.json`）、`image-install.json` 与 `logs/install-image.log`（图像模型的安装任务）、`engines.json`（引擎）、`downloads.json`（下载队列）、`quickstart.json`（「帮我装好」进行到哪）、`templates/`（换用的官方聊天模板）、`bin/llama.cpp/<版本>-<后端>/`（插件装的引擎）。卸载插件不删这些。

图像模型的目录（`venv/`、`model/`、`settings.json`、`runtime.key`）和 Studio 共用：插件停用后 Studio 照旧用同一个目录自己起。新装的默认放在 `<数据根>/local-image/qwen-image-2.1`（和 Studio 不带参数时一致；Studio 另配了目录时装到 Studio 那个）。迁移来的图像模型移除时一律不删文件，插件自己装的才能连文件删。

模型文件默认放在：设置里指定的目录；没指定时，以前已有的 `E:\LLM\models`；都没有就放在剩余空间最大的那块盘上的 `LocalModels\`。

## 联网说明

- 体检测速会从 GitHub、ModelScope、Hugging Face、hf-mirror 各读一个公开大文件的开头几 MB（直连、走 bridge 的出站代理各一次）。
- 下载引擎只访问 `api.github.com` 和 GitHub 的发布文件；下载模型只访问 ModelScope / Hugging Face / hf-mirror。
- 不上传任何东西。

## 维护推荐清单

清单在 `data/recommend.json`，由 `node test/live-check.mjs recommend --write` 生成：脚本里写要收哪些仓库的哪些文件，它到两个站上用接口逐个核对，两边一致才收。核对现有清单：`node test/live-check.mjs recommend`。其他手动核对：`github`（llama.cpp 资产命名）、`net`（测速）、`template <gguf>`（模板对照）、`download`（真下一个小文件）。

## 已知限制

- 受限仓库（要在 Hugging Face 上同意条款）现在没有填令牌的地方，不进推荐，也下不了。
- Strata 引擎只在检测到本机装着时出现，不在「帮我装好」里；它只跑自己清单里的几种混合专家模型，文件按大小 / sha256 认（同一个模型的别的量化它不收）。只在 Windows + RTX 5090 上实测过 0.2.28 跑 Qwen4 35B-A3B（256k）；Strata 页里「装 / 更新 Strata」「从清单装」这两条没有在真机上从头走过。
- vLLM / SGLang 这类跑原版精度的引擎插件不负责起，只能接已经在跑的（认得出是谁、上下文多大）。
- 图像模型的 `server.py` 用 bridge 程序目录下 Studio 自带的那份，不在才用插件自带的副本（`lib/engines/qwen-image/`，从 Studio 拷的，协议一致）；安装脚本同理。安装要 Python 3.11 以上（下权重的脚本用了 3.11 才有的 `hashlib.file_digest`）和 git（diffusers 从 GitHub 装）。图像模型的显存只在加载后量一次记下来，没有事先估算。

## 联调用的环境变量（只在测试实例里设）

- `LOCAL_START_SCRIPT` / `STRATA_START_SCRIPT`：迁移读的启动脚本，指到临时目录里造的假结构，别让测试实例登记真的 E:\LLM / E:\Strata。
- 新版 Strata 没有开关挡：测试实例照样认出本机 `%LOCALAPPDATA%\Strata`，在测试实例里点「试一下」会真起它、占显卡（端口 8082），先确认正式服没在用显卡。
- `LM_RECOMMEND_FILE`：换一份推荐清单（格式同 `data/recommend.json`），让「帮我装好」下几 MB 的小模型。
- `LM_LLAMACPP_API`：llama.cpp 发布页的地址（缺省 GitHub 官方），可指到本地假服务。
- `LM_LLAMA_PORT_BASE`：llama-server 从哪个端口起找空端口（缺省 8080）。
- `LM_IMAGE_FAKE`：指 `test/fake-image.mjs`，图像引擎用 node 跑这个假服务代替真的 Python（不碰显卡）；`LM_FAKE_IMAGE_LOAD_MS` / `LM_FAKE_IMAGE_STEP_MS` / `LM_FAKE_IMAGE_PAD_KB` 调它的加载时长、每步时长、回包大小。Studio 那边配 `BRIDGE_LOCAL_IMAGE_HOME` / `BRIDGE_LOCAL_IMAGE_PORT` 指临时目录和空端口（别碰 8190）。
- 测试：`node --test --test-concurrency=1 test/*.test.mjs`；加 `LM_IT=1 BRIDGE_PROGRAM=<bridge 程序目录>` 连真实 bridge 宿主一起跑。
