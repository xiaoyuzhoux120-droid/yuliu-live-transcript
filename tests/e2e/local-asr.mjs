// 端到端测试：本地语音模型（不联网、不调用任何付费服务）
// 1. 真实 Worker + 本站托管的 transformers.js 在工作台 CSP 下能加载；模型源不可达时界面报“下载失败”而不是崩溃。
// 2. 用模拟 Worker（同协议）走完整流程：下载进度 → 已下载/占用空间 → 合成麦克风录音 → 分段解码成 16 kHz PCM → 本地识别出字幕 → 删除模型。
// 3. 本机服务模式：音频以 WAV 发到 127.0.0.1，结果显示为字幕。
// 运行：node tests/e2e/local-asr.mjs   （需要 playwright 与 Chromium）
import { createServer } from "node:http";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr(); // public/vendor 里的运行时不进 git，测试前从 node_modules 复制

// 与 app/app/route.ts 相同的 CSP（从源码里读出来，保证测的是真实策略）
const routeSource = await readFile(join(root, "app/app/route.ts"), "utf8");
const cspBlock = routeSource.slice(routeSource.indexOf("CONTENT_SECURITY_POLICY = ["), routeSource.indexOf('].join("; ")'));
const CSP = [...cspBlock.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]).join("; ");
assert.match(CSP, /script-src 'self' 'wasm-unsafe-eval'/);

// ---------- 合成麦克风：两段类语音 + 停顿 ----------
const RATE = 16000;
function synthWav() {
  const plan = [[0.8, 0], [2.4, 1], [1.4, 0], [2.4, 1], [2.0, 0]];
  const samples = [];
  let seed = 3;
  const noise = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 31 - 1);
  for (const [seconds, speech] of plan) {
    for (let i = 0; i < seconds * RATE; i += 1) {
      const t = i / RATE;
      const env = speech ? 0.25 + 0.2 * Math.sin(2 * Math.PI * 4 * t) : 0;
      samples.push(speech ? env * (0.6 * Math.sin(2 * Math.PI * 190 * t) + 0.4 * noise()) : 0.002 * noise());
    }
  }
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write("RIFF", 0); buffer.writeUInt32LE(36 + samples.length * 2, 4); buffer.write("WAVE", 8);
  buffer.write("fmt ", 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(RATE, 24); buffer.writeUInt32LE(RATE * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36); buffer.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((v, i) => buffer.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), 44 + i * 2));
  return { buffer, seconds: plan.reduce((sum, [s]) => sum + s, 0) };
}

// ---------- 模拟 Worker：协议与 public/local-asr-worker.js 相同 ----------
const MOCK_WORKER = `
const files = ["config.json", "onnx/encoder_model_q8.onnx", "onnx/decoder_model_merged_q8.onnx"];
let host = "", model = "";
self.onmessage = async ({ data }) => {
  const { id, type } = data;
  if (type === "load") {
    host = data.host; model = data.model;
    self.loads = (self.loads || 0) + 1;
    const cache = await caches.open("transformers-cache");
    for (const file of files) {
      const total = 1024 * 1024;
      postMessage({ id, type: "progress", data: { status: "initiate", file } });
      for (const loaded of [total / 4, total / 2, total]) {
        postMessage({ id, type: "progress", data: { status: "progress", file, loaded, total } });
        await new Promise((r) => setTimeout(r, 30));
      }
      await cache.put(host + model + "/resolve/main/" + file, new Response(new Uint8Array(total), { headers: { "content-length": String(total) } }));
      postMessage({ id, type: "progress", data: { status: "done", file } });
    }
    postMessage({ id, type: "ready", device: data.device });
  } else if (type === "transcribe") {
    const seconds = (data.audio.length / 16000).toFixed(1);
    postMessage({ id, type: "result", text: "本地识别 " + data.language + " " + seconds + "秒 " + model.split("/")[1] });
  }
};`;

// ---------- 静态服务：工作台页面（带真实 CSP）+ public/ ----------
const html = await readFile(join(root, "app/app/transcript.html"), "utf8");
let useMockWorker = false;
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".txt": "text/plain", ".md": "text/plain" };
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/app") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP });
    return response.end(html);
  }
  if (url.pathname === "/local-asr-worker.js" && useMockWorker) {
    response.writeHead(200, { "content-type": "text/javascript" });
    return response.end(MOCK_WORKER);
  }
  const path = normalize(url.pathname).replace(/^([/\\])+/, "");
  if (!path.startsWith("..") && types[extname(path)]) {
    try {
      const body = await readFile(join(root, "public", path));
      response.writeHead(200, { "content-type": types[extname(path)] });
      return response.end(body);
    } catch { /* 404 below */ }
  }
  response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const { buffer, seconds } = synthWav();
const dir = await mkdtemp(join(tmpdir(), "yuliu-local-"));
const wavPath = join(dir, "mic.wav");
await writeFile(wavPath, buffer);

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}%noloop`, "--autoplay-policy=no-user-gesture-required"],
});

async function newPage() {
  const context = await browser.newContext();
  await context.grantPermissions(["microphone"], { origin });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("console", (message) => { if (/Content Security Policy|Refused to/.test(message.text())) problems.push(`csp: ${message.text()}`); });
  // 绝不联网：模型与运行时 CDN 一律 404；付费接口一律拒绝
  const remote = [];
  await context.route(/huggingface\.co|hf-mirror\.com|cdn\.jsdelivr\.net|npmmirror\.com/, (route) => { remote.push(route.request().url()); return route.fulfill({ status: 404, body: "offline test" }); });
  await context.route("**/api/transcribe", (route) => route.abort());
  await page.goto(`${origin}/app`);
  return { context, page, problems, remote };
}

const results = [];

// ---------- 1. 真实 Worker 在 CSP 下加载 transformers.js ----------
{
  const { context, page, problems, remote } = await newPage();
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "local");
  assert.equal(await page.isVisible("#localPanel"), true, "选“本地模型”后显示模型面板");
  assert.equal(await page.locator(".local-model").count(), 4);
  await page.click('.local-model[data-model="onnx-community/whisper-tiny"] button');
  await page.waitForFunction(() => /下载失败/.test(document.querySelector("#toast").textContent), null, { timeout: 30000 });
  const toastText = await page.textContent("#toast");
  assert.ok(remote.some((url) => url.includes("onnx-community/whisper-tiny")), "Worker 已加载 transformers.js 并开始请求模型文件");
  assert.deepEqual(problems, [], "没有 CSP 违规或页面错误");
  results.push({ 场景: "真实 Worker + CSP", 结果: `transformers.js 加载成功；模型源不可达时提示：${toastText.slice(0, 40)}…` });
  await context.close();
}

// ---------- 2. 模拟 Worker：下载 → 录音 → 本地识别 → 删除 ----------
useMockWorker = true;
{
  const { context, page, problems } = await newPage();
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "local");
  await page.selectOption("#localHost", "https://hf-mirror.com/");
  const row = '.local-model[data-model="onnx-community/whisper-base"]';
  await page.click(`${row} button`);
  await page.waitForSelector(`${row} .lm-progress`, { timeout: 5000 });
  const midway = await page.textContent(`${row} .lm-state`);
  await page.waitForFunction((sel) => document.querySelector(`${sel} .lm-state`)?.textContent === "已下载", row, { timeout: 15000 });
  const note = await page.textContent(`${row} .lm-note`);
  assert.match(note, /^3\.0 MB/, "显示实际缓存大小");
  assert.match(await page.textContent("#localStorageInfo"), /3\.0 MB/);
  // 保存设置：本地模式不需要任何 API Key
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  assert.equal(await page.isVisible("#modal"), false, "本地模式无需 Key 即可保存");
  assert.match(await page.textContent("#providerBadge"), /本地模型 Whisper Base/);

  await page.click("#recordBtn");
  await page.waitForTimeout((seconds + 0.5) * 1000);
  await page.click("#recordBtn");
  await page.waitForFunction(() => !document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 15000 });
  // 录音结束会弹出“保存这次记录？”（历史记录功能）；本测试不关心保存，选“稍后决定”
  await page.waitForSelector("#saveDialog:not([hidden])", { timeout: 5000 });
  await page.click("#saveLater");
  const words = await page.$$eval("#transcript .line:not(.interim) .words", (nodes) => nodes.map((n) => n.textContent));
  assert.ok(words.length >= 1, "至少识别出一段");
  // 默认“自动识别（中英混合）”：不给 Whisper 指定语言（null），由模型逐段自动判断
  assert.ok(words.every((w) => /^本地识别 null \d+\.\d秒 whisper-base/.test(w)), `字幕来自本地模型且语言自动检测：${words.join(" | ")}`);
  const segSeconds = words.map((w) => Number(w.match(/(\d+\.\d)秒/)[1]));
  assert.ok(segSeconds.every((s) => s > 0.5 && s < 10), "解码出的 PCM 长度合理（16 kHz）");

  // 删除模型
  await page.click("#settingsBtn");
  await page.click(`${row} button.danger`);
  await page.waitForFunction((sel) => document.querySelector(`${sel} .lm-state`)?.textContent === "未下载", row, { timeout: 5000 });
  const left = await page.evaluate(async () => (await (await caches.open("transformers-cache")).keys()).length);
  assert.equal(left, 0, "删除后缓存清空");
  assert.deepEqual(problems, []);
  results.push({ 场景: "下载/录音/删除", 结果: `进度“${midway}”→ 已下载 3.0 MB；字幕 ${words.length} 段（${segSeconds.join("s, ")}s）；删除后缓存为 0` });
  await context.close();
}

// ---------- 3. 本机服务模式 ----------
{
  const { context, page, problems } = await newPage();
  const calls = [];
  await page.route("http://127.0.0.1:8080/health", (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ service: "yuliu-local", ok: true, hints: [] }) }));
  await page.route("http://127.0.0.1:8080/v1/audio/transcriptions", async (route) => {
    const body = route.request().postDataBuffer() || Buffer.alloc(0);
    calls.push({ wav: body.includes(Buffer.from("WAVE")), language: /name="language"\r\n\r\nzh/.test(body.toString("latin1")) });
    return route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ text: "本機服務的結果" }) }); // 繁体：页面应统一转成简体
  });
  await page.selectOption("#sourceLang", "zh-CN"); // 手动指定语言时要把 language 传给本机服务
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  assert.equal(await page.isVisible("#serverPanel"), true);
  await page.fill("#serverUrl", "http://192.168.1.2:8080/v1/audio/transcriptions");
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  assert.match(await page.textContent("#toast"), /localhost/, "拒绝非本机地址");
  await page.fill("#serverUrl", "http://127.0.0.1:8080/v1/audio/transcriptions");
  await page.click("#saveBtn");
  await page.click("#recordBtn");
  await page.waitForTimeout((seconds + 0.5) * 1000);
  await page.click("#recordBtn");
  await page.waitForFunction(() => !document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 15000 });
  const words = await page.$$eval("#transcript .line:not(.interim) .words", (nodes) => nodes.map((n) => n.textContent));
  assert.ok(calls.length >= 1 && calls.every((c) => c.wav && c.language), "以 WAV + language 发送到本机服务");
  assert.ok(words.length >= 1 && words.every((w) => w.startsWith("本机服务的结果")), `繁体结果应转成简体：${words.join(" / ")}`);
  assert.deepEqual(problems, []);
  results.push({ 场景: "本机服务", 结果: `${calls.length} 次 WAV 请求发到 127.0.0.1；字幕 ${words.length} 段（繁体结果已转简体）；非本机地址被拒绝` });
  await context.close();
}

// ---------- 3b. 本机服务没启动：开麦前就说明原因，不白录 ----------
{
  const { context, page, problems } = await newPage();
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", "http://127.0.0.1:9/v1/audio/transcriptions"); // 没有服务在监听
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  await page.click("#recordBtn");
  await page.waitForFunction(() => document.querySelector("#modal").classList.contains("open") && /连不上本机服务/.test(document.querySelector("#serverDiagnosis").textContent), null, { timeout: 15000 });
  const diagnosis = await page.textContent("#serverDiagnosis");
  assert.match(diagnosis, /npm run local:service/);
  assert.equal(await page.evaluate(() => document.querySelector("#recorder").classList.contains("recording")), false, "没有开始录音");
  assert.deepEqual(problems, []);
  results.push({ 场景: "本机服务没启动", 结果: diagnosis.slice(0, 48) + "…" });
  await context.close();
}

// ---------- 3c. 本机服务不可用 + 已下载浏览器内模型：自动回退，不走云端 ----------
{
  const { context, page, problems } = await newPage();
  let cloud = 0;
  await page.route("**/api/transcribe", (route) => { cloud += 1; return route.abort(); });
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "auto");
  await page.fill("#speechKey", "sk-should-never-be-used"); // 假 Key：证明回退不会走云端
  const row = '.local-model[data-model="onnx-community/whisper-base"]';
  await page.click(`${row} button`);
  await page.waitForFunction((sel) => document.querySelector(`${sel} .lm-state`)?.textContent === "已下载", row, { timeout: 15000 });
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", "http://127.0.0.1:9/v1/audio/transcriptions");
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  await page.click("#recordBtn");
  await page.waitForFunction(() => document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 15000 });
  const toastText = await page.textContent("#toast");
  await page.waitForTimeout((seconds + 0.5) * 1000);
  await page.click("#recordBtn");
  await page.waitForFunction(() => !document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 15000 });
  const words = await page.$$eval("#transcript .line:not(.interim) .words", (nodes) => nodes.map((n) => n.textContent));
  assert.match(toastText, /改用浏览器内模型/);
  assert.ok(words.length >= 1 && words.every((w) => w.startsWith("本地识别")), `回退到浏览器内模型：${words.join(" | ")}`);
  assert.equal(cloud, 0, "填了云端 Key 也不会回退到云端");
  assert.deepEqual(problems, []);
  results.push({ 场景: "本机服务 → 浏览器内模型回退", 结果: `字幕 ${words.length} 段来自浏览器内模型；云端请求 0 次` });
  await context.close();
}

// ---------- 3d. 模型下载失败：原因留在模型行里，可换下载源重试 ----------
useMockWorker = false;
{
  const { context, page } = await newPage();
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "local");
  const row = '.local-model[data-model="onnx-community/whisper-tiny"]';
  await page.click(`${row} button`);
  await page.waitForSelector(`${row} .lm-error`, { timeout: 30000 });
  const error = await page.textContent(`${row} .lm-error`);
  assert.match(error, /下载失败/);
  assert.match(error, /HF-Mirror/, "提供换下载源重试");
  await page.click(`${row} .lm-error button`);
  assert.equal(await page.inputValue("#localHost"), "https://hf-mirror.com/");
  results.push({ 场景: "下载失败恢复", 结果: error.slice(0, 50) + "…" });
  await context.close();
}
useMockWorker = true;

// ---------- 4. 共享音频：浏览器识别模式下给出明确指引 ----------
{
  const { context, page } = await newPage();
  await page.selectOption("#audioSource", "system");
  assert.equal(await page.isVisible("#systemAudioHint"), true);
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "browser");
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  await page.click("#recordBtn");
  const support = await page.textContent("#speechSupport");
  assert.ok(/本地模型|云端/.test(support) && (await page.isVisible("#modal")), "共享音频 + 浏览器识别时引导到本地模型/云端");
  results.push({ 场景: "系统音频 + 浏览器识别", 结果: support.slice(0, 50) + "…" });
  await context.close();
}

await browser.close();
server.close();
console.table(results);
console.log("local-asr e2e: OK");
