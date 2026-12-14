# 语流 · 进度记录（PROGRESS）

> 这个文件记录“现在做到哪了、什么已验证、什么还没验证”。每次交付更新最上面一节。
> 规则（Jimmy）：改动在独立分支；不改 main、不合并、不部署；不调用付费 API/算力；不提交真实录音、密钥；云端无法验证的标注【未实测】。

## 2026-12-14 第二轮验收 · 同一分支 `fix/deliverable-local-asr`

第一轮里有几条结论证据不足，本轮逐条核实。详细数据和原始记录见 [docs/测试与验收.md](docs/测试与验收.md)。

| # | Jimmy 提的问题 | 核实结果 | 处理 / 证据 |
|---|---|---|---|
| 1 | `fetchWithTimeout` 拿到响应头就清掉计时器，读响应体不受超时约束 | **确认是真问题**。用只发响应头、永不结束响应体的模拟上游复现：设 1 s 超时，网关不返回，客户端 5 s 后自行放弃，上游连接 1→2 个一直不释放 | 改为 `fetchUpstream`：计时器覆盖到响应体读完；浏览器断开时中止上游请求（返回 499 `client_closed`）。修复后约 1.0 s 返回 502 `upstream_timeout`，上游连接回到 0。新增 3 个回归测试，在旧代码上 3 个都失败，修复后通过 |
| 2 | “链路通过”不等于“准确” | **确认**。新增固定参考转录 `tests/fixtures/audio/references.json` 和 `scripts/eval/asr-metrics.mjs`（英文 WER、中文 CER、中英混合 MER；NFKC、小写、去标点；严格口径和简繁归一口径分开算） | 链路可用性、准确率、延迟分三块报告。可用性：3 个模型 × 3 段全部通过。准确率：英文和混合句（简繁归一后）达标；**纯中文句 tiny/base/small 全部不达标**（CER 22.7% / 18.2% / 36.4%，目标 ≤ 15%）。同一段音频用 Paraformer 中文模型 CER 4.5%，说明音频没问题，是 Whisper 中文弱 |
| 3 | “直连 609 ms、经网关 546 ms 所以无影响”数据不足 | **第一轮结论不成立**（单次中位数，无预热，未交替，把推理波动当成网关差异） | `scripts/bench/local-service-overhead.mjs`：预热 3 次，同一音频 AB/BA 交替 20 轮，原始数据在 `docs/evidence/local-service-overhead.json`。非推理部分直连 11.4 ms、经网关 16.0 ms，配对差中位数 **+4.7 ms**（1.5–10.3）；总耗时配对差 +10.9 ms，但标准差 43.6 ms，被推理波动淹没。结论：网关约多 5 ms，可忽略，不需要优化 |
| 3b | 推理、分段等待、最终字幕延迟要分开 | 已分开 | tiny 中文：推理 447 ms、最后一段等待 284 ms、说完到最后一条字幕 783 ms、首条字幕 5.4 s（受 5 s 分段影响）。small 中文：推理 2984 ms、最终字幕 3317 ms。瓶颈是推理 |
| 4 | 原 Python/Ollama 脚本不在仓库，不能说修好 | **同意，原始报错未修复、未复现** | 报告里保留这条限制；新入口 `npm run local:service` / `scripts/local-service/start-yuliu-local.command` 不依赖那个脚本；Mac 待验证清单 M1–M13 在 [docs/测试与验收.md](docs/测试与验收.md) 4.2 节 |

### 第二轮新增 / 修改文件

- 修改 `scripts/local-service/yuliu-local.mjs`（`fetchUpstream`、客户端断开即中止上游、透传 `inference_ms`）
- 新增 `scripts/eval/asr-metrics.mjs`、`scripts/bench/local-service-overhead.mjs`、`tests/asr-metrics.test.mjs`、`tests/fixtures/audio/references.json`
- 修改 `tests/local-service.test.mjs`（+3 回归测试）、`tests/e2e/real-asr-chain.mjs`（多模型、三类报告、时间打点）、`tests/fixtures/audio/en-jfk.wav`（前后补静音，让最后一段由停顿切出）
- 证据：`docs/evidence/real-asr-chain.{json,log}`（重新生成）、`docs/evidence/local-service-overhead.{json,log}`
- 文档：`docs/测试与验收.md`（重写）、`docs/排错.md`、本文件
- 依赖：devDependency `opencc-js` 1.4.2（只用于测试打分，不进前端）

### 第二轮验证命令

```bash
node --test tests/local-service.test.mjs tests/asr-metrics.test.mjs
YULIU_SHERPA_MODEL_DIR=/path/whisper-tiny,/path/whisper-base,/path/whisper-small \
YULIU_SHERPA_PYTHON=/path/venv/bin/python \
  node tests/e2e/real-asr-chain.mjs --out docs/evidence/real-asr-chain.json
YULIU_SHERPA_MODEL_DIR=/path/whisper-tiny YULIU_SHERPA_PYTHON=… npm run bench:local-service
```

全量回归结果（第二轮改动后实际运行）：lint（0 警告）/ typecheck / build 通过；`npm test` 140/140（Vitest 60 + node:test 80）；`test:browser` 7 个脚本全部通过（含 tiny 真实模型链路）；`test:e2e` 24/24。

### 第二轮新增的未解决问题

- **Whisper 中文准确率不达标**（tiny/base/small 简繁归一后 CER 18–36%）。建议真机试 Paraformer / SenseVoice 一类中文模型作为中文上游，或至少用 large-v3-turbo 实测后再定。本轮未改，因为没有在 Mac 上测过的替代方案。
- **繁体输出**：严格口径比简繁归一多错 30–40 个百分点，用户看到的就是繁体。简繁转换未做。
- **分段切开句子**：JFK 片段在 “Americans | ask not” 处被切开，tiny/base 因此 WER 9.1%，整段识别为 0。
- 测试机是 Linux 4 核 CPU 无 GPU，延迟数字不能代表 Mac Metal。【未实测】Mac 上的真实延迟。

## 2026-12-14 第一轮 · 分支 `fix/deliverable-local-asr`（基于 PR #9 `feat/local-asr`）

### 起点（重新核对过，不沿用旧报告）

- GitHub 上最新的本地识别代码是 PR #9（`feat/local-asr` → `integration/v-next`，2026-12-02 后无新提交，未合并）。PR #1–#9 均未合并；`main` 仍是 2026-11-24 的 “Update Site source”。
- GPT 在 Sites 托管仓库里做的版本（本机 Python mlx-whisper + Ollama，`scripts/start-local-translation.command` 等，提交 `4bc6de6`）**不在 GitHub 上**，本分支看不到也没有改它。
- 仓库此前没有 PROGRESS.md，本文件为新建。

### 复现到的问题 → 处理

| # | 问题 | 复现方式 | 处理 |
|---|---|---|---|
| 1 | `YULIU_OLLAMA_MODEL?: unbound variable`（GPT 启动脚本） | 原脚本不在 GitHub，无法原样复现；Linux bash 5.2 同写法不报错。推测为 macOS bash 3.2 把紧跟 `$VAR` 的中文/全角字符当成变量名（**未在 Mac 实测**）。**原始报错没有修好，也没有复现**，只是提供了不依赖那个脚本的新入口 | 新的本机服务用 Node 读取并校验全部 `YULIU_*` 配置（空值、空格、`VAR=` 写进值、非法模型名、拼错变量名都会拒绝启动并给中文改法）；shell 包装脚本全部写 `${VAR}`，并加测试扫描仓库所有 `.sh/.command` |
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
- Whisper 自动识别中文常输出繁体；简繁转换未实现（候选：opencc-js）。第二轮实测见上一节。
- Whisper 中文错字较多，第二轮实测 base/small 也不达标（见上一节），不只是模型大小问题。
- 断句在短停顿处可能切开一句话（JFK 片段 “Americans | ask not”）；现有基准不支持调参，未改。
- 依赖：PR #8 时遗留的 zod / tinypool 告警未处理（与本次无关）。

## 之前

- 2026-12-02：PR #9 本地语音模型（浏览器内 Whisper、模型下载管理、本机服务、音频来源 mic/system/mix）、翻译开关、默认中英自动识别。
- 2026-11-24：PR #1–#7 六个线程改动，集成到 `integration/v-next`（PR #8）。报告：项目文件 `final/语流-最终交付报告.md`。
