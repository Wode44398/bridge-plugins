# 本机模型插件（local-models）

在服务器电脑的显卡上跑开源模型（llama.cpp、Strata，或已在跑的 Ollama / LM Studio），以「本机模型」这一个模型服务发布给 Claude、dimensio、Codex。同一时间一张卡只加载一个模型；agent 请求一个没加载的模型时插件自动加载（排队、等在途请求做完再换）。只有服务器主机能管理。

## 用户问「怎么用本机模型 / 帮我装一个」

- 让用户打开 设置 › 扩展 › 本机模型 的页面，点「帮我装好」：体检 → 装 llama.cpp → 下推荐模型 → 加载 → 测速 → 验收 → 勾给 Claude 和 dimensio。中途出错会停在那一步并写明修法，修好后再点一次接着来。
- 想自己挑：页面右上角「添加模型」，四个来源：ModelScope / Hugging Face（搜或贴「作者/仓库」）、本机文件（扫目录或贴 `.gguf` 路径）、Strata 打包、已在跑的服务（填 `http://…/v1` 地址）。
- 模型给哪个 agent 用在模型卡片的「去向」里勾；默认一个都不勾（「帮我装好」会勾 Claude 和 dimensio）。

## 看状态

- `plugins.status { id: 'local-models' }`：状态块里有在跑哪个模型、路由地址、今天请求数；`logs:'plugin'` 看插件日志（下载、装引擎、加载失败都会记）。
- 数据目录 `<数据根>/plugin-data/local-models/`（主机上能读文件的话）：
  - `models.json` 模型登记。每个模型的 `meta.accepted`（验收结果）、`meta.template`（模板对照结论）、`meta.calib`（加载后量到的真实显存）、`meta.source.remoteChanged`（作者重新上传过文件）、`meta.autotune`（自动调过的上下文）。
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

体检里每项都有 `fix`（一句人话的修法），排查时先让用户在页面上「重新体检」，把不过关的那几项和修法念给他。

## 页面接口（给页面用，只给服务器主机；agent 一般不直接调）

都在 `/api/plugin/local-models/` 下：`GET doctor`（`?quick=1` 跳过测速）、`GET recommend`、`GET sources/search?hub=ms|hf&q=`、`GET sources/repo?hub=&repo=`、`POST downloads/start|cancel|retry|finish`、`GET downloads`、`GET local/scan`、`POST local/probe|dirs`、`POST engines/llamacpp/check|install`、`GET quickstart`、`POST quickstart/start|cancel`、`POST models/accept`、`POST models/template`；运行时的（加载、卸载、改参数、去向、测速、显存估算）见同一前缀下的 `state`、`load`、`models/*`、`estimate`。图像模型的安装与登记：`GET image/install`、`POST image/install|image/install/cancel|image/register`。

图像模型（Qwen Image 2.1）给 Media Studio 用：插件另发布一个「本机模型 · 图像」服务接管 Studio 的本机图像模型，Studio 经插件路由的 `/image/qwen-image-2.1-local/health|generate` 出图，按需加载、和文本模型排队换显卡都归插件。插件没开时 Studio 照旧自己起同一个目录里的服务。

## 几个事实（回答用户时别说错）

- 只有 llama.cpp 模型才走「装引擎 / 推荐 / 模板对照」这套；Strata 只在本机装着时出现；已在跑的服务插件不管加载。
- 推荐清单里的文件都核对过 sha256；只有 Qwen3.8 27B 在真机（RTX 5090）上实测过，其余没实测。非 Windows + N 卡的平台都没实测。
- 自动调参只在用户没手动改过参数时生效；改过（`userTuned`）就不再动。
- 每天核对一次远端文件和 llama.cpp 新版，变了只提示，不自动下。
- 图像模型和文本模型共用一张卡、同一时间只跑一个：用户说「Studio 出图要等很久」多半是在等文本模型手上的请求做完再换（状态里 `queue` 有记录），或者图正在加载（约一两分钟）；正在画的图不会被打断，手动「现在就换」也只能等这张画完。
- 图像模型的去向固定是 Media Studio，不能勾给 Claude / dimensio / Codex；它不出现在聊天模型菜单里。
