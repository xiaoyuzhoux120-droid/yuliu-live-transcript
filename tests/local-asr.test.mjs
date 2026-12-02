import { test } from "node:test";
import assert from "node:assert/strict";
// local-asr.js 是浏览器经典脚本（UMD），在 Node 中加载后挂载到 globalThis.YuliuLocalASR
await import("../public/local-asr.js");
const L = globalThis.YuliuLocalASR;

test("从缓存 URL 解析模型 id（官方源与镜像都适用）", () => {
  assert.equal(L.modelIdFromUrl("https://huggingface.co/onnx-community/whisper-base/resolve/main/onnx/encoder_model.onnx"), "onnx-community/whisper-base");
  assert.equal(L.modelIdFromUrl("https://hf-mirror.com/onnx-community/whisper-small/resolve/main/config.json"), "onnx-community/whisper-small");
  assert.equal(L.modelIdFromUrl("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.0.0/dist/ort.wasm"), null);
  assert.equal(L.modelIdFromUrl("not a url"), null);
});

test("模型清单完整且 dtype 按设备选择", () => {
  assert.ok(L.MODELS.length >= 3);
  assert.equal(L.MODELS.filter((m) => m.recommended).length, 1);
  for (const model of L.MODELS) {
    assert.match(model.id, /^[\w-]+\/[\w.-]+$/);
    assert.ok(model.dtype.webgpu, `${model.id} 缺少 WebGPU dtype`);
    if (!model.webgpuOnly) assert.equal(L.pickDtype(model, "wasm"), "q8");
  }
  assert.deepEqual(L.pickDtype(L.findModel("onnx-community/whisper-base"), "webgpu"), { encoder_model: "fp32", decoder_model_merged: "q4" });
  assert.equal(L.findModel("nope"), null);
});

test("识别语言映射到 Whisper 语言码", () => {
  assert.equal(L.whisperLanguage("zh-CN"), "zh");
  assert.equal(L.whisperLanguage("en-US"), "en");
  assert.equal(L.whisperLanguage("auto"), null);
  assert.equal(L.whisperLanguage(""), null);
});

test("多文件下载进度按字节汇总", () => {
  const tracker = L.createProgressTracker();
  tracker.update({ status: "initiate", file: "config.json" });
  tracker.update({ status: "progress", file: "encoder.onnx", loaded: 10, total: 100 });
  let snap = tracker.update({ status: "progress", file: "decoder.onnx", loaded: 50, total: 100 });
  assert.equal(snap.total, 200);
  assert.equal(snap.loaded, 60);
  assert.equal(snap.ratio, 0.3);
  snap = tracker.update({ status: "done", file: "encoder.onnx" });
  assert.equal(snap.loaded, 150);
  assert.equal(snap.done, 1);
  assert.equal(tracker.update(null).files, 3);
});

test("PCM 编码成 16 kHz 16-bit WAV", () => {
  const wav = new DataView(L.encodeWav(new Float32Array([0, 1, -1, 2])));
  const tag = (o) => String.fromCharCode(...new Uint8Array(wav.buffer, o, 4));
  assert.equal(tag(0), "RIFF");
  assert.equal(tag(8), "WAVE");
  assert.equal(wav.getUint32(24, true), 16000);
  assert.equal(wav.getUint32(40, true), 8);
  assert.equal(wav.getInt16(44, true), 0);
  assert.equal(wav.getInt16(46, true), 32767);
  assert.equal(wav.getInt16(48, true), -32768);
  assert.equal(wav.getInt16(50, true), 32767, "超出范围的采样被截断");
});

test("本机服务地址只允许 localhost", () => {
  assert.equal(L.checkLocalServerUrl("http://127.0.0.1:8080/v1/audio/transcriptions"), "");
  assert.equal(L.checkLocalServerUrl("http://localhost:8000/v1/audio/transcriptions"), "");
  assert.match(L.checkLocalServerUrl("https://api.example.com/v1/audio/transcriptions"), /localhost/);
  assert.match(L.checkLocalServerUrl("http://192.168.1.5:8080/"), /localhost/);
  assert.match(L.checkLocalServerUrl("http://user:pw@127.0.0.1:8080/"), /用户名/);
  assert.match(L.checkLocalServerUrl("file:///etc/passwd"), /http/);
  assert.match(L.checkLocalServerUrl("::"), /无效/);
});

test("本机服务：发送 WAV 与语言，解析文字；连接失败给出 CORS 提示", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, form: init.body };
    return new Response(JSON.stringify({ text: " 你好 世界 " }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const text = await L.transcribeWithLocalServer(new Float32Array(1600), { url: "http://127.0.0.1:8080/v1/audio/transcriptions", language: "zh", model: "small", fetchImpl });
  assert.equal(text, "你好 世界");
  assert.equal(seen.form.get("language"), "zh");
  assert.equal(seen.form.get("model"), "small");
  assert.equal(seen.form.get("file").type, "audio/wav");
  assert.equal(seen.form.get("file").size, 44 + 3200);

  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "http://127.0.0.1:1/x", fetchImpl: async () => { throw new TypeError("Failed to fetch"); } }), /CORS/);
  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "https://evil.example/x", fetchImpl }), /localhost/);
  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "http://127.0.0.1:1/x", fetchImpl: async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 }) }), /model not found/);
});

test("formatBytes", () => {
  assert.equal(L.formatBytes(0), "0 MB");
  assert.equal(L.formatBytes(40 * 1024 ** 2), "40.0 MB");
  assert.equal(L.formatBytes(250 * 1024 ** 2), "250 MB");
  assert.equal(L.formatBytes(1.5 * 1024 ** 3), "1.50 GB");
});
