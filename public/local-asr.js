/*
 * 语流 · 本地语音识别（离线，不调用任何付费 API）
 *
 * 浏览器中挂载到 window.YuliuLocalASR；纯函数部分可在 Node 中 import 测试。
 * 两种本地引擎：
 *   1. 浏览器内模型：Whisper ONNX + Transformers.js，在 Web Worker（local-asr-worker.js）里运行，
 *      优先 WebGPU，退回 WASM。模型首次使用时下载，之后保存在浏览器 Cache Storage（离线可用）。
 *   2. 本机服务：whisper.cpp server / speaches 等 OpenAI 兼容 /v1/audio/transcriptions 接口，
 *      浏览器直接请求 http://127.0.0.1，音频不出本机。
 * 模型管理：列出已下载模型及占用空间、下载进度、删除、申请持久化存储。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.YuliuLocalASR = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  // Transformers.js 把下载的模型文件放在这个 Cache Storage 名下（env.cacheKey 默认值）
  const CACHE_NAME = "transformers-cache";
  const SAMPLE_RATE = 16000;

  // 模型下载源。huggingface.co 在部分网络不可达，可切到镜像；文件内容相同。
  const MODEL_HOSTS = {
    huggingface: { name: "Hugging Face", url: "https://huggingface.co/" },
    hfmirror: { name: "HF-Mirror（国内镜像）", url: "https://hf-mirror.com/" },
  };

  // 体积为量化后的近似值；下载完成后以实际缓存大小为准。
  // dtype 参考 transformers.js 官方 realtime-whisper-webgpu 示例：WebGPU 下编码器 fp32 / 解码器 q4，WASM 下统一 q8。
  const MODELS = [
    {
      id: "onnx-community/whisper-tiny",
      name: "Whisper Tiny",
      approxMB: 40,
      note: "最快，适合低配电脑；中文准确率一般",
      dtype: { webgpu: { encoder_model: "fp32", decoder_model_merged: "q4" }, wasm: "q8" },
    },
    {
      id: "onnx-community/whisper-base",
      name: "Whisper Base",
      approxMB: 80,
      note: "推荐：速度与准确率平衡",
      dtype: { webgpu: { encoder_model: "fp32", decoder_model_merged: "q4" }, wasm: "q8" },
      recommended: true,
    },
    {
      id: "onnx-community/whisper-small",
      name: "Whisper Small",
      approxMB: 250,
      note: "中文明显更准；建议有独立显卡或 Apple 芯片（WebGPU）",
      dtype: { webgpu: { encoder_model: "fp32", decoder_model_merged: "q4" }, wasm: "q8" },
    },
    {
      id: "onnx-community/whisper-large-v3-turbo",
      name: "Whisper Large v3 Turbo",
      approxMB: 900,
      note: "最准；仅限 WebGPU，需要较好的显卡和 4GB 以上空闲内存",
      dtype: { webgpu: { encoder_model: "fp16", decoder_model_merged: "q4" } },
      webgpuOnly: true,
    },
  ];

  /* --------------------------------------------------------- 纯函数 -- */

  function findModel(id) {
    return MODELS.find((model) => model.id === id) || null;
  }

  /** 缓存键 https://host/<org>/<name>/resolve/<rev>/<file> → "<org>/<name>"；不是模型文件则返回 null */
  function modelIdFromUrl(url) {
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      const at = parts.indexOf("resolve");
      return at >= 2 ? `${parts[at - 2]}/${parts[at - 1]}` : null;
    } catch {
      return null;
    }
  }

  function pickDtype(model, device) {
    if (!model) return undefined;
    return device === "webgpu" ? model.dtype.webgpu : model.dtype.wasm;
  }

  /** whisper 语言参数：界面里的 zh-CN / en-US / auto → zh / en / null（自动检测） */
  function whisperLanguage(value) {
    if (!value || value === "auto") return null;
    return String(value).toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  /**
   * 汇总多文件下载进度。transformers.js 对每个文件发 initiate / progress / done 事件，
   * 这里按文件累计 loaded/total，得到总进度（0–1）。未知 total 的文件不计入分母。
   */
  function createProgressTracker() {
    const files = new Map();
    return {
      update(event) {
        if (!event || !event.file) return this.snapshot();
        const entry = files.get(event.file) || { loaded: 0, total: 0, done: false };
        if (event.status === "progress") {
          if (Number.isFinite(event.total) && event.total > 0) entry.total = event.total;
          if (Number.isFinite(event.loaded)) entry.loaded = event.loaded;
        } else if (event.status === "done") {
          entry.done = true;
          if (entry.total) entry.loaded = entry.total;
        }
        files.set(event.file, entry);
        return this.snapshot();
      },
      snapshot() {
        let loaded = 0;
        let total = 0;
        let done = 0;
        for (const entry of files.values()) {
          loaded += entry.loaded;
          total += entry.total;
          if (entry.done) done += 1;
        }
        return { loaded, total, ratio: total ? Math.min(1, loaded / total) : 0, files: files.size, done };
      },
    };
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    return `${Math.max(0.1, bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;
  }

  /** 单声道 Float32 PCM → 16-bit WAV（给本机 whisper.cpp 服务用，它默认只收 WAV） */
  function encodeWav(samples, sampleRate = SAMPLE_RATE) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const write = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
    write(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    write(8, "WAVE");
    write(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i += 1) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  /** 本机服务地址只允许 localhost / 127.0.0.1，避免把会议音频发到别处 */
  function checkLocalServerUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return "本机服务地址无效，例如 http://127.0.0.1:8080/v1/audio/transcriptions";
    }
    if (url.username || url.password) return "地址中不能包含用户名或密码";
    if (url.protocol !== "http:" && url.protocol !== "https:") return "只支持 http:// 或 https://";
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return "本机服务只能是 localhost 或 127.0.0.1，音频不会发到其他机器";
    return "";
  }

  /* --------------------------------------------------- 浏览器能力检测 -- */

  function supportsLocalModel() {
    return typeof Worker !== "undefined" && typeof WebAssembly === "object" && typeof caches !== "undefined";
  }

  async function hasWebGPU() {
    try {
      if (typeof navigator === "undefined" || !navigator.gpu) return false;
      return Boolean(await navigator.gpu.requestAdapter());
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------------- 音频解码 -- */

  let decodeContext = null;

  /** MediaRecorder 片段（webm/opus 或 mp4）→ 16 kHz 单声道 Float32Array */
  async function decodeToPcm(blob) {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctx) throw new Error("浏览器不支持音频解码");
    // 采样率为 16 kHz 的上下文，decodeAudioData 会自动重采样
    if (!decodeContext || decodeContext.state === "closed") decodeContext = new Ctx({ sampleRate: SAMPLE_RATE });
    const audio = await decodeContext.decodeAudioData(await blob.arrayBuffer());
    if (audio.numberOfChannels === 1) return audio.getChannelData(0).slice();
    const mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c += 1) {
      const data = audio.getChannelData(c);
      for (let i = 0; i < data.length; i += 1) mono[i] += data[i] / audio.numberOfChannels;
    }
    return mono;
  }

  /* ----------------------------------------------------- 模型缓存管理 -- */

  async function listCachedModels() {
    const result = new Map();
    if (typeof caches === "undefined") return result;
    const cache = await caches.open(CACHE_NAME);
    for (const request of await cache.keys()) {
      const id = modelIdFromUrl(request.url);
      if (!id) continue;
      const response = await cache.match(request);
      let bytes = Number(response?.headers.get("content-length")) || 0;
      if (!bytes && response) bytes = (await response.blob()).size;
      const entry = result.get(id) || { id, files: 0, bytes: 0 };
      entry.files += 1;
      entry.bytes += bytes;
      result.set(id, entry);
    }
    return result;
  }

  async function deleteCachedModel(id) {
    if (typeof caches === "undefined") return 0;
    const cache = await caches.open(CACHE_NAME);
    let removed = 0;
    for (const request of await cache.keys()) {
      if (modelIdFromUrl(request.url) === id && (await cache.delete(request))) removed += 1;
    }
    markModelComplete(id, false);
    return removed;
  }

  // 下载完成标记：Cache Storage 里有文件不代表完整（可能中途取消或断网），加载成功后才记为完成
  const COMPLETE_KEY = "yuliu:local-models:complete";

  function readCompleteSet() {
    try {
      return new Set(JSON.parse(localStorage.getItem(COMPLETE_KEY) || "[]"));
    } catch {
      return new Set();
    }
  }

  function markModelComplete(id, complete = true) {
    const set = readCompleteSet();
    if (complete) set.add(id);
    else set.delete(id);
    try {
      localStorage.setItem(COMPLETE_KEY, JSON.stringify([...set]));
    } catch { /* 隐私模式 */ }
  }

  function isModelComplete(id) {
    return readCompleteSet().has(id);
  }

  async function storageInfo() {
    const info = { usage: 0, quota: 0, persisted: false };
    try {
      if (navigator.storage?.estimate) Object.assign(info, await navigator.storage.estimate());
      if (navigator.storage?.persisted) info.persisted = await navigator.storage.persisted();
    } catch { /* 隐私模式等情况下不可用 */ }
    return info;
  }

  /** 申请持久化存储，避免浏览器在空间紧张时清掉几百 MB 的模型 */
  async function requestPersistentStorage() {
    try {
      return Boolean(await navigator.storage?.persist?.());
    } catch {
      return false;
    }
  }

  /* ------------------------------------------------- 浏览器内模型引擎 -- */

  /**
   * 包装 local-asr-worker.js。一次只加载一个模型；推理请求串行。
   * cancel() 直接结束 Worker：未下载完的文件不会写入缓存，下次重新下载。
   */
  class BrowserModelEngine {
    constructor({ workerUrl = "/local-asr-worker.js?v=1" } = {}) {
      this.workerUrl = workerUrl;
      this.worker = null;
      this.modelId = "";
      this.device = "";
      this.loading = null;
      this.pending = new Map();
      this.nextId = 1;
    }

    get ready() {
      return Boolean(this.worker && this.modelId && !this.loading);
    }

    ensureWorker() {
      if (this.worker) return this.worker;
      // module worker：worker 内用 import 加载本站托管的 transformers.js，CSP script-src 'self' 即可
      this.worker = new Worker(this.workerUrl, { type: "module" });
      this.worker.onmessage = (event) => this.handleMessage(event.data || {});
      this.worker.onerror = (event) => this.failAll(new Error(event.message || "本地模型进程出错"));
      return this.worker;
    }

    handleMessage(message) {
      const job = this.pending.get(message.id);
      if (!job) return;
      if (message.type === "progress") return job.onProgress?.(message.data);
      this.pending.delete(message.id);
      if (message.type === "error") job.reject(new Error(message.message || "本地模型出错"));
      else job.resolve(message);
    }

    failAll(error) {
      for (const job of this.pending.values()) job.reject(error);
      this.pending.clear();
    }

    call(payload, onProgress, transfer = []) {
      const id = this.nextId++;
      const worker = this.ensureWorker();
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject, onProgress });
        worker.postMessage({ ...payload, id }, transfer);
      });
    }

    /** 下载（如未缓存）并加载模型。options: { host, onProgress } */
    async load(modelId, { host = MODEL_HOSTS.huggingface.url, onProgress } = {}) {
      const model = findModel(modelId);
      if (!model) throw new Error(`未知模型：${modelId}`);
      if (this.ready && this.modelId === modelId) return { device: this.device };
      if (this.loading) await this.loading.catch(() => {});
      const gpu = await hasWebGPU();
      if (model.webgpuOnly && !gpu) throw new Error("这个模型需要 WebGPU，当前浏览器或显卡不支持，请选择 Small 或更小的模型");
      const device = gpu ? "webgpu" : "wasm";
      const tracker = createProgressTracker();
      this.modelId = "";
      this.loading = this.call(
        { type: "load", model: modelId, device, dtype: pickDtype(model, device), host },
        (event) => onProgress?.({ ...tracker.update(event), event }),
      );
      try {
        const reply = await this.loading;
        markModelComplete(modelId);
        this.modelId = modelId;
        this.device = reply.device || device;
        return { device: this.device };
      } finally {
        this.loading = null;
      }
    }

    async transcribe(pcm, { language = null } = {}) {
      if (!this.ready) throw new Error("本地模型尚未加载");
      const reply = await this.call({ type: "transcribe", audio: pcm, language }, null, [pcm.buffer]);
      return String(reply.text || "").trim();
    }

    cancel() {
      this.worker?.terminate();
      this.worker = null;
      this.modelId = "";
      this.loading = null;
      this.failAll(new Error("已取消"));
    }
  }

  /* --------------------------------------------------- 本机服务引擎 -- */

  async function transcribeWithLocalServer(pcm, { url, model = "", language = null, timeoutMs = 60000, fetchImpl = globalThis.fetch } = {}) {
    const problem = checkLocalServerUrl(url);
    if (problem) throw new Error(problem);
    const form = new FormData();
    form.append("file", new Blob([encodeWav(pcm)], { type: "audio/wav" }), "segment.wav");
    if (model) form.append("model", model);
    if (language) form.append("language", language);
    form.append("response_format", "json");
    form.append("temperature", "0");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, { method: "POST", body: form, signal: controller.signal });
    } catch (error) {
      const reason = error?.name === "AbortError" ? "本机语音服务响应超时" : "连不上本机语音服务：请确认已启动，并允许本站跨域访问（CORS）";
      const wrapped = new Error(reason);
      wrapped.retriable = error?.name === "AbortError";
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || data?.error || `本机语音服务返回 ${response.status}`);
    return String(data.text || "").trim();
  }

  return {
    CACHE_NAME,
    SAMPLE_RATE,
    MODEL_HOSTS,
    MODELS,
    findModel,
    modelIdFromUrl,
    pickDtype,
    whisperLanguage,
    createProgressTracker,
    formatBytes,
    encodeWav,
    checkLocalServerUrl,
    supportsLocalModel,
    hasWebGPU,
    decodeToPcm,
    listCachedModels,
    deleteCachedModel,
    storageInfo,
    requestPersistentStorage,
    markModelComplete,
    isModelComplete,
    BrowserModelEngine,
    transcribeWithLocalServer,
  };
});
