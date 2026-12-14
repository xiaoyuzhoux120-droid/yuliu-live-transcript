// 端到端：用真实 Whisper 模型跑完整转写链路（不调用任何付费服务）
//
//   Chromium 假麦克风播放测试音频 → 工作台（真实 CSP）按停顿分段 → 16 kHz WAV
//   → 语流本机服务 yuliu-local（CORS 白名单）→ sherpa-onnx Whisper（真实推理）→ 字幕
//
// 三种验收分开报告，互不替代：
//   1. 链路可用性（会让测试失败）：每段请求 200、出现非空字幕、无页面错误/CSP 违规；
//      白名单外 https 站点诊断为 CORS；本机页面诊断正常。
//   2. 准确率（只报告，默认不让测试失败）：对照 tests/fixtures/audio/references.json，
//      英文 WER / 中文 CER / 中英混说 MER，分“严格”（繁体算错）和“简繁归一”两种；
//      另测“整段识别（不分段）”，把模型本身的错误和分段造成的错误分开。
//      设 YULIU_ACCURACY_GATE=1 时未达标会让测试失败。
//   3. 延迟（只报告）：上游推理、本机服务转发、浏览器解码、分段等待、最终字幕延迟分开记录。
//
// 需要（缺任何一项就跳过并说明，不算失败）：
//   YULIU_SHERPA_MODEL_DIR  解压后的 sherpa-onnx-whisper-* 目录；可用逗号分隔多个，逐个测
//   YULIU_SHERPA_PYTHON     装了 sherpa-onnx、numpy 的 python（默认 python3）
// 运行：YULIU_SHERPA_MODEL_DIR=... node tests/e2e/real-asr-chain.mjs [--out 结果.json]
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, extname, normalize, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { loadConfig } from "../../scripts/local-service/config.mjs";
import { createLocalService } from "../../scripts/local-service/yuliu-local.mjs";
import { errorRate, stats } from "../../scripts/eval/asr-metrics.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modelDirs = (process.env.YULIU_SHERPA_MODEL_DIR || "").split(",").map((s) => s.trim()).filter(Boolean);
const python = process.env.YULIU_SHERPA_PYTHON || "python3";
const accuracyGate = process.env.YULIU_ACCURACY_GATE === "1";
const outIndex = process.argv.indexOf("--out");
const outPath = outIndex > 0 ? process.argv[outIndex + 1] : "";

// 准确率目标（会议字幕“基本可读”的经验线；真机建议用 base/small 以上）
const TARGETS = { WER: 0.15, CER: 0.15, MER: 0.2 };

function skip(reason) {
  console.log(`real-asr-chain: SKIPPED（${reason}）`);
  process.exit(0);
}
if (!modelDirs.length || !modelDirs.every((dir) => existsSync(dir))) skip("未设置 YULIU_SHERPA_MODEL_DIR，见 docs/测试与验收.md");
if (spawnSync(python, ["-c", "import sherpa_onnx, numpy"], { stdio: "ignore" }).status !== 0) skip(`${python} 里没有 sherpa-onnx / numpy`);

const { chromium } = require("playwright");
const { Converter } = await import("opencc-js");
const toSimplified = Converter({ from: "tw", to: "cn" });
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr();
const references = JSON.parse(await readFile(join(root, "tests/fixtures/audio/references.json"), "utf8"));

const freePort = async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

/* ------------------------------------------------------------ 音频 -- */

// 按块解析 WAV（有的文件在 data 前还有 LIST 等块，不能假定 44 字节文件头）
async function readWav(path) {
  const buffer = await readFile(path);
  let fmt = null;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") fmt = { channels: buffer.readUInt16LE(offset + 10), rate: buffer.readUInt32LE(offset + 12) };
    if (id === "data") {
      const frames = size / (fmt.channels * 2);
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) samples[i] = buffer.readInt16LE(offset + 8 + i * fmt.channels * 2) / 32768;
      return { rate: fmt.rate, samples, seconds: frames / fmt.rate };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`${path} 不是有效的 WAV`);
}

/** 用 20 ms 帧能量找最后一个语音帧（> 峰值的 5%），作为“说完话”的时刻 */
function speechEndSeconds({ rate, samples }) {
  const frame = Math.round(rate * 0.02);
  const energies = [];
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j += 1) sum += samples[j] * samples[j];
    energies.push(Math.sqrt(sum / frame));
  }
  const threshold = Math.max(...energies) * 0.05;
  let last = 0;
  energies.forEach((e, index) => { if (e > threshold) last = index; });
  return ((last + 1) * frame) / rate;
}

/* ------------------------------------------------------- 页面与服务 -- */

const routeSource = await readFile(join(root, "app/app/route.ts"), "utf8");
const cspBlock = routeSource.slice(routeSource.indexOf("CONTENT_SECURITY_POLICY = ["), routeSource.indexOf('].join("; ")'));
const CSP = [...cspBlock.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]).join("; ");
const html = await readFile(join(root, "app/app/transcript.html"), "utf8");
const types = { ".js": "text/javascript", ".mjs": "text/javascript" };
async function serveApp(pathname) {
  if (pathname === "/app") return { status: 200, type: "text/html; charset=utf-8", body: html };
  const path = normalize(pathname).replace(/^([/\\])+/, "");
  if (!path.startsWith("..") && types[extname(path)]) {
    try { return { status: 200, type: types[extname(path)], body: await readFile(join(root, "public", path)) }; } catch { /* 404 */ }
  }
  return { status: 404, type: "text/plain", body: "" };
}

// 页面内打点：开麦时刻、每段录音停止、每次识别请求的起止与返回、字幕出现时刻（都用 performance.now）
const TRACE_SCRIPT = () => {
  const trace = { gum: null, stops: [], requests: [], captions: [] };
  window.__trace = trace;
  const media = navigator.mediaDevices;
  const original = media.getUserMedia.bind(media);
  media.getUserMedia = async (...args) => {
    const stream = await original(...args);
    trace.gum = performance.now();
    return stream;
  };
  const stop = MediaRecorder.prototype.stop;
  MediaRecorder.prototype.stop = function (...args) {
    if (this.state === "recording") trace.stops.push(performance.now());
    return stop.apply(this, args);
  };
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = String(input?.url || input);
    if (!url.includes("/v1/audio/transcriptions")) return fetchOriginal(input, init);
    const entry = { start: performance.now() };
    trace.requests.push(entry);
    const response = await fetchOriginal(input, init);
    entry.end = performance.now();
    entry.status = response.status;
    entry.body = await response.clone().json().catch(() => ({}));
    return response;
  };
  // 每 20 ms 检查一次新出现的字幕（分辨率 20 ms，足够延迟统计）
  setInterval(() => {
    const lines = document.querySelectorAll("#transcript .line:not(.interim) .words");
    while (trace.captions.length < lines.length) trace.captions.push({ at: performance.now(), text: lines[trace.captions.length].textContent.trim() });
  }, 20);
};

const SITE = "https://live-transcript.test";
const appServer = createServer(async (request, response) => {
  const file = await serveApp(new URL(request.url, "http://x").pathname);
  response.writeHead(file.status, { "content-type": file.type, ...(file.status === 200 && file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}) });
  response.end(file.body);
});
const appPort = await freePort();
await new Promise((resolve) => appServer.listen(appPort, "127.0.0.1", resolve));
const LOCAL = `http://127.0.0.1:${appPort}`;

async function openPage(browser, origin) {
  const context = await browser.newContext();
  // 不联网：拦截一切外部请求；“线上站点”由本进程直接提供页面
  await context.route((url) => !/^http:\/\/127\.0\.0\.1:/.test(url.href) && !url.href.startsWith(origin), (route) => route.fulfill({ status: 404, body: "offline" }));
  if (!origin.startsWith("http://127.0.0.1")) {
    await context.route(`${origin}/**`, async (route) => {
      const file = await serveApp(new URL(route.request().url()).pathname);
      return route.fulfill({ status: file.status, contentType: file.type, headers: file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}, body: file.body });
    });
  }
  try { await context.grantPermissions(["microphone", "local-network-access"], { origin }); } catch { await context.grantPermissions(["microphone"], { origin }); }
  await context.addInitScript(TRACE_SCRIPT);
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy|Refused to/.test(message.text())) problems.push(message.text()); });
  await page.goto(`${origin}/app`);
  return { context, page, problems };
}

async function configureLocalServer(page, url) {
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", url);
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
  // 翻译关闭：只测转写链路
  await page.evaluate(() => {
    const toggle = document.querySelector("#translateToggle");
    if (toggle.checked) { toggle.checked = false; toggle.dispatchEvent(new Event("change", { bubbles: true })); }
  });
}

function scoreText(reference, text) {
  const strict = errorRate(reference, text);
  const folded = errorRate(reference, text, { toSimplified });
  return { metric: strict.metric, strict: strict.rate, simplified: folded.rate, detail: { n: folded.n, S: folded.S, D: folded.D, I: folded.I }, target: TARGETS[strict.metric], pass: folded.rate <= TARGETS[strict.metric] };
}

const round = (x) => (Number.isFinite(x) ? Math.round(x) : null);
const pct = (x) => `${(x * 100).toFixed(1)}%`;

/* ------------------------------------------------------------ 运行 -- */

const fixtures = ["en-jfk.wav", "mixed-zh-en.wav", "zh-plan.wav"];
const report = { date: new Date().toISOString(), environment: "Linux x86_64，4 核 CPU，无 GPU；sherpa-onnx int8，2 线程；Chromium（Playwright）", targets: TARGETS, models: [] };
const failures = [];

for (const modelDir of modelDirs) {
  const modelName = basename(modelDir.replace(/\/+$/, ""));
  const asrPort = await freePort();
  const asr = spawn(python, [join(root, "scripts/local-service/sherpa_asr_server.py"), "--model-dir", modelDir, "--port", String(asrPort)], { stdio: ["ignore", "pipe", "pipe"] });
  const loadStarted = Date.now();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sherpa 识别服务 120 秒内没有启动")), 120000);
    asr.stdout.on("data", (chunk) => { if (/识别服务/.test(String(chunk))) { clearTimeout(timer); resolve(); } });
    asr.on("exit", (code) => { clearTimeout(timer); reject(new Error(`sherpa 识别服务退出：${code}`)); });
  });
  const modelLoadMs = Date.now() - loadStarted;

  const gatewayPort = await freePort();
  const { config, errors } = loadConfig({ YULIU_PORT: String(gatewayPort), YULIU_ASR_URL: `http://127.0.0.1:${asrPort}/inference`, YULIU_OLLAMA_URL: "off", YULIU_ALLOWED_ORIGINS: SITE });
  assert.deepEqual(errors, []);
  const gateway = createLocalService(config);
  await new Promise((resolve) => gateway.listen(gatewayPort, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${gatewayPort}/v1/audio/transcriptions`;
  const modelReport = { model: modelName, modelLoadMs, fixtures: [], checks: [] };

  try {
    for (const file of fixtures) {
      const wavPath = join(root, "tests/fixtures/audio", file);
      const wav = await readWav(wavPath);
      const speechEnd = speechEndSeconds(wav);
      const reference = references[file].text;

      // 整段识别（不经过浏览器分段）：只看模型本身
      const whole = new FormData();
      whole.append("file", new Blob([await readFile(wavPath)], { type: "audio/wav" }), file);
      const wholeResult = await (await fetch(serverUrl, { method: "POST", body: whole })).json();

      const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}%noloop`] });
      try {
        const { page, problems } = await openPage(browser, SITE);
        await page.selectOption("#sourceLang", "auto");
        await configureLocalServer(page, serverUrl);
        await page.click("#recordBtn");
        await page.waitForFunction(() => document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 40000 });
        await page.waitForTimeout(wav.seconds * 1000 + 1500);
        await page.click("#recordBtn");
        await page.waitForFunction(() => !document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 30000 });
        const trace = await page.evaluate(() => window.__trace);
        const text = trace.captions.map((c) => c.text).join(" ");

        // 1. 链路可用性
        const available = trace.requests.length >= 1 && trace.requests.every((r) => r.status === 200) && trace.captions.length >= 1 && text.length > 0 && problems.length === 0;
        if (!available) failures.push(`${modelName} ${file}：链路不可用 ${JSON.stringify({ statuses: trace.requests.map((r) => r.status), bodies: trace.requests.map((r) => r.body), captions: trace.captions.length, problems })}`);

        // 2. 准确率
        const chainScore = scoreText(reference, text);
        const wholeScore = scoreText(reference, wholeResult.text || "");
        if (accuracyGate && !chainScore.pass) failures.push(`${modelName} ${file}：准确率未达标 ${chainScore.metric}=${pct(chainScore.simplified)}`);

        // 3. 延迟：假麦克风从开麦（getUserMedia 返回）时开始播放文件，以此对齐音频时间轴（近似，误差为采集启动的几十毫秒）
        const speechEndAt = trace.gum + speechEnd * 1000;
        const segments = trace.requests.map((request, index) => {
          const stopAt = trace.stops[index];
          return {
            stopAt,
            browserPrepMs: round(request.start - stopAt), // 解码成 PCM + 编码 WAV
            requestMs: round(request.end - request.start), // 浏览器 → 本机服务 → 上游 → 返回
            upstreamMs: round(request.body.duration_ms), // 本机服务等待上游
            inferenceMs: round(request.body.inference_ms), // 上游自报的推理时间
            gatewayAndNetworkMs: round(request.end - request.start - (request.body.inference_ms ?? 0)),
            text: request.body.text,
          };
        });
        const last = segments.at(-1) || {};
        const latency = {
          segments: segments.length,
          lastSegmentWaitMs: last.stopAt ? round(last.stopAt - speechEndAt) : null, // 说完话 → 最后一段被切下（VAD 等到足够长的静音）
          // 说完话 → 最后一段识别结果返回（返回后同一任务内渲染成字幕；有的段会并入上一行，所以不按“新行出现”计）
          finalCaptionMs: trace.requests.length ? round(trace.requests.at(-1).end - speechEndAt) : null,
          firstCaptionMs: trace.captions.length ? round(trace.captions[0].at - trace.gum) : null, // 开麦 → 第一条字幕
          perSegment: segments.map((segment) => { const rest = { ...segment }; delete rest.stopAt; return rest; }),
        };
        modelReport.fixtures.push({
          file,
          seconds: Number(wav.seconds.toFixed(2)),
          speechEndSeconds: Number(speechEnd.toFixed(2)),
          reference,
          available,
          chain: { text, ...chainScore },
          wholeFile: { text: wholeResult.text, ...wholeScore, upstreamMs: wholeResult.duration_ms, inferenceMs: wholeResult.inference_ms },
          latency,
        });
      } finally {
        await browser.close();
      }
    }

    // 白名单外的 https 站点：诊断应指出 CORS，且不会开始录音
    {
      const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
      try {
        const { page } = await openPage(browser, "https://not-allowed.test");
        await configureLocalServer(page, serverUrl);
        await page.click("#recordBtn");
        await page.waitForFunction(() => /CORS|允许|连不上/.test(document.querySelector("#serverDiagnosis").textContent), null, { timeout: 40000 });
        const diagnosis = await page.textContent("#serverDiagnosis");
        const ok = /CORS/.test(diagnosis) && /YULIU_ALLOWED_ORIGINS=https:\/\/not-allowed\.test/.test(diagnosis);
        if (!ok) failures.push(`白名单外应诊断为 CORS：${diagnosis}`);
        modelReport.checks.push({ check: "白名单外 https 站点", pass: ok, detail: diagnosis.slice(0, 60) });
      } finally {
        await browser.close();
      }
    }
    // 本机页面（127.0.0.1）不需要加入白名单
    {
      const browser = await chromium.launch();
      try {
        const { page } = await openPage(browser, LOCAL);
        await page.click("#settingsBtn");
        await page.selectOption("#speechMode", "localserver");
        await page.fill("#serverUrl", serverUrl);
        await page.click("#serverDiagnoseBtn");
        const ok = await page.waitForFunction(() => /连接正常/.test(document.querySelector("#serverDiagnosis").textContent), null, { timeout: 20000 }).then(() => true, () => false);
        if (!ok) failures.push("本机页面诊断未通过");
        modelReport.checks.push({ check: "本机页面诊断", pass: ok, detail: (await page.textContent("#serverDiagnosis")).slice(0, 40) });
      } finally {
        await browser.close();
      }
    }
  } finally {
    asr.kill();
    gateway.close();
  }
  report.models.push(modelReport);

  console.log(`\n=== 模型 ${modelName}（上游启动+载入 ${modelLoadMs} ms）`);
  console.log("① 链路可用性");
  console.table([
    ...modelReport.fixtures.map((f) => ({ 项目: f.file, 结果: f.available ? "通过" : "失败", 说明: `${f.latency.segments} 段，全部 200，字幕非空` })),
    ...modelReport.checks.map((c) => ({ 项目: c.check, 结果: c.pass ? "通过" : "失败", 说明: c.detail })),
  ]);
  console.log(`② 准确率（目标：WER ≤ ${pct(TARGETS.WER)}，CER ≤ ${pct(TARGETS.CER)}，MER ≤ ${pct(TARGETS.MER)}；按简繁归一后判定）`);
  console.table(modelReport.fixtures.map((f) => ({
    音频: f.file,
    指标: f.chain.metric,
    "链路·严格": pct(f.chain.strict),
    "链路·简繁归一": pct(f.chain.simplified),
    "整段·简繁归一": pct(f.wholeFile.simplified),
    判定: f.chain.pass ? "达标" : "未达标",
    链路识别结果: f.chain.text,
  })));
  console.log("③ 延迟（ms）");
  console.table(modelReport.fixtures.map((f) => {
    const s = (key) => stats(f.latency.perSegment.map((x) => x[key])).median;
    return {
      音频: f.file,
      分段: f.latency.segments,
      "推理·中位": s("inferenceMs"),
      "转发+网络·中位": s("gatewayAndNetworkMs"),
      "浏览器解码·中位": s("browserPrepMs"),
      "末段分段等待": f.latency.lastSegmentWaitMs,
      "最终字幕延迟": f.latency.finalCaptionMs,
      "开麦→首条字幕": f.latency.firstCaptionMs,
    };
  }));
}

appServer.close();
if (outPath) await writeFile(outPath, JSON.stringify(report, null, 2));
if (failures.length) {
  console.error(`\nreal-asr-chain: FAILED\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nreal-asr-chain: OK（链路可用性通过；准确率${accuracyGate ? "已作为门槛" : "只报告、未作门槛"}）`);
