// 语流 · 本地语音识别 Worker（module worker）
// 在后台线程里加载 Whisper ONNX 模型并转写，主线程只收发 16 kHz PCM 与文字，界面不会卡。
// 协议：
//   → { id, type: "load", model, device: "webgpu"|"wasm", dtype, host }
//   ← { id, type: "progress", data }  （transformers.js 的 initiate/progress/done 事件，可能多次）
//   ← { id, type: "ready", device }
//   → { id, type: "transcribe", audio: Float32Array, language: "zh"|"en"|null }
//   ← { id, type: "result", text, ms }
//   ← { id, type: "error", message }
import { pipeline, env } from "/vendor/transformers/transformers.min.js";

// 与 transformers.min.js 内置的 onnxruntime-web 版本一致（升级时一起改，见 vendor/transformers/README.md）
const ORT_VERSION = "1.31.0-dev.20260914-8d85527a0";
const WASM_CDN = {
  "https://huggingface.co/": `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`,
  // 选了国内模型镜像时，运行时也走国内 npm 镜像
  "https://hf-mirror.com/": `https://registry.npmmirror.com/onnxruntime-web/${ORT_VERSION}/files/dist/`,
};

env.allowLocalModels = false; // 只从远端（或缓存）取模型，不去请求本站 /models/
env.useBrowserCache = true; // 下载后存入 Cache Storage "transformers-cache"，离线可用

let transcriber = null;
let loadedKey = "";

function configureRuntime(host, device) {
  env.remoteHost = host;
  // WebGPU 需要 asyncify 版运行时；纯 CPU 用体积小一半的普通版。.mjs 由本站托管（CSP script-src 'self'），
  // .wasm 太大（15–29 MB）放不进静态资源，从 CDN 下载并缓存。
  const variant = device === "webgpu" ? ".asyncify" : "";
  const cdn = WASM_CDN[host] || WASM_CDN["https://huggingface.co/"];
  env.backends.onnx.wasm.wasmPaths = {
    mjs: new URL(`/vendor/transformers/ort-wasm-simd-threaded${variant}.mjs`, self.location.origin).href,
    wasm: `${cdn}ort-wasm-simd-threaded${variant}.wasm`,
  };
  // 页面没有跨源隔离（COOP/COEP）时无法多线程，显式设为 1 避免告警
  if (!self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = 1;
}

async function load({ id, model, device, dtype, host }) {
  const key = `${host}|${model}|${device}`;
  if (transcriber && loadedKey === key) return postMessage({ id, type: "ready", device });
  if (transcriber?.dispose) await transcriber.dispose().catch(() => {});
  transcriber = null;
  configureRuntime(host, device);
  const progress_callback = (data) => postMessage({ id, type: "progress", data });
  try {
    transcriber = await pipeline("automatic-speech-recognition", model, { device, dtype, progress_callback });
  } catch (error) {
    if (device !== "webgpu") throw error;
    // WebGPU 适配器存在但初始化失败（驱动黑名单、显存不足等）时退回 CPU
    configureRuntime(host, "wasm");
    device = "wasm";
    transcriber = await pipeline("automatic-speech-recognition", model, { device, dtype: "q8", progress_callback });
  }
  loadedKey = `${host}|${model}|${device}`;
  // 预热一次，避免第一句话的识别特别慢（WebGPU 首次编译着色器）
  await transcriber(new Float32Array(16000), { language: "en", task: "transcribe" }).catch(() => {});
  postMessage({ id, type: "ready", device });
}

async function transcribe({ id, audio, language }) {
  if (!transcriber) throw new Error("本地模型尚未加载");
  const started = performance.now();
  const options = { task: "transcribe", chunk_length_s: 30, stride_length_s: 5, return_timestamps: false };
  if (language) options.language = language;
  const output = await transcriber(audio, options);
  const text = Array.isArray(output) ? output.map((item) => item.text).join(" ") : output?.text;
  postMessage({ id, type: "result", text: String(text || "").trim(), ms: Math.round(performance.now() - started) });
}

// 串行执行，避免加载与推理交错
let queue = Promise.resolve();
self.onmessage = (event) => {
  const message = event.data || {};
  queue = queue.then(async () => {
    try {
      if (message.type === "load") await load(message);
      else if (message.type === "transcribe") await transcribe(message);
      else throw new Error(`未知指令：${message.type}`);
    } catch (error) {
      postMessage({ id: message.id, type: "error", message: String(error?.message || error) });
    }
  });
};
