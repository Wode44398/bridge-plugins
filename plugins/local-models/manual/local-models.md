# 本机模型插件（local-models）

在服务器电脑的显卡上跑开源模型（llama.cpp、Strata、Basalt，或已在跑的 Ollama / LM Studio），以「本机模型」这一个模型服务发布给 Claude、dimensio、Codex。同一时间一张卡只加载一个模型；agent 请求一个没加载的模型时插件自动加载（排队、等在途请求做完再换）。只有服务器主机能管理。

模型和引擎是分开的（0.3.0 起）：一个模型（一套权重）可以有几份**部署**（引擎 + 用哪档文件 + 启动参数 + 实测），同一时间用其中一份。agent 菜单里的名字是「模型名 · 引擎」，如「Qwen4 35B-A3B · Strata」；换部署名字跟着变，老会话照样按模型 id 找到它。

## 用户问「怎么用本机模型 / 帮我装一个」

- 让用户打开 设置 › 扩展 › 本机模型 的页面，点「帮我装好」：体检 → 装 llama.cpp → 下推荐模型 → 加载 → 测速 → 验收 → 勾给 Claude 和 dimensio。中途出错会停在那一步并写明修法，修好后再点一次接着来。
- 想自己挑：页面右上角「添加模型」，几个来源：ModelScope / Hugging Face（搜或贴「作者/仓库」）、本机文件（扫目录或贴 `.gguf` 路径）、Strata 清单（本机装了 Strata 才有；已有的模型装好挂到它下面成为一份新部署）、已在跑的服务（填 `http://…/v1` 地址）、图像模型。
- 模型给哪个 agent 用在模型详情的「给谁用」里勾；默认一个都不勾（「帮我装好」会勾 Claude 和 dimensio）。

## 部署：同一个模型换个引擎跑

- 模型详情最上面「部署」一节：几份部署并排比上下文、生成 / 读入速度、显存、内存、加载时间、硬盘（实测的写实数，没量过的空着）；「改用这份」换、「移除」去掉（只去掉配置和实测，文件留着）。
- 能再加一份的引擎列成虚线一列（估计值）。点「用 Strata 试一下」开一张任务单：先列要下哪些文件、哪些和现有部署共用（硬链接，不重复占硬盘）、Strata 第一次要准备多少文件，调好参数后开始——下缺的文件 → 试加载 → 测速 → 上下文 ≥ 200k 时在长文里找暗号 → 卸载，留下一份「还没在用」的部署和实测，要不要改用由用户定。中途失败会撤掉这份试用部署。
- 改过的权重（Heretic 这类微调版：Strata 按大小认作某一档，但文件名和内容都不是它清单里那份）：在同一层另起「<文件夹名>-Strata」，把文件硬链接成清单里的名字（不另占空间），带自己的名字单独起一份 Strata 配置，引擎视图也准备在那个文件夹里（多占约 24 GB）——不和官方那份共用准备文件，否则会悄悄跑成官方权重。第一次经 `strata install` 装成一份「自定义」（核一遍 sha256 并提示「不是发布的那份、按原样用」，属正常），之后按它的自定义 id 和自己的名字起，不和官方那份共用启动配置。Strata 0.2.28 对自定义版本不开 MTP 草稿层（它按型号名判断能不能开，不认自定义名），插件按官方那份的起法经 `--set` 直接交给引擎（`--mtp <文件旁边的 mtp-rt> --spec 3 --spec-min-p 0.5`；部署的 MTP 设成关就不加），速度和官方那份持平。`POST models/bench { id, dep }` 可单独给某一份部署测速。
- Strata 只认它清单里的模型和文件（按大小 / sha256 认）：Qwen4 35B-A3B 的 UD-Q4_K_M 它不认、UD-Q4_K_XL 认，所以试的时候会补下不同的那一片，相同的几片和 llama.cpp 那份共用。
- Strata 页（引擎区那一行点进去）：本机装了几个版本（以前用源码 setup.py 装的旧版走端口 8081，位置记在 `%APPDATA%\Strata\settings.json` 的 `installs`；官方发行版装在 `%LOCALAPPDATA%\Strata`、端口 8082）、新加的部署用哪个版本、查更新、Strata 自己的模型清单。旧版上的部署**不会自动迁**：「迁到新版」是在新版上各试一份，试好了用户自己改用，旧版留着直到用户删。
- **Basalt 引擎（0.4.0 起，NVIDIA Blackwell / RTX 50 系 `sm_120` 专用）**：原生 NVFP4 量化、连续批处理（`--max-running`，已替代旧 `--batch` / `--slots`）与 DFlash 2 块级投机解码，单文件 `.basalt` v2 内置权重、分词、识图投影与草稿头，不与 GGUF 共用文件。装在 `<数据根>/plugin-data/local-models/bin/basalt/<tag>/`（含独立 `.venv`），默认端口 8083（被占顺延），与 llama.cpp / Strata 共用同一张显卡槽。支持：
  - 引擎页查新、一键安装/升级（`GET engines/basalt`、`POST engines/basalt/check|install|select`）与多版本并存；
  - 从内置官方清单（`jesdga/*`，Hugging Face）下载 `.basalt` 并自动试加载、测速、长文找暗号（`POST basalt/install`）；
  - 在「添加模型 › 本机文件」中识别任意本地 `.basalt` 文件（含 Heretic 等社区无审查包），新建为独立模型或挂到已有模型下作为一份新部署（`POST basalt/probe`、`POST basalt/add-local`）；插件不自动给无审查模型推荐官方审查包。
  - 思考参数由插件自动适配：将 `chat_template_kwargs.preserve_thinking` 映射为 `preserve_reasoning`，同步写顶层 `reasoning_effort`（关=`none`），流式补 `include_usage: true`；`/health` 加载期间返回 HTTP 200 + `loaded: false, percent: N`，插件按 `loaded === true` 判就绪并实时汇报百分比。
- 部署可以用 `模型id@部署id` 单独指名（如 `qwen3.8-flash-next@nvfp4`、`qwen4-35b-a3b@basalt`）；只写模型 id 就用它在用的那份。

## 看状态

- `plugins.status { id: 'local-models' }`：状态块里有在跑哪个模型、路由地址、今天请求数；`logs:'plugin'` 看插件日志（下载、装引擎、加载失败都会记）。
- 数据目录 `<数据根>/plugin-data/local-models/`（主机上能读文件的话）：
  - `models.json` 模型登记（`v:2`）。每个模型一条：模型层的名字、去向、思考写法，加 `deploys[]`（每份的 `kind` / `engine` / `build` / `files` / `launch` / `strata` 与它自己的 `meta`：`bench` 测速、`calib` 加载后量到的真实显存、`accepted` 验收、`autotune` 自动调过的上下文）和 `active`（在用哪份）；`trial: true` 是正在试的那份。模型层 `meta` 里有 `template`（模板对照结论）、`source.remoteChanged`（作者重新上传过文件）。升到 0.3.0 时旧的一层结构备份在 `models.v1.json`，旧 id（如 `strata-flash-iq3s`）记成新模型的别名。
  - 后台任务（试部署、装 Strata、从清单装）的进度在 `GET jobs`，同一时间只跑一个。
  - `engines.json` 引擎；`downloads.json` 下载队列（`state`：queued / running / verifying / done / error / canceled，出错看 `error`）；`quickstart.json` 「帮我装好」进行到哪一步、错在哪（`error.step / text / fix`）。
  - `logs/engine-<模型 id>.log` 引擎自己的输出（加载失败先看最后几十行）。

## 帮用户排查

| 现象 | 先看什么 | 常见原因与修法 |
|---|---|---|
| agent 报「本机模型路由连不上」 | 插件开着没有、状态块里的路由地址 | 插件没开或路由端口被占（会自动顺延，看状态块里的实际端口） |
| 报 `local_model_busy` | 状态块 | 卡上在跑别的模型且「自动切换」关着。到页面切换，或在运行方式里打开自动切换 |
| 报 `local_model_not_loaded` | — | 「按需加载」关着。手动加载，或打开按需加载 |
| 报 `local_model_unavailable`「缺文件」 | 模型卡片的缺失列表 | 文件被移走 / 还在下载 / 识图模块或 MTP 头没下。重新下或在卡片里关掉对应功能 |
| 加载失败 | `logs/engine-<id>.log` 末尾 | 显存不够（`out of memory`）：调小上下文、KV 改 q4_0、关识图 / MTP；`unknown model architecture`：llama.cpp 太旧，到「引擎」里升级；缺 DLL：CUDA 包没装全，重装引擎 |
| 生成速度突然掉一半 | 页面显存条的「借了系统内存」 | 显存溢出到系统内存（Windows 会静默这么做）。插件发现后会自动降一档上下文；或关掉别的吃显存的程序 |
| 回答是空的 / 一直重复 | `meta.accepted` 的「中文写作」「思考」两题 | 采样或模板不对：在卡片里「重新验收」；看 `meta.template.note`，必要时让插件改用官方模板 |
| 思考关不掉 / 开不了 | `meta.accepted` 的「关掉思考」「打开思考」 | 模型登记的思考写法（`thinking.template`）和模板不配。gpt-oss 这类本来就关不掉 |
| 下载很慢或失败 | 体检的网络两项、`downloads.json` 的 `error` | ModelScope 一般直连最快；Hugging Face 多半要代理；「要先同意条款」的受限仓库现在下不了 |
| 装引擎失败 | 体检的显卡、杀毒软件两项；安装提示里的退档原因 | 驱动太旧（升级到 580 以上再装 CUDA 版）；Defender 隔离了 exe（到保护历史记录里还原并把数据目录加排除）；连不上 GitHub（配代理） |
| 「用 Strata 试一下」失败 | 任务单里出错那一步；`logs/engine-<id>.log` 末尾（新版 Strata 的 JSON 结果在最后一行） | 文件不在 Strata 清单里（换清单里的那档）；8082 被占；第一次准备文件时硬盘空间不够（看任务单里的「准备文件」大小） |

体检里每项都有 `fix`（一句人话的修法），排查时先让用户在页面上「重新体检」，把不过关的那几项和修法念给他。

## 页面接口（给页面用，只给服务器主机；agent 一般不直接调）

都在 `/api/plugin/local-models/` 下：`GET doctor`（`?quick=1` 跳过测速）、`GET recommend`、`GET sources/search?hub=ms|hf&q=`、`GET sources/repo?hub=&repo=`、`POST downloads/start|cancel|retry|finish`、`GET downloads`、`GET local/scan`、`POST local/probe|dirs`、`POST engines/llamacpp/check|install`、`GET quickstart`、`POST quickstart/start|cancel`、`POST models/accept`、`POST models/template`；部署与 Strata：`POST deploys/switch|remove|try`、`GET jobs`、`POST jobs/cancel`、`GET engines/strata`、`POST engines/strata/check|install|select|clean|migrate`、`GET strata/plan`、`POST strata/install`；Basalt：`GET engines/basalt`、`POST engines/basalt/check|install|select`、`POST basalt/install|probe|add-local`；运行时的（加载、卸载、改参数、去向、测速、显存估算）见同一前缀下的 `state`、`load`、`models/*`、`estimate`。图像模型的安装与登记：`GET image/install`、`POST image/install|image/install/cancel|image/register`。

图像模型（Qwen Image 2.1）给 Media Studio 用：插件另发布一个「本机模型 · 图像」服务接管 Studio 的本机图像模型，Studio 经插件路由的 `/image/qwen-image-2.1-local/health|generate` 出图，按需加载、和文本模型排队换显卡都归插件。插件没开时 Studio 照旧自己起同一个目录里的服务。

## 几个事实（回答用户时别说错）

- 只有 llama.cpp 模型才走「装引擎 / 推荐 / 模板对照」这套；Strata 只在本机装着时出现；已在跑的服务插件不管加载。
- Strata 跑的是它清单里那几种混合专家模型（Qwen4 35B-A3B、Qwen3.8 Flash-Next 125B、Qwen3.6 35B-A3B 等）：专家放内存、显卡当缓存。稠密模型（如 Qwen3.8 27B）它不跑，「部署」里会直说。
- 推荐清单里的文件都核对过 sha256；只有 Qwen3.8 27B 在真机（RTX 5090）上实测过，其余没实测。非 Windows + N 卡的平台都没实测。
- 自动调参只在用户没手动改过参数时生效；改过（`userTuned`）就不再动。
- 每天核对一次远端文件和 llama.cpp 新版，变了只提示，不自动下。
- 图像模型和文本模型共用一张卡、同一时间只跑一个：用户说「Studio 出图要等很久」多半是在等文本模型手上的请求做完再换（状态里 `queue` 有记录），或者图正在加载（约一两分钟）；正在画的图不会被打断，手动「现在就换」也只能等这张画完。
- 图像模型的去向固定是 Media Studio，不能勾给 Claude / dimensio / Codex；它不出现在聊天模型菜单里。
