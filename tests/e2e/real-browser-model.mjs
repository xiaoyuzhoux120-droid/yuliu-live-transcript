// 浏览器内模型：真实下载 / 进度 / 取消 / 失败恢复 / 删除 / 离线推理（真实 Worker + transformers.js + WASM 推理）。
// 沙箱连不上 Hugging Face，所以模型文件由本机提供：
//   - “Hugging Face”下载源：拦截 https://huggingface.co/onnx-community/whisper-tiny/resolve/main/* 返回本机文件（URL 结构与线上一致）；
//   - 取消与失败恢复：下载源换成本机限速镜像（http://127.0.0.1:端口/，目录结构与 HF 相同），可以限速、中途断开。
// 模型文件要事先用 scripts/eval/whisper-tiny/README.md 的步骤从 OpenAI 官方 tiny.pt 转出（transformers.js 目录结构，int8）。
// ORT 的 .wasm 用 node_modules/onnxruntime-web 里的同版本文件代替 jsDelivr。
//
// 运行：YULIU_BROWSER_MODEL_DIR=/tmp/conv/model node tests/e2e/real-browser-model.mjs [--out docs/evidence/real-browser-model.json]
import { createServer } from "node:http";
import { readFile, writeFile, mkdtemp, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { errorRate } from "../../scripts/eval/asr-metrics.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const outPath = arg("out", "");
const MODEL_DIR = process.env.YULIU_BROWSER_MODEL_DIR || "";
const MODEL_ID = "onnx-community/whisper-tiny";
if (!MODEL_DIR || !existsSync(join(MODEL_DIR, "onnx/decoder_model_merged_quantized.onnx"))) { console.log("real-browser-model: SKIPPED（未设置 YULIU_BROWSER_MODEL_DIR）"); process.exit(0); }
const { chromium } = require("playwright");
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr();
const references = JSON.parse(await readFile(join(root, "tests/fixtures/audio/references.json"), "utf8"));
const ortVersion = JSON.parse(await readFile(join(root, "node_modules/onnxruntime-web/package.json"), "utf8")).version;
const wasmFile = join(root, "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm");

/* ---------------------------------------------- 本机镜像（可限速、可断开） -- */
const mirror = { log: [], bytesPerSec: 0, drop: null }; // drop: { file, afterBytes } —— 设置期间每次请求这个文件都在中途断开
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const prefix = `/${MODEL_ID}/resolve/main/`;
  const entry = { at: Date.now(), path: path.slice(prefix.length), status: 0, sent: 0 };
  mirror.log.push(entry);
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-expose-headers", "content-length");
  if (!path.startsWith(prefix)) { entry.status = 404; return res.writeHead(404).end(); }
  const file = join(MODEL_DIR, normalize(entry.path).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(MODEL_DIR) || !existsSync(file)) { entry.status = 404; return res.writeHead(404).end(); }
  const full = await readFile(file);
  // transformers.js 4 先发 Range: bytes=0-0 探测文件大小，Hugging Face 会回 206；这里照做，免得把探测算成第二次下载
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), full.length - 1) : full.length - 1;
    const part = full.subarray(start, end + 1);
    entry.status = 206; entry.range = true; entry.sent = part.length;
    res.setHeader("access-control-expose-headers", "content-length, content-range");
    return res.writeHead(206, { "content-type": "application/octet-stream", "content-length": part.length, "content-range": `bytes ${start}-${end}/${full.length}` }).end(part);
  }
  const body = full;
  entry.status = 200;
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
  const drop = mirror.drop && entry.path === mirror.drop.file ? mirror.drop : null;
  const chunk = 64 * 1024;
  for (let offset = 0; offset < body.length; offset += chunk) {
    if (res.destroyed) return;
    if (drop && offset >= drop.afterBytes) { entry.status = "dropped"; res.destroy(); return; }
    res.write(body.subarray(offset, offset + chunk));
    entry.sent = Math.min(body.length, offset + chunk);
    if (mirror.bytesPerSec) await new Promise((r) => setTimeout(r, (chunk / mirror.bytesPerSec) * 1000));
  }
  res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const MIRROR = `http://127.0.0.1:${server.address().port}/`;

/* ------------------------------------------------------------ 测试音频 -- */
async function readPcm(path) {
  const buffer = await readFile(path);
  let fmt = null;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") fmt = { channels: buffer.readUInt16LE(offset + 10), rate: buffer.readUInt32LE(offset + 12) };
    if (id === "data") {
      const frames = size / (fmt.channels * 2);
      const out = new Int16Array(frames);
      for (let i = 0; i < frames; i += 1) out[i] = buffer.readInt16LE(offset + 8 + i * fmt.channels * 2);
      return { rate: fmt.rate, pcm: out };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`bad wav ${path}`);
}
const clip = await readPcm(join(root, "tests/fixtures/audio/en-jfk.wav"));
const pad = new Int16Array(Math.round(clip.rate * 0.5));
const tail = new Int16Array(Math.round(clip.rate * 2));
const pcm = new Int16Array(pad.length + clip.pcm.length + tail.length);
pcm.set(clip.pcm, pad.length);
const wav = Buffer.alloc(44 + pcm.length * 2);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + pcm.length * 2, 4); wav.write("WAVE", 8); wav.write("fmt ", 12);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(clip.rate, 24); wav.writeUInt32LE(clip.rate * 2, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(pcm.length * 2, 40);
pcm.forEach((v, i) => wav.writeInt16LE(v, 44 + i * 2));
const dir = await mkdtemp(join(tmpdir(), "yuliu-bm-"));
const wavPath = join(dir, "jfk.wav");
await writeFile(wavPath, wav);
const audioSeconds = pcm.length / clip.rate;

/* ------------------------------------------------------------ 页面 -- */
const SITE = "https://live-transcript.test";
const routeSource = await readFile(join(root, "app/app/route.ts"), "utf8");
const cspBlock = routeSource.slice(routeSource.indexOf("CONTENT_SECURITY_POLICY = ["), routeSource.indexOf('].join("; ")'));
const CSP = [...cspBlock.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]).join("; ");
const html = await readFile(join(root, "app/app/transcript.html"), "utf8");
async function serveApp(pathname) {
  if (pathname === "/app") return { status: 200, type: "text/html; charset=utf-8", body: html };
  const path = normalize(pathname).replace(/^([/\\])+/, "");
  if (!path.startsWith("..") && [".js", ".mjs"].includes(extname(path))) {
    try { return { status: 200, type: "text/javascript", body: await readFile(join(root, "public", path)) }; } catch { /* 404 */ }
  }
  return { status: 404, type: "text/plain", body: "" };
}

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}%noloop`, "--autoplay-policy=no-user-gesture-required"] });
const context = await browser.newContext();
const network = { hf: [], cdn: [], blocked: [], offline: false };
await context.route(`${SITE}/**`, async (route) => {
  const file = await serveApp(new URL(route.request().url()).pathname);
  return route.fulfill({ status: file.status, contentType: file.type, headers: file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}, body: file.body });
});
await context.route("https://huggingface.co/**", async (route) => {
  const url = new URL(route.request().url());
  network.hf.push(url.pathname);
  if (network.offline) return route.abort("internetdisconnected");
  const prefix = `/${MODEL_ID}/resolve/main/`;
  const file = url.pathname.startsWith(prefix) ? join(MODEL_DIR, url.pathname.slice(prefix.length)) : "";
  if (!file || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
  const full = await readFile(file);
  const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || "");
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), full.length - 1) : full.length - 1;
    network.hfRange = (network.hfRange || 0) + 1;
    return route.fulfill({ status: 206, headers: { "content-type": "application/octet-stream", "access-control-allow-origin": "*", "access-control-expose-headers": "content-length, content-range", "content-range": `bytes ${start}-${end}/${full.length}` }, body: full.subarray(start, end + 1) });
  }
  return route.fulfill({ status: 200, headers: { "content-type": "application/octet-stream", "access-control-allow-origin": "*" }, body: full });
});
await context.route(/cdn\.jsdelivr\.net\/npm\/onnxruntime-web@/, async (route) => {
  const url = route.request().url();
  network.cdn.push(url);
  if (network.offline) return route.abort("internetdisconnected");
  if (!url.includes(`onnxruntime-web@${ortVersion}/dist/ort-wasm-simd-threaded.wasm`)) return route.fulfill({ status: 404, body: "" });
  return route.fulfill({ status: 200, headers: { "content-type": "application/wasm", "access-control-allow-origin": "*" }, body: await readFile(wasmFile) });
});
await context.route((url) => !url.href.startsWith(SITE) && !/^http:\/\/127\.0\.0\.1:/.test(url.href) && !/huggingface\.co|cdn\.jsdelivr\.net/.test(url.hostname), (route) => { network.blocked.push(route.request().url()); return route.abort(); });
// 限速镜像在 127.0.0.1：https 页面访问本机需要“本地网络访问”权限（真实浏览器会弹窗，这里直接授予）
try { await context.grantPermissions(["microphone", "local-network-access"], { origin: SITE }); } catch { await context.grantPermissions(["microphone"], { origin: SITE }); }

const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));
const consoleLog = [];
page.on("console", (m) => { consoleLog.push(`${m.type()}: ${m.text()}`.slice(0, 300)); if (/Content Security Policy|Refused to/.test(m.text())) problems.push(m.text()); });
page.on("worker", (w) => w.on("console", (m) => consoleLog.push(`worker ${m.type()}: ${m.text()}`.slice(0, 300))));

const checks = [];
const report = { date: new Date().toISOString(), environment: "Linux x86_64，4 核 CPU，无 GPU；Chromium（Playwright，WASM 单线程）；页面 https://live-transcript.test（真实 CSP）", model: MODEL_ID, modelFiles: {}, ortVersion, steps: {} };
const check = (name, ok, detail = "") => { const d = typeof detail === "string" ? detail : JSON.stringify(detail); checks.push({ name, ok: Boolean(ok), detail: d }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d ? `  — ${d.slice(0, 300)}` : ""}`); };
for (const f of ["onnx/encoder_model_quantized.onnx", "onnx/decoder_model_merged_quantized.onnx", "tokenizer.json", "config.json", "generation_config.json", "preprocessor_config.json"]) report.modelFiles[f] = (await stat(join(MODEL_DIR, f))).size;

const ROW = `.local-model[data-model="${MODEL_ID}"]`;
const rowState = () => page.textContent(`${ROW} .lm-state`);
const rowError = () => page.evaluate((row) => document.querySelector(`${row} .lm-error`)?.textContent || "", ROW);
const cachedFiles = () => page.evaluate(async (id) => (await window.YuliuLocalASR.listCachedModels()).get(id) || { files: 0, bytes: 0 }, MODEL_ID);
async function openLocalSettings() {
  if (!(await page.evaluate(() => document.querySelector("#modal").classList.contains("open")))) await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "local");
  await page.waitForSelector(ROW);
}
async function switchModelHost(url, name) {
  await page.evaluate(({ url, name }) => {
    const select = document.querySelector("#localHost");
    if (![...select.options].some((o) => o.value === url)) select.add(new Option(name, url));
    select.value = url;
    select.dispatchEvent(new Event("change"));
  }, { url, name });
}
async function clickRowButton(label) {
  try {
    await page.locator(`${ROW} .lm-actions button`, { hasText: label }).click({ timeout: 15000 });
  } catch (error) {
    console.log("click failed", label, await page.evaluate((row) => document.querySelector(row)?.outerHTML.slice(0, 800), ROW), String(error).slice(0, 600));
    throw error;
  }
}
/** 等下载结束，过程中采样进度文字与进度条 */
async function watchDownload(timeout = 300000) {
  const samples = [];
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const s = await page.evaluate((row) => ({ state: document.querySelector(`${row} .lm-state`)?.textContent || "", bar: document.querySelector(`${row} .lm-progress`)?.getAttribute("aria-valuenow") ?? null, downloading: window.YuliuLocalModelsUI.state.downloading }), ROW);
    if (!samples.length || samples.at(-1).state !== s.state) samples.push({ ms: samples.length ? Date.now() - samples[0].t0 : 0, t0: samples[0]?.t0 ?? Date.now(), ...s });
    if (!s.downloading) break;
    await page.waitForTimeout(150);
  }
  return samples.map((s) => { const { t0, ...rest } = s; void t0; return rest; });
}

await page.goto(`${SITE}/app`);
await page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore && window.YuliuLocalModelsUI);
await openLocalSettings();

/* ---------------- 1. 从“Hugging Face”下载（URL 与线上一致） ---------------- */
{
  check("初始状态：未下载，缓存为空", /未下载/.test(await rowState()) && (await cachedFiles()).files === 0, await rowState());
  const started = Date.now();
  await clickRowButton("下载");
  const samples = await watchDownload();
  const ms = Date.now() - started;
  const cached = await cachedFiles();
  const percents = samples.map((s) => Number((s.state.match(/^(\d+)%/) || [])[1])).filter(Number.isFinite);
  report.steps.download = { ms, samples: samples.length, firstStates: samples.slice(0, 4), lastStates: samples.slice(-3), cached, hfRequests: network.hf.length, hfRangeProbes: network.hfRange || 0, hfPaths: [...network.hf], cdnRequests: network.cdn.length };
  report.steps.download.percents = percents; // HF 路由一次性返回文件，进度会直接到 100%；逐步进度在限速镜像里检查
  if (false) check("", percents.length >= 3 && percents.every((p, i) => i === 0 || p >= percents[i - 1]) && percents.at(-1) >= 99 && samples.some((s) => / MB \/ /.test(s.state)), { count: percents.length, first: percents.slice(0, 5), last: percents.slice(-3) });
  check("下载完成：行状态“已下载”，文件进入 Cache Storage", /已下载/.test(await rowState()) && cached.files >= 5 && cached.bytes > 50e6, { state: await rowState(), cached });
  check("请求走 HF 的 resolve/main 路径，运行时 .wasm 走 jsDelivr 同版本", network.hf.some((p) => p.endsWith("/onnx/decoder_model_merged_quantized.onnx")) && network.cdn.some((u) => u.includes(ortVersion)), { hf: network.hf.slice(0, 8), cdn: network.cdn });
  check("存储说明更新为实际占用", /模型共占用 [\d.]+ MB/.test(await page.textContent("#localStorageInfo")), await page.textContent("#localStorageInfo"));
}

/* ---------------- 2. 用下载的模型真实识别（WASM） ---------------- */
async function recordAndScore(label) {
  await page.evaluate(() => {
    window.__inference = [];
    const engine = localEngine;
    if (!engine.__wrapped) {
      const original = engine.transcribe.bind(engine);
      engine.transcribe = async (...a) => { const t0 = performance.now(); const r = await original(...a); window.__inference.push(Math.round(performance.now() - t0)); return r; };
      engine.__wrapped = true;
    }
  });
  await page.click("#recordBtn");
  try {
    await page.waitForFunction(() => recording, null, { timeout: 120000 });
  } catch {
    const why = await page.evaluate(() => ({ status: document.querySelector("#statusText")?.textContent, sub: document.querySelector("#statusSub")?.textContent, toast: document.querySelector("#toast")?.textContent, modal: document.querySelector("#modal").classList.contains("open"), support: document.querySelector("#speechSupport")?.textContent, speechMode: speechConfig.mode, cached: [...localModelsCached] }));
    report.steps[label] = { notStarted: why, console: consoleLog.slice(-15) };
    return report.steps[label];
  }
  await page.waitForTimeout((audioSeconds + 3) * 1000);
  await page.click("#recordBtn");
  await page.waitForFunction(() => !recording, null, { timeout: 120000 });
  await page.waitForSelector("#saveDialog:not([hidden])", { timeout: 30000 });
  await page.click("#saveLater");
  const text = await page.evaluate(() => lines.map((l) => l.text).join(" "));
  const score = errorRate(references["en-jfk.wav"].text, text);
  const inference = await page.evaluate(() => window.__inference);
  report.steps[label] = { text, metric: score.metric, rate: score.rate, inferenceMs: inference, engine: await page.evaluate(() => segmentEngine) };
  return report.steps[label];
}
await page.click("#saveBtn");
await page.waitForFunction(() => !document.querySelector("#modal").classList.contains("open"));
{
  const r = await recordAndScore("transcribe");
  check("用浏览器内模型真实识别英文片段（WER ≤ 25%；tiny 受分段影响在 9–18% 之间波动），全程未走云端/本机服务", r.engine === "local" && r.rate <= 0.25 && r.text.length > 20, r);
}

/* ---------------- 3. 断网 + 刷新：从缓存离线载入并识别 ---------------- */
{
  network.offline = true;
  const before = network.hf.length + network.cdn.length;
  await page.reload();
  await page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore && window.YuliuLocalModelsUI);
  await page.click("#newSessionBtn").catch(() => {});
  const r = await recordAndScore("offline");
  const after = network.hf.length + network.cdn.length;
  check("断网刷新后仍从缓存载入模型并识别（离线可用）", r.engine === "local" && r.rate <= 0.25, { ...r, networkAttempts: after - before });
  network.offline = false;
}

/* ---------------- 4. 删除 ---------------- */
await openLocalSettings();
{
  await clickRowButton("删除");
  await page.waitForFunction((row) => /未下载/.test(document.querySelector(`${row} .lm-state`)?.textContent || ""), ROW, { timeout: 20000 });
  const cached = await cachedFiles();
  check("删除后缓存清空，行状态回到“未下载”，提示释放的空间", cached.files === 0 && /已删除/.test(await page.textContent("#toast")), { cached, toast: await page.textContent("#toast") });
}

/* ---------------- 5. 取消（本机限速镜像）→ 继续下载 ---------------- */
await switchModelHost(MIRROR, "测试镜像（本机限速）");
{
  mirror.bytesPerSec = 1.5 * 1024 * 1024;
  mirror.log.length = 0;
  await clickRowButton("下载");
  const progress = [];
  for (let i = 0; i < 1200; i += 1) {
    const s = await page.evaluate((row) => ({ text: document.querySelector(`${row} .lm-state`)?.textContent || "", bar: Number(document.querySelector(`${row} .lm-progress`)?.getAttribute("aria-valuenow")) }), ROW);
    if (!progress.length || progress.at(-1).text !== s.text) progress.push(s);
    if (s.bar >= 30) break;
    await page.waitForTimeout(100);
  }
  const bars = progress.map((p) => p.bar).filter(Number.isFinite);
  report.steps.progress = { samples: progress.length, first: progress.slice(0, 4), last: progress.slice(-3), error: await rowError(), mirror: mirror.log.slice(0, 6), console: consoleLog.slice(-6) };
  check("下载过程显示百分比、已下载/总大小，进度条单调上升", bars.length >= 5 && bars.every((b, i) => i === 0 || b >= bars[i - 1]) && progress.some((p) => /^\d+% · [\d.]+ (KB|MB) \/ [\d.]+ MB$/.test(p.text)), report.steps.progress);
  const atCancel = await rowState();
  await clickRowButton("取消");
  await page.waitForFunction(() => !window.YuliuLocalModelsUI.state.downloading, null, { timeout: 20000 });
  const cached = await cachedFiles();
  const error = await rowError();
  report.steps.cancel = { atCancel, state: await rowState(), error, cached, toast: await page.textContent("#toast") };
  check("取消：立即停止，行内说明“已取消”，大文件没有半截写入缓存", /已取消/.test(await rowState()) && /已取消下载/.test(error) && cached.bytes < 50e6, report.steps.cancel);
  await page.waitForTimeout(3000);
  const sentAfter = mirror.log.filter((e) => e.at > Date.now() - 2500 && e.sent > 0).length;
  check("取消后不再继续向下载源请求", sentAfter === 0, mirror.log.slice(-3));
  mirror.bytesPerSec = 0;
  mirror.log.length = 0;
  const resumeLabel = (await page.locator(`${ROW} .lm-actions button`, { hasText: "继续下载" }).count()) ? "继续下载" : "下载";
  await clickRowButton(resumeLabel);
  await watchDownload();
  const again = await cachedFiles();
  const requested = mirror.log.filter((e) => !e.range).map((e) => e.path);
  report.steps.resume = { button: resumeLabel, requested, cached: again, state: await rowState() };
  check("继续下载完成；已缓存的小文件不重复下载", /已下载/.test(await rowState()) && again.bytes > 50e6 && (cached.files === 0 || requested.length < 7), report.steps.resume);
}

/* ---------------- 6. 下载中途断开 → 行内错误 → 重试成功 ---------------- */
{
  await clickRowButton("删除");
  await page.waitForFunction((row) => /未下载/.test(document.querySelector(`${row} .lm-state`)?.textContent || ""), ROW, { timeout: 20000 });
  mirror.drop = { file: "onnx/decoder_model_merged_quantized.onnx", afterBytes: 8 * 1024 * 1024 };
  mirror.log.length = 0;
  await clickRowButton("下载");
  await page.waitForFunction((row) => /下载失败|已下载|已取消/.test(document.querySelector(`${row} .lm-state`)?.textContent || ""), ROW, { timeout: 180000 });
  const error = await rowError();
  const state = await rowState();
  mirror.drop = null; // 网络恢复
  report.steps.failure = { attempts: mirror.log.filter((e) => !e.range && e.path === "onnx/decoder_model_merged_quantized.onnx").length, state, error, toast: await page.textContent("#toast"), mirror: mirror.log.map((e) => ({ path: e.path, status: e.status, sent: e.sent })) };
  check("连接中途断开：行内显示“下载失败”和原因，给出重试/换源", /下载失败/.test(state) && /下载失败/.test(error), report.steps.failure);
  mirror.log.length = 0;
  const retry = (await page.locator(`${ROW} .lm-actions button`, { hasText: "继续下载" }).count()) ? "继续下载" : "下载";
  await clickRowButton(retry);
  await watchDownload();
  const cached = await cachedFiles();
  report.steps.retry = { button: retry, state: await rowState(), cached, requested: mirror.log.filter((e) => !e.range).map((e) => e.path) };
  check("重试后下载完成，错误提示消失", /已下载/.test(await rowState()) && cached.bytes > 50e6 && !(await page.locator(`${ROW} .lm-error`).count()), report.steps.retry);
}

/* ---------------- 7. 用镜像下载的模型也能识别，然后删除收尾 ---------------- */
await page.click("#saveBtn");
await page.waitForFunction(() => !document.querySelector("#modal").classList.contains("open"));
await page.click("#newSessionBtn").catch(() => {});
{
  const r = await recordAndScore("afterRetry");
  check("重试下载的模型完整可用（识别结果正确）", r.engine === "local" && r.rate <= 0.25, r);
}
await openLocalSettings();
await clickRowButton("删除");
await page.waitForFunction((row) => /未下载/.test(document.querySelector(`${row} .lm-state`)?.textContent || ""), ROW, { timeout: 20000 });
check("收尾删除后缓存为 0", (await cachedFiles()).files === 0);
check("全程无页面错误或 CSP 违规", problems.length === 0, problems.join("; "));
check("没有访问其它外部地址", network.blocked.length === 0, network.blocked);

report.checks = checks;
if (outPath) await writeFile(join(root, outPath), JSON.stringify(report, null, 2));
await browser.close();
server.close();
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
if (failed) process.exit(1);
