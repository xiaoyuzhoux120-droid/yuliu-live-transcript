# 语流 · 进度记录（PROGRESS）

> 这个文件记录“现在做到哪了、什么已验证、什么还没验证”。每次交付更新最上面一节。
> 规则（Jimmy）：改动在独立分支；不改 main、不合并、不部署；不调用付费 API/算力；不提交真实录音、密钥；云端无法验证的标注【未实测】。

## 2026-12-15 第六轮 · 真实翻译/纪要、浏览器内模型下载、手机尺寸 · 同一分支 `fix/deliverable-local-asr`

起点：7375af8（核对过远端，没有新提交）。环境：Linux 4 核 CPU、15 GB 内存、无 GPU；Hugging Face、jsDelivr、ollama.com 被网络策略拦截。

### 测试分三类，标清楚

| 类别 | 用到的东西 |
|---|---|
| 真实模型 | SenseVoice（识别）、Ollama 0.40 + Qwen3-1.7B（翻译/纪要）、Whisper Tiny（浏览器内 WASM 推理） |
| 模拟响应 | 移动端验收里的纪要接口、识别（模拟 SpeechRecognition） |
| 真实硬件 | 没有。麦克风是 Chromium 假设备播放测试音频 |

### 1. 真实 Ollama 翻译与纪要（`npm run test:real-ollama`，18/18）

- 模型来源：Ollama 用 GitHub 官方发布包；模型用 Qwen 官方的 Qwen3-1.7B-GGUF（Q8_0，从 Kaggle `qwen-lm/qwen-3` 下载），`ollama create` 导入。模板按官方 qwen3 写法，支持关闭思考。和 `ollama pull qwen3` 拿到的不是同一份文件，所以这一点没测。
- 链路：页面（真实 CSP、https 来源）→ 语流本机服务 → SenseVoice 识别；翻译和纪要 → 语流本机服务 → Ollama。
- 结果（`docs/evidence/real-ollama-chain.json`）：
  - 中文、中英混合的句子都译成了英文，没有混进思考过程。英文句子在目标语言是英文时按设计跳过，不发请求。
  - 每次翻译请求 1.9–3.0 秒；一句话从出字到出译文 2.8–5.6 秒。
  - 翻译开关：关着时录音期间 0 个翻译请求；录音中途关掉后不再发请求。
  - 纪要：真实生成，有标题、要点和行动项，约 6.5 秒。
  - Ollama 被关时纪要失败，提示“已保留原始转写”。只保存纪要后刷新页面，Ollama 恢复，在历史详情里重试成功（4.2 秒），再刷新也还在。
  - 四种保存选择都按预期：都保存（逐字稿、译文、纪要、原音频）、只保存纪要（没有音频）、只保存原音频（没有逐字稿和纪要）、不保存（历史里没有）。刷新后回放正常。
- 质量：1.7B 的译文能看懂但不够通顺（例如“We today confirm the release plan”）。纪要偶尔加一句原文没有的话（“会议强调了协作与责任”）。会议场景建议用 4B 或更大的模型。
- 测试脚本本身的问题已修：只杀 `ollama serve` 会留下占 3 GB 内存的 llama-server 进程，跑第二次时内存不足。现在整个进程组一起结束。

### 2. 浏览器内模型（`npm run test:real-browser-model`，17/17）

- 模型：用 OpenAI 官方 `tiny.pt` 转成 transformers.js 格式（int8，63 MB）。权重的 SHA-256 与 OpenAI 官方一致，转换步骤在 `scripts/eval/whisper-tiny/README.md`。
- 文件怎么送到浏览器：
  - 拦截 `huggingface.co/.../resolve/main/*` 返回本机文件，URL 和线上一致；
  - 取消和失败恢复用本机限速镜像，目录结构与 HF 相同，支持 Range 请求。
- 真实 Worker + transformers.js 4.3.2 + WASM 推理，全部通过：
  - 下载、进度、写入缓存；
  - 识别：英文 WER 9–23%（tiny 受分段影响有波动），每段约 1.7 秒；
  - 断网刷新后从缓存离线识别，网络请求 0 次；
  - 删除后释放 63.4 MB；
  - 下到 30% 取消：没有半截文件进缓存，之后也不再请求；“继续下载”只下剩下的两个大文件；
  - 连接中途断开：行内显示原因，并给出重试或换下载源；重试后可用。
- 排除一个疑点：日志里大文件每次被请求两次。原因是 transformers.js 先发一个 `Range: bytes=0-0` 的 1 字节探测，Hugging Face 只回 1 字节，所以不会多耗流量。

### 3. 手机尺寸（`npm run test:mobile`，已并入 test:browser，40/40）

- 环境：Chromium 移动端模拟（isMobile + 触屏），尺寸 390×844 和 360×640。不是真机。
- 覆盖：保存对话框、空间不足警告、历史列表、搜索、详情、回放、触屏导出 MD/TXT/SRT 和原音频、改名、失败重试、二次确认删除，以及各种错误提示是否在屏幕内、有没有被遮住。截图在 `docs/evidence/mobile-*.png`。

### 修复（都有复现和回归测试）

1. **刷新后浏览器内模型选择丢失**：设置持久化没有包含本地模型名，刷新后回到默认的 Base。已下载 Tiny 的用户点录音会提示“请先下载”，离线也就用不了。
   - 修法：白名单加入 `localModel`（必须是已知模型 id）和 `localHost`（只允许 HF 或 HF-Mirror）；下载完成时自动保存选择。
   - 测试：单元测试，加上真实断网刷新测试。
2. **下载进度倒退**：先显示“25% · 0.1/0.3 MB”，大文件开始后掉回 1%。另外进度条的 `aria-valuenow` 一直是 0，读屏软件读不到进度。
   - 修法：分母至少取模型的预估大小，进度只增不减。
   - 测试：单元测试，修复前失败、修复后通过。
3. **手机上录音按钮在屏幕外**：390×844 时“开始录音”在第 1052 px，要先往下滑。
   - 修法：≤900 px 时把按钮栏固定在屏幕底部（`overflow:clip` + `min-width:0`）。
   - 中途发现的问题：只加 `overflow:clip` 会把页面撑到 601 px 宽，手机浏览器会把整页缩小。测试现在也检查布局宽度要等于屏幕宽度。
4. **手机上历史抽屉的按钮太小**：“返回列表”只有 15 px 高，导出、改名 32 px。现在 ≤900 px 时按钮和筛选框至少 44 px。

### 验证

- lint 0 错误；typecheck、build 通过。
- `npm test` 160/160（Vitest 62 + node 98）。
- `npm run test:browser` 10 个脚本、134 项全部通过（新增 mobile-ux）。
- `npm run test:e2e` 24/24。
- 真实链路：real-ollama 18/18，real-browser-model 17/17。

### 仍未实测

- 真机麦克风、系统音频、Metal。
- Chrome 真实的“允许访问本地网络”弹窗（测试里是直接授予的）。
- Safari、Firefox，以及真机手机浏览器。
- `ollama pull` 拿到的官方 qwen3 模型，以及 Mac 上的 Ollama 速度。
- 从真实 Hugging Face 或 HF-Mirror 下载（网络被拦截，用的是 URL 相同的本机文件）。

## 2026-12-15 第五轮 · 真实链路补测：中文准确率 + 长录音中断恢复 · 同一分支 `fix/deliverable-local-asr`

起点：3683252（核对过远端：分支和 PR #9 都没有新提交；PR #1–#9 仍开着、未合并，main 未动）。这一轮只做有测量依据的事。

### 做了什么

1. **中文准确率（P0）**：本机识别脚本 `scripts/local-service/sherpa_asr_server.py` 支持 SenseVoice（自动识别模型目录，language 默认 auto，带标点）。没有新增前端后端或新接口，仍走同一个本机服务。
   - 真实链路实测（`docs/evidence/real-asr-chain-sensevoice.json`）：纯中文 CER **4.5%**（whisper-base 同次 18.2%）、中英混说 MER 5.3%、英文 WER 0%，三段全部达标；每段推理 141–260 ms，whisper-base 581–711 ms。
   - 文档把 SenseVoice 写成推荐的免费中文上游（`docs/安装与使用.md` 3.1-B）。
2. **长录音 + 识别服务中途断开（复现到真实问题并修复）**：新增 `tests/e2e/real-long-session.mjs`，用真实 SenseVoice 跑 7.4 分钟，第 180 秒杀掉识别进程 15 秒。
   - 修复前：连续 3 段 502 后页面判定“本地识别连续失败”，第 190 秒自动停止录音，恢复后 0 条字幕，原音频只有 189.7 秒。
   - 修复（`public/transcript.js`）：本机服务模式下“连不上/超时”不再算致命失败，录音和原音频继续，状态栏显示从几点起跳过了几段，恢复后自动接着出字并提示跳过的段可在原音频回听。地址/配置错误仍会停止。
   - 修复后（`docs/evidence/real-long-session.json`）：录满 446 秒；断开期间 4 段失败，恢复后 59 条字幕；保存后刷新 106/106 行；原音频 466.5 秒，可回放到末尾；推理中位数前后半段 194/190 ms，没有随时长变慢；无页面错误、无 CSP 违规。
   - 新增 jsdom 回归用例（不需要模型）：修复前失败、修复后通过。

### 验证（全部实际运行）

- `npm run lint`、`npm run typecheck`、`npm run build`：通过。
- `npm test`：158/158（Vitest 62 + node 96）。
- `npm run test:browser`：9 个脚本全部通过（94 项 PASS，0 FAIL）。
- `npm run test:e2e`：24/24。
- 真实链路：`real-asr-chain`（SenseVoice + whisper-base 对照）、`real-long-session`（修复前 3 项失败 → 修复后 6/6 通过）。

### 其它项的结论

- **HTTPS 页面 → 本机服务**：真实链路测试都从 `https://live-transcript.test`（真实 CSP）访问 127.0.0.1，已通过。Chrome 真实的“允许访问本地网络”弹窗【未实测】。
- **首条字幕延迟**：3.3–5.2 秒，两种模型一样，主要是等一句说完的停顿分段，不在推理。长录音里还看到分段会跨过两句的停顿。这一项只给建议（缩短分段上限、首段提前切），没有改，因为需要真人语音调参。
- **翻译 / 纪要**：云端没有免费的 Ollama 或其它大模型，真实翻译和纪要【未实测】；失败路径（保留逐字稿、可在历史详情重试）已有测试覆盖。
- **浏览器内模型下载**：沙箱连不上 Hugging Face 和镜像，【未实测】。
- **仍需真机**：麦克风、系统音频、Metal、Safari/Firefox、Ollama、Mac 上 SenseVoice 的速度。按 `docs/测试与验收.md` 4.2 的 M1–M13 做。

### 新增 / 修改文件

`scripts/local-service/sherpa_asr_server.py`、`public/transcript.js`、`app/app/transcript.html`（脚本版本号 v10）、`tests/e2e/real-long-session.mjs`、`tests/dom/transcript.test.ts`、`tests/helpers/workspace.ts`、`docs/安装与使用.md`、`docs/测试与验收.md`、`docs/evidence/real-asr-chain-sensevoice.{json,log}`、`docs/evidence/real-long-session.json`。

## 2026-12-14 第四轮 · 模型设置持久化 · 同一分支 `fix/deliverable-local-asr`

起点：81ed2db（核对过远端，之后没有新提交）。只做第三轮列出的低风险项“文本模型设置刷新后丢失”，没有新增模型后端。

### 做了什么

- 新增 `public/settings-store.js`（纯函数，Node 可测）：localStorage 键 `yuliu:settings:v1`，**白名单字段**：
  - 文本模型：provider、接口地址、模型名、运行模式、总结模型；
  - 语音：识别方式、云端服务、语音模型名、本机服务地址、本机模型名。
- **安全边界**（沿用线程 E：密钥只在页面内存）：
  - API Key、token 字段一律不写，调用方误传也会丢弃；
  - 带用户名密码、带认证类查询参数或片段（`api_key`、`access_token`、`X-Amz-Signature`、`sig`…）、URL 里嵌着 `sk-`/`gsk_`/JWT 等形似密钥的接口地址不保存；这种地址本次页面仍可用，并提示刷新后要重填；
  - 本机服务地址只接受 localhost / 127.0.0.1 / [::1]；
  - 形似密钥、过长或含空白的“模型名”不保存。
- **保存与读取**：
  - 保存和读取两端都会过滤；
  - 读到损坏的 JSON、非对象、旧格式或混入密钥的数据时，丢弃无效项、写回清理后的结果，并提示“已忽略 N 项无效或含凭据的已保存设置”；
  - localStorage 不可用（隐私模式、被禁用、已满）时，设置本次仍生效，并明确提示刷新后要重新设置。
- **重试纪要**：
  - 用 Ollama 或自定义这类无 Key 接口时，重开页面后在历史详情可直接重试；
  - 需要 Key 的服务（DeepSeek 等）：重试时不发请求，提示“请重新填写 DeepSeek API Key（为安全起见 Key 不会保存）”，并自动打开设置；
  - 设置弹窗说明改为“接口地址、模型名等非敏感设置会保存在本浏览器；密钥只保存在当前页面内存中”。

### 验证（全部实际运行）

- `node --test tests/settings-store.test.mjs`：7/7。覆盖：
  - 往返保存、读取；
  - 密钥字段不落盘；
  - 9 种带凭据或非法的 URL；
  - 本机地址限制；
  - 形似密钥的模型名；
  - 坏配置迁移；
  - 存储抛错。
- `npm run test:settings`：18/18。真实 Chromium，证据在 `docs/evidence/settings-persist-e2e.json`。覆盖：
  - 无 Key 接口：保存后关掉标签页、重新打开，设置恢复到界面和内存配置，在历史详情直接重试纪要成功，刷新后结果仍在；
  - 重试仍失败：有原因提示，逐字稿保留，可以再次重试；
  - DeepSeek + Key：localStorage 全部键值里都找不到 Key；刷新后 Key 为空，provider 和模型名保留；缺 Key 时重试不发请求，提示并打开设置；重填 Key 后重试成功，请求带 Key 但 Key 仍未落盘；
  - 带 `api_key` 的接口地址：不保存，本次可用，刷新后回到默认值；
  - 坏配置迁移：损坏的 JSON 被清掉、改用默认设置；混入 Key、带账号密码的地址、非本机服务地址的旧数据只保留有效字段并写回；
  - 存储不可用时有提示；
  - 全程无页面错误或 CSP 违规。
- `npm run test:history`：40/40。三种保存组合不变；新增“刷新后文本模型设置仍在”，并去掉了刷新后重填设置这一步，证明刷新后可以直接重试。
- 全量：
  - lint、typecheck、build 通过；
  - `npm test` 156/156（Vitest 60 + node:test 96）；
  - `test:browser` 9 个脚本里 8 个通过；`real-asr-chain` 因没设模型目录跳过，本轮没改识别逻辑，不必重跑；
  - `test:e2e` 24/24。
- 顺带修正测试本身：Playwright 的 `waitForFunction` 不会等返回的 Promise（Promise 本身就是真值），历史测试和设置测试改成自己轮询 IndexedDB。原来那处“重试后纪要已保存”靠后面的第二个等待才碰巧通过。

### 新增 / 修改文件

- 新增 `public/settings-store.js`、`tests/settings-store.test.mjs`、`tests/e2e/settings-persist.mjs`、`docs/evidence/settings-persist-e2e.json`
- 修改：
  - `public/transcript.js`：`restoreSettings`、`persistSettings`，缺 Key 时的重试提示；
  - `app/app/transcript.html`：脚本引用、设置说明；
  - `package.json`：新增 `test:settings`，`test:browser` 加入设置测试；
  - 测试适配：`tests/e2e/history.mjs`、`tests/helpers/workspace.ts`、`tests/browser-smoke.mjs`；
  - 文档：README、`docs/隐私说明.md`、`docs/evidence/history-e2e.json`。

### 仍未实测 / 未做

- 【未实测】真实麦克风、系统音频、Metal；Safari、Firefox 的 localStorage 与 IndexedDB 行为（例如 Safari 7 天清理脚本存储）；真实 Ollama 生成纪要。
- 术语表、本地模型下载源、浏览器内模型选择没有持久化（不在这次范围内）。
- 第三轮的其它建议照旧：中文上游换 Paraformer/SenseVoice、分段切句调参、首条字幕延迟。

## 2026-12-14 第三轮 · 可持久化历史记录 + 系统检查 · 同一分支 `fix/deliverable-local-asr`

### 1. 可持久化历史记录（已实现，已验证）

**存储方案**：IndexedDB 数据库 `yuliu-history`（`public/history-store.js`，无 DOM 依赖）。
- `sessions` 表：一条记录 = 一次会话（标题、时间、时长、场景、逐字稿、纪要状态、保存选择、音频统计）。
- `audio` 表：原音频按 `[会话, 录音段, 分块]` 存 Blob。录音时每 4 秒写一块，**大音频不进 localStorage**。
- 旧版 localStorage 文字记录（`yuliu:sessions:v1`）首次打开自动迁移，迁移成功后删除旧键。
- IndexedDB 打不开（部分隐私模式）时退回本页内存，并在保存对话框和历史里明确写“刷新即丢失”。

**保存流程**：录音结束弹出“保存这次记录？”，**纪要与原音频独立勾选**：只存纪要 / 只存原音频 / 都存 / 都不存（“不保存”需再点一次确认），也可“稍后决定”（记录保留为“待选择”）。对话框写明保存位置（本浏览器 IndexedDB、当前网站专用、不上传）与已用/可用空间。默认只勾选纪要，记住上次选择。

**纪要能力与边界**：沿用现有 `ai-engine.js` 的总结（任意 OpenAI 兼容接口，含本机 Ollama，无需付费服务）。**不把逐字稿冒充纪要**：没连文本模型时记录标“仅逐字稿·未生成纪要”，导出的 Markdown 写“未生成 AI 纪要，以下为逐字稿”；生成失败标“纪要失败·可重试”，保留逐字稿，详情页一键重试；页面关闭时纪要还在生成，重开后标为失败可重试。

**历史列表**：时间、标题、类型标签（纪要 / 原音频 / 纪要+原音频 / 待选择）、时长、搜索（标题、纪要、逐字稿、译文、说话人名，多词同时命中）、类型筛选；详情页可改名、导出 Markdown/TXT/SRT、删除（二次确认，连同音频）、载入工作区继续录音。保存了原音频的记录可回放、下载（WebM；修正了 Chrome 录音无时长导致进度条拖不动的问题）；**没保存原音频的不显示播放器**，写“未保存原音频”。侧栏“最近记录”显示待选择数量。

**边界处理**：
| 情况 | 处理 |
|---|---|
| 录音中刷新 / 崩溃 / 关标签页 | 录音时逐字稿约 1.5 秒、音频每 4 秒写入草稿；重开后提示“发现 N 条中断的录音”，记录为“待选择·录音中断”，可回放中断前的音频再决定保存 |
| 麦克风/共享断开 | 自动停止录音并弹出保存选择（原有断开检测 + 新流程） |
| 存储空间不足 | 写音频失败时提示，录音继续、音频留在内存；保存对话框警告“未完整写入”，提供“先下载原音频”；保存失败时对话框不关闭、说明原因，清理空间后再点保存会重写全部音频 |
| 重复保存 | 保存按钮进行中禁用，记录按会话 id 覆盖写，连点三次只有一条 |
| 迟到的写入 | 写入前同步取快照、按队列串行写；删除后迟到的纪要结果不会把记录复活 |

**测试中发现并修复的真实 bug**：切换会话（如载入历史后点“演示”）时，排队中的自动保存在执行时才读取全局状态，把新会话的 id 写成了一条空的“已保存”记录。改为排队前同步取快照（`takeSnapshot`），`tests/ux/workspace-ux.e2e.mjs` 覆盖。

### 2. 其它功能检查与修复

| 优先级 | 问题（证据） | 影响 | 处理 |
|---|---|---|---|
| P0 已修 | **Whisper 中文输出繁体**：上一轮真实链路 base 中文 CER 严格 54.5% vs 简繁归一 18.2%；中英混合 42.1% vs 5.3% | 用户看到繁体，错字率被放大 30–40 个百分点 | 识别结果默认转简体（opencc-js t2cn，本站托管约 110 KB，首次用到才加载；设置里可关；选 English 时不转）。**真实模型重跑**（`docs/evidence/real-asr-chain-simplified.json`）：页面字幕严格口径 = 简繁归一口径；tiny 中文 63.6%→22.7%，tiny/base 中英混合均 5.3% |
| P1 已修 | **手机端没有“最近记录”入口**（≤900px 时侧栏导航整体隐藏，新浏览器测试点不到按钮） | 手机上无法查看历史 | 窄屏在顶栏显示“最近记录”按钮（含待选择数） |
| P0 未修 | **纯中文准确率仍不达标**：简体化后 tiny 22.7%、base 18.2–27.3%（两次运行，分段不同），目标 ≤15%；Paraformer 同音频 4.5% | 中文会议错字多 | 建议本机服务上游换 Paraformer / SenseVoice（sherpa-onnx 支持），中英混合再评估；需要在 Mac 上实测后定，本轮未改 |
| P1 未修 | **分段切开句子**：JFK 片段在 “Americans / ask not” 处被切开，tiny 识别成 “American S-not” | 句首/句尾丢字 | 建议用现有 `bench:segmentation` 对停顿阈值、最短段长做参数扫描，再加 0.3 s 重叠 |
| P1 未修 | **开麦→首条字幕 3.5–5.9 s**（本轮 base 实测），瓶颈是等停顿分段 + 推理 | 实时感弱 | 建议先出“识别中”占位（已有）+ 段内流式（需换流式模型，较大改动） |
| P1 第四轮已修 | **文本模型设置刷新后丢失**（provider / 接口 / 模型名都在内存里） | 重开页面后在历史里“重试纪要”要先重新填设置 | 建议只把不含密钥的设置（provider、接口、模型名、运行模式）存 localStorage，Key 仍只在内存；涉及之前的安全结论，先给建议 |
| P2 观察 | 长录音：草稿写入随逐字稿增长，5000 段（约 4–5 小时）单次写约 11 ms（2000 段 4.9 ms），异步写入，不卡界面；内存里原音频约 22 MB/小时 | 可接受 | 暂不改；超长会议可改为增量写 |
| — 未实测 | 真实 Ollama 翻译/纪要、真实麦克风/系统音频、Safari/Firefox 的 IndexedDB 配额与 `audio/mp4` 回放、Metal | — | 见下方“未实测” |

### 第三轮新增 / 修改文件

- 新增 `public/history-store.js`、`tests/history-store.test.mjs`（9 项，fake-indexeddb）、`tests/e2e/history.mjs`（39 项浏览器端到端）、`scripts/eval/rescore-simplified.mjs`
- 修改 `public/transcript.js`（历史记录、保存对话框、原音频录制、繁→简）、`app/app/transcript.html`（历史抽屉、保存对话框、繁简开关、手机入口）、`scripts/vendor-local-asr.mjs`（复制 t2cn 转换表）、`.gitignore`、`package.json`（`opencc-js` 移到 dependencies；devDependency `fake-indexeddb` 6.2.9；`test:history`；`test:browser` 加入历史测试）
- 适配新流程的旧测试：`tests/dom/transcript.test.ts`、`tests/helpers/workspace.ts`、`tests/ux/workspace-ux.e2e.mjs`、`tests/browser-smoke.mjs`、`tests/browser/transcript-regression.cjs`、`tests/e2e/browser-recognition.mjs`、`tests/e2e/local-asr.mjs`（本机服务返回繁体，断言字幕为简体）
- 证据：`docs/evidence/history-e2e.json`、`docs/evidence/history-mobile.png`、`docs/evidence/simplified-rescore.json`、`docs/evidence/real-asr-chain-simplified.{json,log}`
- 文档：README、`docs/隐私说明.md`、本文件

### 第三轮验证（全部实际运行）

```bash
npm run lint && npm run typecheck && npm test && npm run build
npm run test:browser          # 含新的 tests/e2e/history.mjs
npm run test:e2e
npm run test:history          # 单独跑历史记录端到端，输出 docs/evidence/history-e2e.json
node scripts/eval/rescore-simplified.mjs --out docs/evidence/simplified-rescore.json
YULIU_SHERPA_MODEL_DIR=/tmp/sherpa-onnx-whisper-tiny,/tmp/sherpa-onnx-whisper-base YULIU_SHERPA_PYTHON=… \
  node tests/e2e/real-asr-chain.mjs --out docs/evidence/real-asr-chain-simplified.json
```

结果：lint（0 警告）/ typecheck / build 通过；`npm test` 149/149（Vitest 60 + node:test 89）；`test:browser` 8 个脚本中 7 个通过（历史记录 39/39），`real-asr-chain` 在全量运行中因未设模型目录跳过、单独带模型运行通过；`test:e2e` 24/24；真实 Whisper tiny/base 链路通过。

历史记录端到端覆盖（真实 Chromium、真实 IndexedDB、真实 MediaRecorder；假麦克风播放仓库内合成音频，识别用模拟 SpeechRecognition，纪要用模拟接口）：三种保存组合 + 不保存；刷新后与关闭后新标签页打开都能恢复；原音频真实播放 1 秒、下载为有效 WebM；导出 Markdown；纪要失败→保存逐字稿→重试成功并持久化；连点三次保存只一条；录音中刷新→中断恢复→回放→保存；模拟存储空间不足→下载→保存失败提示→清理后重试成功；改名、搜索、类型筛选、删除；手机宽度无横向溢出；全程无页面错误或 CSP 违规。

### 未实测 / 未完成

- 【未实测】真实麦克风、真实系统音频/混音录到的原音频；Safari（录 `audio/mp4`）与 Firefox 的回放、IndexedDB 配额与“防止浏览器自动清理”授权；iOS 后台/锁屏时的录音中断；Metal。
- 【未实测】真实 Ollama 生成纪要（测试用的是模拟接口）。
- 录音中刷新时，最后约 1.5 秒的逐字稿、最后不到 4 秒的音频可能丢失（写入间隔）。
- 历史只在当前浏览器；换浏览器/设备不同步，清除网站数据会一并删除（对话框和历史里已写明）。
- “继续录音”产生的多段原音频分开保存和回放（第 1 段、第 2 段），没有拼接成一个文件。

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
