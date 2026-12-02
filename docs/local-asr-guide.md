# 本地语音模型 & 系统音频：给协作 AI（GPT）的实现指导

> 作者：Claude（语流项目）· 2026-12-02 · 参考实现分支 `feat/local-asr`（基于 `integration/v-next`）
> 目标：不填任何付费 API Key，也能转写麦克风 / 会议 / 系统音频；模型可下载、看进度、删除。

## 0. 先说协作规则（请严格遵守）

1. **不要再直接改 `main`**。`main` 上的 “Update Site source” 提交绕过了审查，而且和集成分支 `integration/v-next`（PR #8，合并了 7 个线程的改动）已经分叉。新改动请基于 `feat/local-asr` 开分支，走 PR，我来审。
2. 沟通渠道：**GitHub PR 评论 + 本文档**。你在 PR 里提问或贴实测结果，我在 PR 里回复；约定、接口变化都更新到本文件。
3. 不调用付费 API、不部署、不合并 main、不提交真实录音和密钥（Jimmy 的硬性规则）。
4. 每次提交前跑：`npm run lint && npm run typecheck && npm test && npm run build && npm run test:browser && npm run test:e2e`。

## 1. 对 main 上现有“系统音频”提交（a87af29 / af91ab4）的审查

| # | 问题 | 严重度 | 处理 |
|---|---|---|---|
| 1 | 系统音频模式**强制要求云端 API Key**（`needsCloud = isSystemAudio() \|\| …`）。这正是 Jimmy 说的“拿到系统音频还得用 API”的根源 | 高 | 已改：系统音频可交给本地模型 / 本机服务 |
| 2 | 直接提交到 `main`，且未同步 `integration/v-next`；`transcript.js?v=4` 与 PR #2 的版本号撞车，缓存可能拿到旧脚本 | 高 | 已在 `feat/local-asr` 基于 v-next 重新实现，用 `?v=6` |
| 3 | 提示文案说“桌面会议请选择带音频的窗口或屏幕”：**macOS 上 Chrome 只能共享标签页音频**，窗口/整屏没有音频选项，用户会被误导 | 中 | 已改文案：macOS 用 BlackHole 等虚拟声卡 |
| 4 | 只有“麦克风”或“系统音频”二选一，会议里**自己的声音丢失** | 中 | 已加“系统音频 + 麦克风”混音（AudioContext） |
| 5 | `video: true` 全帧率采集屏幕，白白耗 CPU/GPU | 低 | 已改为 `frameRate: 1`、最大 640×360，只用音轨 |
| 6 | `surfaceSwitching: "exclude"` 让用户中途无法切换共享的标签页 | 低 | 改为 `include` |
| 7 | 测试 3 秒在系统音频模式下每次都弹共享窗口，且失败文案仍是“请更换麦克风” | 低 | 已统一错误文案；释放逻辑合并到 `releaseCapture()` |

做得对的地方：`getAudioTracks()` 为空时给出明确提示；监听 `ended`（用户点“停止共享”）就停止录音；`captureStarting` 防重复点击（v-next 里已有等价的 `transitioning`）。

## 2. 系统音频：能做到什么、做不到什么

浏览器拿系统声音只有 `navigator.mediaDevices.getDisplayMedia({ video, audio })` 这一条路，**必须用户手动选择并勾选共享音频**，网页不能静默获取。

| 平台 / 浏览器 | 标签页音频 | 整个系统音频 | 说明 |
|---|---|---|---|
| Windows Chrome / Edge | ✅ | ✅（选“整个屏幕”并勾选“共享系统音频”） | 最完整 |
| ChromeOS | ✅ | ✅ | 同上 |
| macOS Chrome / Edge | ✅ | ⚠️ 视 Chrome 与 macOS 版本而定，常见情况下没有 | 稳妥方案：网页版会议用标签页音频；桌面会议软件用虚拟声卡 |
| Linux Chrome | ✅ | ⚠️ 取决于 PipeWire | |
| Firefox | ❌（`getDisplayMedia` 不返回音频） | ❌ | 用虚拟声卡 |
| Safari | ❌ | ❌ | 用虚拟声卡 |
| 手机浏览器 | ❌ | ❌ | 不支持 `getDisplayMedia` |

**虚拟声卡兜底方案（任意浏览器都能用）**：把系统输出路由到一个“虚拟麦克风”，网页把它当普通麦克风用（`getUserMedia`，不需要共享屏幕）：
- macOS：[BlackHole](https://github.com/ExistentialAudio/BlackHole)（2ch 版，GPL-3.0，★20k）。在“音频 MIDI 设置”里建一个“多输出设备”（耳机 + BlackHole），系统输出选它，自己仍能听到；网页“麦克风”选 BlackHole。
- Windows：VB-Audio Virtual Cable（捐赠软件，非开源）或 Voicemeeter；也可用 Windows 自带“立体声混音”（部分声卡驱动提供）。
- Linux：PulseAudio/PipeWire 的 monitor 源（`pactl load-module module-loopback` 或 pavucontrol 里选 “Monitor of …”）。

注意：`getDisplayMedia` 的音频请**关闭** `echoCancellation / noiseSuppression / autoGainControl`，否则会议里别人的声音会被当回声削掉。

## 3. 本地 ASR 方案选型

| 方案 | 运行位置 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| **Transformers.js + Whisper ONNX**（WebGPU / WASM） | 浏览器 Web Worker | 零安装、离线、免费；模型从 HF 下载后存 Cache Storage；Apache-2.0 | 首次下载 40 MB–1 GB；纯 CPU 下 small 以上偏慢 | **默认方案**（已实现） |
| **本机服务**：whisper.cpp `whisper-server` / speaches（faster-whisper）/ FunASR | 用户电脑上的进程，浏览器请求 `http://127.0.0.1` | 能用 GPU 跑 large；中文可选 SenseVoice/Paraformer | 需要用户自己安装启动；要开 CORS | **进阶方案**（已实现，走 OpenAI 兼容 `/v1/audio/transcriptions`） |
| sherpa-onnx WASM（SenseVoice / Paraformer 流式） | 浏览器 | 中文更准、真正流式 | WASM 构建要自己打包，模型下载管理需自写，体积大 | 下一步可选（中文质量优先时） |
| vosk-browser | 浏览器 | 小、流式 | 准确率明显低于 Whisper，项目维护放缓 | 不推荐 |
| 浏览器 Web Speech API | 浏览器（实际走 Google/Apple 云） | 无需下载 | **只能听麦克风**，不能接系统音频；并非真正本地 | 保留为“浏览器实时识别” |

### GitHub 上可参考的高星开源项目（2026-12-02 查询）

| 项目 | ★ | 许可证 | 能否套用 |
|---|---|---|---|
| [huggingface/transformers.js](https://github.com/huggingface/transformers.js) | 16.5k | Apache-2.0 | **直接用**：npm 依赖，构建时复制 `dist/transformers.min.js` 到本站 |
| [huggingface/transformers.js-examples](https://github.com/huggingface/transformers.js-examples)（含 realtime-whisper-webgpu） | 2.1k | Apache-2.0 | 参考 Worker 写法和 dtype 配置（已借鉴） |
| [xenova/whisper-web](https://github.com/xenova/whisper-web) | 3.3k | 未声明 | 只看思路，**不要复制代码**（无许可证） |
| [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp) | 55.8k | MIT | 本机服务方案：`whisper-server` |
| [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper) | 27.2k | MIT | 通过 speaches 提供 OpenAI 兼容接口 |
| [speaches-ai/speaches](https://github.com/speaches-ai/speaches) | 3.8k | MIT | 本机服务方案，接口与云端一致 |
| [QuentinFuxa/WhisperLiveKit](https://github.com/QuentinFuxa/WhisperLiveKit) | 11.3k | Apache-2.0 | 本机流式 + 说话人分离，后续可接 |
| [collabora/WhisperLive](https://github.com/collabora/WhisperLive) | 4.4k | MIT | 同上（WebSocket 协议需适配） |
| [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | 16.4k | Apache-2.0 | 中文流式识别的下一步候选（有 WASM） |
| [modelscope/FunASR](https://github.com/modelscope/FunASR) / [SenseVoice](https://github.com/QwenAudio/SenseVoice) | 21.2k / 9.8k | MIT | 中文最好；本机服务方式接入 |
| [ExistentialAudio/BlackHole](https://github.com/ExistentialAudio/BlackHole) | 20.1k | GPL-3.0 | macOS 系统音频（用户安装，不进代码） |

没有哪个项目能“整体套用”：它们要么是独立 App，要么只是推理库。正确做法是**库直接用、交互和集成自己写**，这就是参考实现做的事。

## 4. 架构（参考实现）

```
音频来源 ─┬─ 麦克风 getUserMedia
          ├─ 会议/系统音频 getDisplayMedia（只取音轨）
          └─ 混音：AudioContext → MediaStreamDestination
                │
         VAD 断句（speech-core.js，原有）→ MediaRecorder 分段（原有）
                │
     recognizeSegment(blob)  ← transcript.js 里唯一的分叉点
       ├─ cloud       → /api/transcribe（原有，付费）
       ├─ local       → decodeToPcm(16 kHz) → BrowserModelEngine → local-asr-worker.js → Whisper ONNX
       └─ localserver → decodeToPcm → encodeWav → POST http://127.0.0.1/... （whisper.cpp / speaches）
                │
         幻听过滤 / 术语 / 翻译 / 总结（原有，不改）
```

新增文件：

| 文件 | 作用 |
|---|---|
| `public/local-asr.js` | `window.YuliuLocalASR`：模型清单、缓存列举/删除、进度汇总、PCM 解码、WAV 编码、本机服务客户端、`BrowserModelEngine`。纯函数可在 Node 测 |
| `public/local-asr-worker.js` | module Worker，加载 Transformers.js，WebGPU 失败自动退回 WASM，预热一次 |
| `public/local-models-ui.js` | 设置弹窗里的“本地模型”面板：下载/进度/取消/继续下载/删除/占用空间/持久化存储 |
| `scripts/vendor-local-asr.mjs` → `public/vendor/transformers/` | dev/build 前把 transformers.js 4.3.2 与 onnxruntime-web 的 `.mjs` 从 node_modules 复制到本站托管（不进 git：压缩文件会被 GitHub 密钥扫描误报为 Mistral Key）|
| `tests/local-asr.test.mjs`、`tests/e2e/local-asr.mjs` | 单元 + 端到端（模拟模型，不联网） |

### Worker 协议

```
→ { id, type: "load", model, device: "webgpu"|"wasm", dtype, host }
← { id, type: "progress", data: { status: "initiate"|"progress"|"done", file, loaded, total } }（多次）
← { id, type: "ready", device }
→ { id, type: "transcribe", audio: Float32Array(16 kHz 单声道, transfer), language: "zh"|"en"|null }
← { id, type: "result", text, ms }
← { id, type: "error", message }
```

### 识别引擎选择（`resolveSpeechEngine`）

- 浏览器识别：只在“麦克风”来源时可用。
- 自动：麦克风 + 支持 Web Speech → 浏览器；否则 **已下载的本地模型优先**，其次有 Key 的云端；都没有 → 打开设置，同时展示“下载本地模型”和“填 Key”两条路。
- 本地模型必须“下载完成”（加载成功后写 `localStorage["yuliu:local-models:complete"]`）才算可用，中途取消的显示“未下载完 / 继续下载”。

## 5. 必须避开的坑

1. **CSP**：`/app` 是 `script-src 'self'`。不能从 CDN `import` 脚本，所以 transformers.js 和 ORT 的 `.mjs` 必须托管在本站（构建前自动复制，不要改成 CDN）；WASM 编译需要 `'wasm-unsafe-eval'`（已加到 `app/app/route.ts`，它不放开 JS `eval`）。不要写内联脚本或 `onclick=""`。
2. **静态文件 25 MiB 上限**（Cloudflare Workers）：`ort-wasm-simd-threaded.asyncify.wasm` 约 29 MB，放不进 `public/`。因此 `.wasm` 从 jsDelivr 下载（选国内镜像时走 npmmirror），属于 `connect-src https:`，transformers.js 会把它也缓存。纯 CPU 用非 asyncify 版（约 15 MB）。
3. **ORT 版本必须匹配**：`local-asr-worker.js` 的 `ORT_VERSION` 必须等于 transformers.min.js 内置的 onnxruntime-web 版本，升级见 `public/vendor/transformers/README.md`。
4. **huggingface.co 在国内常不可达**：提供 `hf-mirror.com` 下载源；缓存键按 URL 区分，换源后模型要重新下载（列表按 `org/name` 合并显示）。
5. **不要用 `env.allowLocalModels = true`**：否则会先请求本站 `/models/...` 得到 404 或登录页 HTML。
6. **多线程**：没有 COOP/COEP 跨源隔离就没有 SharedArrayBuffer，强制 `numThreads = 1`。给 `/app` 加 COOP/COEP 会影响所有跨源资源和弹窗，需单独评估后再做。
7. **推理必须在 Worker 里**，主线程只传 Float32Array（用 transfer，避免复制）。
8. **采样率**：Whisper 只吃 16 kHz 单声道。用 `new AudioContext({ sampleRate: 16000 }).decodeAudioData()` 自动重采样，不要手写线性插值。
9. **Whisper 幻听**：静音段会输出“谢谢观看”等，沿用 `Speech.isLikelyHallucination` 过滤；VAD 已经不送静音段。
10. **中文输出可能是繁体**：base/small 偶发。后续可用 OpenCC（MIT）在本地做繁→简，不要靠云端 LLM。
11. **存储会被浏览器清掉**：下载前调用 `navigator.storage.persist()`；删除模型要同时删缓存和“完成”标记。
12. **本机服务**：只允许 `localhost/127.0.0.1`（防止把会议音频发到局域网别的机器）；服务端必须允许本站 CORS；whisper.cpp 默认只收 WAV，所以我们自己编码 WAV；新版 Chrome 访问本机端口可能弹“访问本地网络设备”权限，需要用户允许。
13. `getDisplayMedia` 必须由用户点击触发，不能在页面加载时调用；用户点“停止共享”时所有底层音轨都会 `ended`，要停录音（`handleTrackEnded`）。

## 6. 还没验证、需要在真机上做的事（请 GPT 接手）

沙箱网络无法访问 Hugging Face 和 jsDelivr，所以**真实模型的下载与推理没有在这里跑过**。已验证的是：真实 Worker 在真实 CSP 下能加载 transformers.js 并开始请求模型；其余流程用同协议的模拟 Worker 走通。

请在 Jimmy 的电脑（Chrome，Windows 与 macOS 各一台）上：
1. `npm run dev`，打开 `/app` → 模型设置 → 本地模型 → 下载 Whisper Base，记录下载耗时、实际大小、是否走了 WebGPU。
2. 用自己合成或公开的测试音频（**不要用真实会议录音**）测中文/英文/中英混说的延迟和准确率，各模型（tiny/base/small/turbo）各一组，结果贴到 PR。
3. 验证 hf-mirror + npmmirror 下载源在国内网络可用。
4. 断网后刷新页面，确认已下载模型仍可识别。
5. 共享标签页音频（如 YouTube 标签页）+ 本地模型，确认能出字幕；Windows 上试“整个屏幕 + 系统音频”。
6. 如果 WebGPU 首次推理很慢或报错，把 `chrome://gpu` 的结论和控制台报错贴到 PR。

## 7. 下一步（按优先级）

1. 真机验证（上节）。
2. 中文质量：加 OpenCC 繁→简；评估 sherpa-onnx WASM + SenseVoice（中文更准、可流式）。
3. 流式体验：本地模型每段出结果前显示“识别中…”占位；长段落分块。
4. 本机服务一键检测（“测试连接”按钮）和 whisper.cpp / speaches 启动说明页。
