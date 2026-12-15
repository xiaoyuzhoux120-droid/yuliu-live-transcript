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

test("下载进度不倒退：小文件先下完时按预估大小算，全部下完才到 100%", () => {
  // 实测（docs/evidence/real-browser-model.json）：修复前先显示“25% · 0.1 MB / 0.3 MB”，大文件开始后掉到“1%”
  const MB = 1024 * 1024;
  const tracker = L.createProgressTracker({ expectedBytes: 60 * MB });
  let snap = tracker.update({ status: "progress", file: "config.json", loaded: 0.1 * MB, total: 0.3 * MB });
  assert.ok(snap.ratio < 0.01, `小文件阶段不应显示 25%：${snap.ratio}`);
  const ratios = [snap.ratio];
  for (const [file, loaded, total] of [["config.json", 0.3 * MB, 0.3 * MB], ["decoder.onnx", 1 * MB, 63 * MB], ["decoder.onnx", 30 * MB, 63 * MB], ["decoder.onnx", 63 * MB, 63 * MB]]) {
    ratios.push(tracker.update({ status: "progress", file, loaded, total }).ratio);
  }
  assert.ok(ratios.every((r, i) => i === 0 || r >= ratios[i - 1]), `进度应单调：${ratios}`);
  assert.ok(ratios.at(-1) < 1, "还有文件没标记完成时不到 100%");
  tracker.update({ status: "done", file: "config.json" });
  assert.equal(tracker.update({ status: "done", file: "decoder.onnx" }).ratio, 1);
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

  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "http://127.0.0.1:1/x", fetchImpl: async () => { throw new TypeError("Failed to fetch"); } }), (error) => error.code === "unreachable" && /诊断连接/.test(error.message));
  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "https://evil.example/x", fetchImpl }), /localhost/);
  await assert.rejects(L.transcribeWithLocalServer(new Float32Array(10), { url: "http://127.0.0.1:1/x", fetchImpl: async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 }) }), /model not found/);
});

test("formatBytes", () => {
  assert.equal(L.formatBytes(0), "0 MB");
  assert.equal(L.formatBytes(40 * 1024 ** 2), "40.0 MB");
  assert.equal(L.formatBytes(250 * 1024 ** 2), "250 MB");
  assert.equal(L.formatBytes(1.5 * 1024 ** 3), "1.50 GB");
});

/* ------------------------------------------ 本机服务：诊断与错误分类 -- */

const URL_OK = "http://127.0.0.1:18790/v1/audio/transcriptions";
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const perms = (state) => ({ query: async ({ name }) => { if (name !== "loopback-network") throw new TypeError("unknown"); return { state }; } });

test("本机服务请求声明 targetAddressSpace=loopback，并带上术语 prompt", async () => {
  let init;
  await L.transcribeWithLocalServer(new Float32Array(160), { url: URL_OK, prompt: "Kubernetes", fetchImpl: async (_url, value) => { init = value; return json({ text: "ok" }); } });
  assert.equal(init.targetAddressSpace, "loopback");
  assert.equal(init.body.get("prompt"), "Kubernetes");
  assert.equal(init.body.get("language"), null, "自动识别时不传 language");
});

test("本机服务错误分类：上游没启动可回退；来源被拒是配置问题（fatal）；5xx 可重试", async () => {
  const call = (response) => L.transcribeWithLocalServer(new Float32Array(10), { url: URL_OK, fetchImpl: async () => response });
  await assert.rejects(call(json({ error: { message: "连不上语音识别服务", code: "upstream_unreachable" } }, 502)), (e) => e.code === "unreachable" && !e.retriable && !e.fatal);
  await assert.rejects(call(json({ error: { message: "来源不在允许名单", code: "origin_not_allowed" } }, 403)), (e) => e.fatal && /允许名单/.test(e.message));
  await assert.rejects(call(json({ error: { message: "busy" } }, 503)), (e) => e.retriable);
  await assert.rejects(call(json({ error: { message: "超时", code: "upstream_timeout" } }, 502)), (e) => e.retriable);
});

test("诊断：语流本机服务正常 / 识别上游没启动", async () => {
  const ok = await L.diagnoseLocalServer({ url: URL_OK, permissions: perms("granted"), fetchImpl: async (url) => { assert.equal(url, "http://127.0.0.1:18790/health"); return json({ service: "yuliu-local", ok: true, hints: ["✓ 语音识别上游在运行"] }); } });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, "ok");
  const down = await L.diagnoseLocalServer({ url: URL_OK, permissions: perms("granted"), fetchImpl: async () => json({ service: "yuliu-local", ok: false, hints: ["✗ 连不上语音识别上游"] }) });
  assert.equal(down.code, "upstream-down");
  assert.match(down.hints[0], /连不上语音识别上游/);
});

test("诊断：区分 CORS（服务在跑但不允许本站）与 完全连不上", async () => {
  const cors = await L.diagnoseLocalServer({
    url: URL_OK,
    origin: "https://live-transcript.ccwu.cc",
    permissions: perms("granted"),
    fetchImpl: async (_url, init) => {
      if (init.mode === "cors") throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 }); // no-cors 拿到不透明响应
    },
  });
  assert.equal(cors.code, "cors");
  assert.match(cors.hints[0], /YULIU_ALLOWED_ORIGINS=https:\/\/live-transcript\.ccwu\.cc/);

  const down = await L.diagnoseLocalServer({ url: URL_OK, permissions: perms("prompt"), fetchImpl: async () => { throw new TypeError("Failed to fetch"); } });
  assert.equal(down.code, "unreachable");
  assert.match(down.hints.join(" "), /npm run local:service/);
  assert.match(down.hints.join(" "), /允许/, "权限待询问时提示点“允许”");
});

test("诊断：连不上且浏览器已拒绝本地网络访问时，告诉用户去哪里改；本机页面不受该权限影响", async () => {
  const denied = await L.diagnoseLocalServer({ url: URL_OK, permissions: perms("denied"), fetchImpl: async () => { throw new TypeError("Failed to fetch"); } });
  assert.equal(denied.code, "permission-denied");
  assert.match(denied.hints[0], /本地网络访问/);
  // 权限显示 denied，但请求成功（页面本身在本机）：以实际连接为准
  const local = await L.diagnoseLocalServer({ url: URL_OK, permissions: perms("denied"), fetchImpl: async () => json({ service: "yuliu-local", ok: true }) });
  assert.equal(local.ok, true);
  assert.equal((await L.diagnoseLocalServer({ url: "http://10.0.0.2/x" })).code, "invalid-url");
});

test("本地网络权限查询：新旧名字都试；不支持时返回 unsupported", async () => {
  assert.equal(await L.loopbackPermission(perms("granted")), "granted");
  assert.equal(await L.loopbackPermission({ query: async ({ name }) => { if (name === "local-network") return { state: "denied" }; throw new TypeError("x"); } }), "denied");
  assert.equal(await L.loopbackPermission({ query: async () => { throw new TypeError("x"); } }), "unsupported");
  assert.equal(await L.loopbackPermission(undefined), "unsupported");
});

test("模型下载失败分类：取消 / 卡住 / 空间不足 / 断网 / 镜像缺文件 都给出下一步", () => {
  const c = (error) => L.classifyDownloadError(error);
  assert.equal(c(Object.assign(new Error("已取消"), { code: "cancelled" })).code, "cancelled");
  assert.equal(c(Object.assign(new Error("下载停滞"), { code: "stalled" })).switchHost, true);
  assert.equal(c(Object.assign(new Error("x"), { name: "QuotaExceededError" })).code, "quota");
  assert.equal(c(new TypeError("Failed to fetch")).code, "network");
  assert.equal(c(new Error("Could not locate file: https://hf-mirror.com/x/resolve/main/onnx/a.onnx")).code, "missing");
  assert.equal(c(new Error("这个模型需要 WebGPU")).retry, false);
  assert.match(c(new Error("weird")).message, /weird/);
  for (const error of [new TypeError("Failed to fetch"), Object.assign(new Error(""), { code: "stalled" })]) {
    assert.match(c(error).message, /^下载失败/);
  }
});

/* ----------------------------------- 浏览器内模型引擎：卡住、取消、恢复 -- */

class FakeWorker {
  static instances = [];
  static script = () => {};
  constructor() {
    this.terminated = false;
    FakeWorker.instances.push(this);
  }
  postMessage(message) {
    queueMicrotask(() => FakeWorker.script(this, message));
  }
  reply(data) {
    if (!this.terminated) this.onmessage?.({ data });
  }
  terminate() {
    this.terminated = true;
  }
}

async function withFakeWorker(script, fn) {
  const previous = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  FakeWorker.instances = [];
  FakeWorker.script = script;
  try {
    await fn();
  } finally {
    globalThis.Worker = previous;
  }
}

test("下载卡住（没有进度）时自动中止并报 stalled，Worker 被结束；之后可以重新下载", async () => {
  let attempt = 0;
  await withFakeWorker((worker, message) => {
    if (message.type !== "load") return;
    attempt += 1;
    worker.reply({ id: message.id, type: "progress", data: { status: "progress", file: "a.onnx", loaded: 10, total: 100 } });
    if (attempt === 2) worker.reply({ id: message.id, type: "ready", device: "wasm" }); // 第二次网络恢复
  }, async () => {
    const engine = new L.BrowserModelEngine({ stallMs: 80 });
    const started = Date.now();
    await assert.rejects(engine.load("onnx-community/whisper-tiny"), (error) => error.code === "stalled");
    assert.ok(Date.now() - started < 2000);
    assert.equal(FakeWorker.instances[0].terminated, true);
    assert.equal(engine.ready, false);
    const result = await engine.load("onnx-community/whisper-tiny");
    assert.equal(result.device, "wasm");
    assert.equal(engine.ready, true);
  });
});

test("文件都下完后（正在载入/预热）不算卡住；用户取消时报 cancelled", async () => {
  await withFakeWorker((worker, message) => {
    if (message.type !== "load") return;
    worker.reply({ id: message.id, type: "progress", data: { status: "progress", file: "a.onnx", loaded: 100, total: 100 } });
    worker.reply({ id: message.id, type: "progress", data: { status: "done", file: "a.onnx" } });
    setTimeout(() => worker.reply({ id: message.id, type: "ready", device: "wasm" }), 200); // 载入比 stallMs 久
  }, async () => {
    const engine = new L.BrowserModelEngine({ stallMs: 60 });
    assert.equal((await engine.load("onnx-community/whisper-tiny")).device, "wasm");
  });
  await withFakeWorker(() => {}, async () => {
    const engine = new L.BrowserModelEngine({ stallMs: 10000 });
    const pending = engine.load("onnx-community/whisper-tiny");
    setTimeout(() => engine.cancel(), 20);
    await assert.rejects(pending, (error) => error.code === "cancelled" && L.classifyDownloadError(error).code === "cancelled");
  });
});
