# 语流 · 进度记录（PROGRESS）

> 这个文件记录“现在做到哪了、什么已验证、什么还没验证”。每次交付更新最上面一节。
> 规则（Jimmy）：改动在独立分支；不改 main、不合并、不部署；不调用付费 API/算力；不提交真实录音、密钥；云端无法验证的标注【未实测】。

## 2026-12-14 · 分支 `fix/deliverable-local-asr`（基于 PR #9 `feat/local-asr`）

### 起点（重新核对过，不沿用旧报告）

- GitHub 上最新的本地识别代码是 PR #9（`feat/local-asr` → `integration/v-next`，2026-12-02 后无新提交，未合并）。PR #1–#9 均未合并；`main` 仍是 2026-11-24 的 “Update Site source”。
- GPT 在 Sites 托管仓库里做的版本（本机 Python mlx-whisper + Ollama，`scripts/start-local-translation.command` 等，提交 `4bc6de6`）**不在 GitHub 上**，本分支看不到也没有改它。
- 仓库此前没有 PROGRESS.md，本文件为新建。

### 复现到的问题 → 处理

| # | 问题 | 复现方式 | 处理 |
|---|---|---|---|
| 1 | `YULIU_OLLAMA_MODEL?: unbound variable`（GPT 启动脚本） | 原脚本不在 GitHub，无法原样复现；Linux bash 5.2 同写法不报错。推测为 macOS bash 3.2 把紧跟 `$VAR` 的中文/全角字符当成变量名（**未在 Mac 实测**） | 新的本机服务用 Node 读取并校验全部 `YULIU_*` 配置（空值、空格、`VAR=` 写进值、非法模型名、拼错变量名都会拒绝启动并给中文改法）；shell 包装脚本全部写 `${VAR}`，并加测试扫描仓库所有 `.sh/.command` |
| 2 | Ollama + qwen3 翻译返回空译文（GPT 实测 `finish_reason=length`） | PR #9 的 `reasoningParams("ollama")` 返回 `{}`，不关闭思考 | 按 Ollama 官方 OpenAI 兼容文档发送 `reasoning_effort: "none"`；本机服务转发时也补上 |
| 3 | 本机服务默认地址 `127.0.0.1:8080/v1/audio/transcriptions` 与 whisper.cpp 默认接口 `/inference` 不符；whisper.cpp 默认 `-l en`，“自动识别”时中文被当英文 | 读代码 + whisper.cpp 文档 | 默认改为语流本机服务 `127.0.0.1:18790`，它对 whisper.cpp 自动补 `language=auto`；文档里的直连命令加 `-l auto` |
| 4 | 线上 https 页面连本机服务：CORS 失败与“没启动”无法区分，提示只说“请允许 CORS” | 端到端测试 | 新增诊断：先真实请求 `/health`，失败时查“本地网络访问”权限，再用 `no-cors` 探测区分 CORS 与未启动；结果显示在设置里，并在开麦前检查 |
| 5 | 本机服务模式下服务没开，仍会开麦录音，每段失败弹一次 | 浏览器测试 | 开麦前诊断；连不上时有浏览器内模型就回退，否则不开始录音并说明原因 |
| 6 | 模型下载卡住时无限转圈；失败原因只在 toast 里闪一下；取消无反馈 | 读代码 + 浏览器测试 | 1 分钟无进度自动中止（文件都下完后的载入阶段不计）；失败原因留在模型行内，可一键换下载源重试；取消提示已下文件会保留 |
| 7 | 真实转写链路从未在自动化里跑过真模型 | — | 新增 `tests/e2e/real-asr-chain.mjs`：假麦克风播放测试音频 → 本机服务 → sherpa-onnx Whisper → 字幕，三段音频全部通过 |

### 新增 / 修改文件

- 新增 `scripts/local-service/`：`yuliu-local.mjs`（本机服务）、`config.mjs`（配置校验）、`sherpa_asr_server.py`（轻量识别上游，也用于测试）、`start-yuliu-local.command`、`yuliu-local.env.example`
- 修改 `public/local-asr.js`（诊断、错误分类、下载卡住检测、loopback 请求）、`public/transcript.js`（引擎边界与回退、开麦前诊断、诊断按钮）、`public/local-models-ui.js`（失败恢复）、`public/ai-engine.js`（Ollama 关闭思考、loopback 请求）、`app/app/transcript.html`（默认地址、诊断按钮、脚本版本号）
- 测试：新增 `tests/local-service.test.mjs`、`tests/e2e/real-asr-chain.mjs`、`tests/fixtures/audio/*.wav`；扩充 `tests/local-asr.test.mjs`、`tests/e2e/local-asr.mjs`、`tests/ai-engine.test.mjs`
- 文档：`docs/安装与使用.md`、`docs/排错.md`、`docs/隐私说明.md`、`docs/测试与验收.md`、`docs/evidence/real-asr-chain.{log,json}`；更新 README

### 验证（本次全部实际运行）

```bash
npm ci
npm run lint && npm run typecheck && npm test && npm run build && npm run test:browser && npm run test:e2e
YULIU_SHERPA_MODEL_DIR=… YULIU_SHERPA_PYTHON=… npm run test:real-asr
```

结果：lint / typecheck / build 通过；`npm test` 132/132；`test:browser` 7 个脚本全部通过（含真实模型链路）；`test:e2e` 24/24。详见 [docs/测试与验收.md](docs/测试与验收.md)。

### 仍未解决 / 未实测

- 【未实测】真实麦克风、真实系统音频/混音、Chrome“本地网络访问”真实弹窗、Safari/Firefox/Windows、Apple Metal（GPT 报告过 “No Metal device available”）、浏览器内模型的真实下载与推理、真实 Ollama 翻译。手动步骤见 [docs/测试与验收.md](docs/测试与验收.md) 第 4 节。
- GPT 托管版本（mlx-whisper + Ollama 脚本）仍未进 GitHub，与本分支是两套实现。需要 Jimmy 决定以哪套为准，或把 GPT 的源码推到 GitHub 分支后再对照合并。
- Whisper 自动识别中文常输出繁体（tiny 实测 1/2 段中文为繁体）；简繁转换未实现（候选：opencc-js，约 1 MB）。
- 用 tiny 模型时中文错字较多（“发布计划”→“放不計劃”）：属于模型大小问题，真机建议 base/small。
- 断句在短停顿处可能切开一句话（JFK 片段 “Americans | ask not”）；现有基准不支持调参，未改。
- 依赖：PR #8 时遗留的 zod / tinypool 告警未处理（与本次无关）。

## 之前

- 2026-12-02：PR #9 本地语音模型（浏览器内 Whisper、模型下载管理、本机服务、音频来源 mic/system/mix）、翻译开关、默认中英自动识别。
- 2026-11-24：PR #1–#7 六个线程改动，集成到 `integration/v-next`（PR #8）。报告：项目文件 `final/语流-最终交付报告.md`。
