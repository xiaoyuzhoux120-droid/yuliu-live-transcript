// 端到端：用真实 Whisper 模型跑完整转写链路（不调用任何付费服务）
//
//   Chromium 假麦克风播放测试音频 → 工作台（真实 CSP）分段录音 → 16 kHz WAV
//   → 语流本机服务 yuliu-local（CORS 白名单）→ sherpa-onnx Whisper（真实推理）→ 字幕
//
// 另外验证线上 https 来源的跨域行为：页面模拟成 https 站点时，白名单内能连上、白名单外诊断为 CORS。
//
// 需要（缺任何一项就跳过并说明，不算失败）：
//   YULIU_SHERPA_MODEL_DIR  解压后的 sherpa-onnx-whisper-tiny 目录（GitHub Releases，约 116 MB）
//   YULIU_SHERPA_PYTHON     装了 sherpa-onnx、numpy 的 python（默认 python3）
// 运行：YULIU_SHERPA_MODEL_DIR=... node tests/e2e/real-asr-chain.mjs [--out 结果.json]
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { loadConfig } from "../../scripts/local-service/config.mjs";
import { createLocalService } from "../../scripts/local-service/yuliu-local.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modelDir = process.env.YULIU_SHERPA_MODEL_DIR || "";
const python = process.env.YULIU_SHERPA_PYTHON || "python3";
const outIndex = process.argv.indexOf("--out");
const outPath = outIndex > 0 ? process.argv[outIndex + 1] : "";

function skip(reason) {
  console.log(`real-asr-chain: SKIPPED（${reason}）`);
  process.exit(0);
}
if (!modelDir || !existsSync(modelDir)) skip("未设置 YULIU_SHERPA_MODEL_DIR，见 docs/测试与验收.md");
if (spawnSync(python, ["-c", "import sherpa_onnx, numpy"], { stdio: "ignore" }).status !== 0) skip(`${python} 里没有 sherpa-onnx / numpy`);

const { chromium } = require("playwright");
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr();

const freePort = async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

// ---------- 1. 真实模型上游 ----------
const asrPort = await freePort();
const asr = spawn(python, [join(root, "scripts/local-service/sherpa_asr_server.py"), "--model-dir", modelDir, "--port", String(asrPort)], { stdio: ["ignore", "pipe", "pipe"] });
const asrReady = Date.now();
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("sherpa 识别服务 60 秒内没有启动")), 60000);
  asr.stdout.on("data", (chunk) => { if (/识别服务/.test(String(chunk))) { clearTimeout(timer); resolve(); } });
  asr.on("exit", (code) => { clearTimeout(timer); reject(new Error(`sherpa 识别服务退出：${code}`)); });
});
const modelLoadMs = Date.now() - asrReady;

// ---------- 2. 语流本机服务（只允许 https://live-transcript.test） ----------
const SITE = "https://live-transcript.test";
const gatewayPort = await freePort();
const { config, errors } = loadConfig({ YULIU_PORT: String(gatewayPort), YULIU_ASR_URL: `http://127.0.0.1:${asrPort}/inference`, YULIU_OLLAMA_URL: "off", YULIU_ALLOWED_ORIGINS: SITE });
assert.deepEqual(errors, []);
const gateway = createLocalService(config);
await new Promise((resolve) => gateway.listen(gatewayPort, "127.0.0.1", resolve));
const serverUrl = `http://127.0.0.1:${gatewayPort}/v1/audio/transcriptions`;

// ---------- 3. 工作台页面（真实 CSP） ----------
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
const appServer = createServer(async (request, response) => {
  const file = await serveApp(new URL(request.url, "http://x").pathname);
  response.writeHead(file.status, { "content-type": file.type, ...(file.status === 200 && file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}) });
  response.end(file.body);
});
const appPort = await freePort();
await new Promise((resolve) => appServer.listen(appPort, "127.0.0.1", resolve));
const LOCAL = `http://127.0.0.1:${appPort}`;

// 按块解析 WAV（有的文件在 data 前还有 LIST 等块，不能假定 44 字节文件头）
async function wavSeconds(path) {
  const buffer = await readFile(path);
  let byteRate = 0;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") byteRate = buffer.readUInt32LE(offset + 16);
    if (id === "data") return size / byteRate;
    offset += 8 + size + (size % 2);
  }
  throw new Error(`${path} 不是有效的 WAV`);
}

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
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy|Refused to/.test(message.text())) problems.push(message.text()); });
  const asrCalls = [];
  page.on("response", async (response) => {
    if (response.url() === serverUrl && response.request().method() === "POST") {
      asrCalls.push({ status: response.status(), at: Date.now(), body: await response.json().catch(() => ({})) });
    }
  });
  await page.goto(`${origin}/app`);
  return { context, page, problems, asrCalls };
}

async function configureLocalServer(page, url = serverUrl) {
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", url);
  await page.click('.provider-card[data-provider="ollama"]');
  await page.click("#saveBtn");
}

const results = [];
const fixtures = [
  { file: "en-jfk.wav", lang: "auto", expect: /country/i, note: "英文（公开的 JFK 演讲片段）" },
  { file: "mixed-zh-en.wav", lang: "auto", expect: /(release|周五|週五|报告|報告)/i, note: "中英混说（合成语音）" },
  { file: "zh-plan.wav", lang: "auto", expect: /(团队|團隊|产品|產品|反馈|反饋)/, note: "中文（合成语音）" },
];

try {
  for (const fixture of fixtures) {
    const wav = join(root, "tests/fixtures/audio", fixture.file);
    const seconds = await wavSeconds(wav);
    const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`] });
    try {
      const { page, problems, asrCalls } = await openPage(browser, SITE);
      await page.selectOption("#sourceLang", fixture.lang);
      await configureLocalServer(page);
      // 翻译关闭：只测转写链路
      await page.evaluate(() => {
        const toggle = document.querySelector("#translateToggle");
        if (toggle.checked) { toggle.checked = false; toggle.dispatchEvent(new Event("change", { bubbles: true })); }
      });
      const started = Date.now();
      await page.click("#recordBtn");
      await page.waitForFunction(() => document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 40000 });
      const recordingAt = Date.now();
      if (process.env.DEBUG_CHAIN) {
        for (let i = 0; i < (seconds + 1.2) * 2; i += 1) {
          await page.waitForTimeout(500);
          console.log(i / 2, await page.evaluate(() => [document.querySelector("#statusSub").textContent, document.querySelector("#toast").classList.contains("show") ? document.querySelector("#toast").textContent : "", typeof currentRms === "function" ? currentRms().toFixed(4) : "", mediaRecorder?.state, vadSegmenter?.speechMs].join(" | ")));
        }
      } else await page.waitForTimeout(seconds * 1000 + 1200);
      await page.click("#recordBtn");
      await page.waitForFunction(() => !document.querySelector("#recorder").classList.contains("recording"), null, { timeout: 30000 });
      const words = await page.$$eval("#transcript .line:not(.interim) .words", (nodes) => nodes.map((n) => n.textContent.trim()));
      const text = words.join(" ");
      if (process.env.DEBUG_CHAIN) console.log(JSON.stringify({ words, calls: asrCalls.map((c) => ({ s: c.status, t: c.at - recordingAt, b: c.body })) }, null, 1));
      assert.ok(asrCalls.length >= 1 && asrCalls.every((c) => c.status === 200), `${fixture.file}: 请求都成功 ${JSON.stringify(asrCalls.map((c) => c.status))}`);
      assert.match(text, fixture.expect, `${fixture.file}: 识别结果不对：${text}`);
      assert.deepEqual(problems, [], `${fixture.file}: 页面错误 ${problems.join("; ")}`);
      results.push({
        音频: fixture.note,
        时长s: Number(seconds.toFixed(1)),
        分段: asrCalls.length,
        识别结果: text,
        "开始→开录ms": recordingAt - started,
        "每段推理ms": asrCalls.map((c) => c.body.duration_ms).join("/"),
        // 负数 = 音频还没播完（结尾留白期间）字幕就已出来
        "末段字幕-音频结束ms": Math.round(asrCalls.at(-1).at - recordingAt - seconds * 1000),
      });
    } finally {
      await browser.close();
    }
  }

  // 白名单外的 https 站点：诊断应指出 CORS，且不会开始录音
  {
    const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
    try {
      const other = "https://not-allowed.test";
      const { page } = await openPage(browser, other);
      await configureLocalServer(page);
      await page.click("#recordBtn");
      await page.waitForFunction(() => /CORS|允许|连不上/.test(document.querySelector("#serverDiagnosis").textContent), null, { timeout: 40000 });
      const diagnosis = await page.textContent("#serverDiagnosis");
      assert.match(diagnosis, /CORS/, `白名单外应诊断为 CORS：${diagnosis}`);
      assert.match(diagnosis, /YULIU_ALLOWED_ORIGINS=https:\/\/not-allowed\.test/);
      results.push({ 音频: "（白名单外 https 站点）", 识别结果: diagnosis.slice(0, 60) + "…" });
    } finally {
      await browser.close();
    }
  }

  // 本机页面（127.0.0.1）不需要加入白名单
  {
    const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
    try {
      const { page } = await openPage(browser, LOCAL);
      await page.click("#settingsBtn");
      await page.selectOption("#speechMode", "localserver");
      await page.fill("#serverUrl", serverUrl);
      await page.click("#serverDiagnoseBtn");
      await page.waitForFunction(() => /连接正常/.test(document.querySelector("#serverDiagnosis").textContent), null, { timeout: 20000 });
      results.push({ 音频: "（本机页面诊断）", 识别结果: (await page.textContent("#serverDiagnosis")).slice(0, 60) });
    } finally {
      await browser.close();
    }
  }
} finally {
  asr.kill();
  gateway.close();
  appServer.close();
}

console.log(`模型：${modelDir.split("/").filter(Boolean).pop()}（sherpa-onnx int8，CPU，2 线程）；上游启动+载入 ${modelLoadMs} ms`);
console.table(results);
if (outPath) await writeFile(outPath, JSON.stringify({ date: new Date().toISOString(), model: modelDir.split("/").filter(Boolean).pop(), modelLoadMs, results }, null, 2));
console.log("real-asr-chain: OK");
