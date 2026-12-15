// 真实链路长录音验收（免费、本机）：Chromium 假麦克风播放约 N 分钟拼接音频 → 工作台（真实 CSP，https 来源）
// → 语流本机服务 → sherpa-onnx 真实推理 → 字幕；中途让识别上游崩溃 OUTAGE 秒再重启；
// 结束后保存“纪要 + 原音频”，刷新后检查历史记录、原音频时长与回放。
// 音频来自仓库里的合成/公有领域片段（tests/fixtures/audio），不是真实录音。
//
// 运行：
//   YULIU_SHERPA_MODEL_DIR=/tmp/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17 \
//   YULIU_SHERPA_PYTHON=/tmp/asrvenv/bin/python \
//   node tests/e2e/real-long-session.mjs [--minutes 7] [--outage 15] [--out docs/evidence/real-long-session.json]
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, extname, normalize, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { errorRate } from "../../scripts/eval/asr-metrics.mjs";
import { loadConfig } from "../../scripts/local-service/config.mjs";
import { createLocalService } from "../../scripts/local-service/yuliu-local.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const MINUTES = Number(arg("minutes", "7"));
const OUTAGE_S = Number(arg("outage", "15"));
const outPath = arg("out", "");
const modelDir = (process.env.YULIU_SHERPA_MODEL_DIR || "").split(",")[0];
const python = process.env.YULIU_SHERPA_PYTHON || "python3";
if (!modelDir || !existsSync(modelDir)) { console.log("real-long-session: SKIPPED（未设置 YULIU_SHERPA_MODEL_DIR）"); process.exit(0); }
if (spawnSync(python, ["-c", "import sherpa_onnx, numpy"], { stdio: "ignore" }).status !== 0) { console.log("real-long-session: SKIPPED（没有 sherpa-onnx）"); process.exit(0); }
const { chromium } = require("playwright");
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr();
const references = JSON.parse(await readFile(join(root, "tests/fixtures/audio/references.json"), "utf8"));

/* ---------------------------------------------------------- 拼接长音频 -- */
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
function wavBuffer(rate, pcm) {
  const buffer = Buffer.alloc(44 + pcm.length * 2);
  buffer.write("RIFF", 0); buffer.writeUInt32LE(36 + pcm.length * 2, 4); buffer.write("WAVE", 8); buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((v, i) => buffer.writeInt16LE(v, 44 + i * 2));
  return buffer;
}
const files = ["zh-plan.wav", "mixed-zh-en.wav", "en-jfk.wav"];
const clips = await Promise.all(files.map((f) => readPcm(join(root, "tests/fixtures/audio", f))));
const RATE = clips[0].rate;
if (!clips.every((c) => c.rate === RATE)) throw new Error("fixtures must share a sample rate");
const GAP = Math.round(RATE * 1.6);
const plan = []; // { file, startS, endS }
const parts = [];
let cursor = 0;
while (cursor / RATE < MINUTES * 60) {
  clips.forEach((clip, index) => {
    plan.push({ file: files[index], startS: cursor / RATE, endS: (cursor + clip.pcm.length) / RATE });
    parts.push(clip.pcm, new Int16Array(GAP));
    cursor += clip.pcm.length + GAP;
  });
}
const total = new Int16Array(cursor);
let at = 0;
for (const part of parts) { total.set(part, at); at += part.length; }
const audioSeconds = cursor / RATE;
const dir = await mkdtemp(join(tmpdir(), "yuliu-long-"));
const wavPath = join(dir, "long.wav");
await writeFile(wavPath, wavBuffer(RATE, total));

/* --------------------------------------------------------- 服务与页面 -- */
const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };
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

const asrPort = await freePort();
let asr = null;
async function startAsr() {
  asr = spawn(python, [join(root, "scripts/local-service/sherpa_asr_server.py"), "--model-dir", modelDir, "--port", String(asrPort)], { stdio: ["ignore", "pipe", "pipe"] });
  const started = Date.now();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sherpa 120 秒内没有启动")), 120000);
    asr.stdout.on("data", (chunk) => { if (/识别服务/.test(String(chunk))) { clearTimeout(timer); resolve(); } });
    asr.on("exit", (code) => { clearTimeout(timer); reject(new Error(`sherpa 退出 ${code}`)); });
  });
  return Date.now() - started;
}
const firstLoadMs = await startAsr();
const gatewayPort = await freePort();
const SITE = "https://live-transcript.test";
const { config } = loadConfig({ YULIU_PORT: String(gatewayPort), YULIU_ASR_URL: `http://127.0.0.1:${asrPort}/inference`, YULIU_OLLAMA_URL: "off", YULIU_ALLOWED_ORIGINS: SITE });
const gateway = createLocalService(config);
await new Promise((r) => gateway.listen(gatewayPort, "127.0.0.1", r));
const serverUrl = `http://127.0.0.1:${gatewayPort}/v1/audio/transcriptions`;

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}%noloop`, "--autoplay-policy=no-user-gesture-required", "--enable-precise-memory-info"] });
const context = await browser.newContext();
await context.route((url) => !/^http:\/\/127\.0\.0\.1:/.test(url.href) && !url.href.startsWith(SITE), (route) => route.fulfill({ status: 404, body: "offline" }));
await context.route(`${SITE}/**`, async (route) => {
  const file = await serveApp(new URL(route.request().url()).pathname);
  return route.fulfill({ status: file.status, contentType: file.type, headers: file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}, body: file.body });
});
try { await context.grantPermissions(["microphone", "local-network-access"], { origin: SITE }); } catch { await context.grantPermissions(["microphone"], { origin: SITE }); }
await context.addInitScript(() => {
  const trace = { gum: null, requests: [], toasts: [] };
  window.__trace = trace;
  const media = navigator.mediaDevices;
  const original = media.getUserMedia.bind(media);
  media.getUserMedia = async (...args) => { const s = await original(...args); trace.gum = performance.now(); return s; };
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = String(input?.url || input);
    if (!url.includes("/v1/audio/transcriptions")) return fetchOriginal(input, init);
    const entry = { start: performance.now() };
    trace.requests.push(entry);
    try {
      const response = await fetchOriginal(input, init);
      entry.end = performance.now();
      entry.status = response.status;
      entry.body = await response.clone().json().catch(() => ({}));
      return response;
    } catch (error) {
      entry.end = performance.now();
      entry.status = 0;
      throw error;
    }
  };
  document.addEventListener("DOMContentLoaded", () => {
    const el = document.querySelector("#toast");
    new MutationObserver(() => trace.toasts.push({ at: performance.now(), text: el.textContent })).observe(el, { childList: true, characterData: true, subtree: true });
  });
});
const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));
page.on("console", (m) => { if (/Content Security Policy|Refused to/.test(m.text())) problems.push(m.text()); });
await page.goto(`${SITE}/app`);
await page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore);
await page.click("#settingsBtn");
await page.selectOption("#speechMode", "localserver");
await page.fill("#serverUrl", serverUrl);
await page.click('.provider-card[data-provider="ollama"]');
await page.click("#saveBtn");
await page.evaluate(() => { const t = document.querySelector("#translateToggle"); if (t.checked) { t.checked = false; t.dispatchEvent(new Event("change", { bubbles: true })); } });

/* ---------------------------------------------------------------- 录音 -- */
const samples = [];
const sample = async (label) => samples.push({ label, wallS: Math.round((Date.now() - recordStart) / 1000), ...(await page.evaluate(() => ({ lines: lines.length, recording, heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null, audioMemMB: Math.round(sessionAudio.takes.reduce((s, t) => s + t.bytes, 0) / 1048576 * 10) / 10, failed: speechConfig.failed }))) });
await page.click("#recordBtn");
await page.waitForFunction(() => recording, null, { timeout: 40000 });
const recordStart = Date.now();
const outageAt = Math.min(180, audioSeconds / 2);
let outage = null;
while ((Date.now() - recordStart) / 1000 < audioSeconds + 3) {
  const elapsed = (Date.now() - recordStart) / 1000;
  if (!outage && OUTAGE_S > 0 && elapsed >= outageAt) {
    outage = { startS: Math.round(elapsed) };
    asr.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, OUTAGE_S * 1000));
    outage.restartMs = await startAsr();
    outage.endS = Math.round((Date.now() - recordStart) / 1000);
    await sample("upstream restarted");
    continue;
  }
  if (!(await page.evaluate(() => recording))) break; // 录音被停止（例如连续失败）
  await sample("tick");
  await new Promise((r) => setTimeout(r, 30000));
}
const stoppedBy = (await page.evaluate(() => recording)) ? "test" : "app";
if (stoppedBy === "test") await page.click("#recordBtn");
await page.waitForFunction(() => !recording, null, { timeout: 60000 });
await page.waitForSelector("#saveDialog:not([hidden])", { timeout: 30000 });
await sample("stopped");
const trace = await page.evaluate(() => window.__trace);
const captions = await page.evaluate(() => lines.map((l) => ({ at: l.at, text: l.text })));

// 准确率：把每条字幕按时间戳归到它所在的片段，片段内拼起来和参考比
const perClip = plan.map((clip) => ({ ...clip, text: "" }));
for (const caption of captions) {
  const clip = perClip.find((c) => caption.at >= c.startS - 2 && caption.at <= c.endS + 2.5) || perClip.reduce((best, c) => (Math.abs(c.startS - caption.at) < Math.abs(best.startS - caption.at) ? c : best));
  clip.text += caption.text;
}
const scored = perClip.filter((c) => c.endS < (stoppedBy === "app" ? (samples.at(-1).wallS) : audioSeconds)).map((c) => {
  const inOutage = outage && c.endS > outage.startS - 1 && c.startS < outage.endS + 8;
  const score = errorRate(references[c.file].text, c.text);
  return { file: c.file, startS: Math.round(c.startS), inOutage: Boolean(inOutage), metric: score.metric, rate: score.rate, text: c.text };
});
const byFile = Object.fromEntries(files.map((f) => {
  const rows = scored.filter((s) => s.file === f && !s.inOutage);
  const rates = rows.map((r) => r.rate).sort((a, b) => a - b);
  return [f, { clips: rows.length, median: rates[Math.floor(rates.length / 2)] ?? null, worst: rates.at(-1) ?? null, missed: rows.filter((r) => !r.text).length }];
}));
const okRequests = trace.requests.filter((r) => r.status === 200);
const inference = okRequests.map((r) => r.body.inference_ms).filter(Number.isFinite);
const firstHalf = inference.slice(0, Math.floor(inference.length / 2)).sort((a, b) => a - b);
const secondHalf = inference.slice(Math.floor(inference.length / 2)).sort((a, b) => a - b);

/* ---------------------------------------------- 保存 → 刷新 → 历史回放 -- */
const id = await page.evaluate(() => sessionId);
await page.setChecked("#saveNotes", true);
await page.setChecked("#saveAudio", true);
await page.fill("#saveTitle", "长录音验收");
await page.click("#saveConfirm");
await page.waitForSelector("#saveDialog", { state: "hidden", timeout: 60000 });
await page.reload();
await page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore);
const record = await page.evaluate((rid) => historyStore.get(rid), id);
await page.click("#historyBtn");
await page.click(`.history-item[data-id="${id}"] .history-open`);
await page.waitForSelector("#historyDetail audio");
const playback = await page.evaluate(async () => {
  const audio = document.querySelector("#historyDetail audio");
  if (audio.readyState < 1) await new Promise((r) => audio.addEventListener("loadedmetadata", r, { once: true }));
  for (let i = 0; i < 100 && !Number.isFinite(audio.duration); i += 1) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  const duration = audio.duration;
  audio.currentTime = Math.max(0, duration - 5); // 跳到末尾附近播放，确认整段都在
  await audio.play();
  await new Promise((r) => setTimeout(r, 1200));
  audio.pause();
  return { duration, endTime: audio.currentTime };
});

const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: Boolean(ok), detail });
check("全程无页面错误或 CSP 违规", problems.length === 0, problems.join("; "));
check(`录音持续到音频结束（${Math.round(audioSeconds)} s），没有因上游中断被停止`, stoppedBy === "test", `stoppedBy=${stoppedBy}`);
check("上游恢复后识别继续出字", outage ? captions.some((c) => c.at > outage.endS + 5) : true, outage ? `恢复后字幕 ${captions.filter((c) => c.at > outage.endS + 5).length} 条` : "");
check("非中断时段每个片段都有字幕", Object.values(byFile).every((v) => v.missed === 0), JSON.stringify(byFile));
check("保存后刷新：逐字稿行数一致", record?.lines.length === captions.length, `${record?.lines.length} / ${captions.length}`);
check("原音频完整：时长与录音时长相差 < 5 s，末尾可播放", Math.abs(playback.duration - (samples.find((s) => s.label === "stopped").wallS)) < 5 && playback.endTime > playback.duration - 4.5, JSON.stringify(playback));

const report = {
  date: new Date().toISOString(),
  environment: "Linux x86_64，4 核 CPU，无 GPU；sherpa-onnx int8，2 线程；Chromium（Playwright）；页面来源 https://live-transcript.test（真实 CSP）",
  model: basename(modelDir.replace(/\/+$/, "")),
  audioSeconds: Math.round(audioSeconds),
  outage,
  firstLoadMs,
  requests: { total: trace.requests.length, ok: okRequests.length, failed: trace.requests.filter((r) => r.status !== 200).map((r) => ({ atS: Math.round((r.start - trace.gum) / 1000), status: r.status, error: r.body?.error || r.body?.code || "" })) },
  inferenceMs: { firstHalfMedian: firstHalf[Math.floor(firstHalf.length / 2)], secondHalfMedian: secondHalf[Math.floor(secondHalf.length / 2)], max: Math.max(...inference) },
  accuracyByFile: byFile,
  samples,
  toasts: trace.toasts.map((t) => ({ atS: Math.round((t.at - trace.gum) / 1000), text: t.text })).filter((t, i, all) => t.text && (i === 0 || all[i - 1].text !== t.text)),
  history: { lines: record?.lines.length, audioBytes: record?.audio.bytes, takes: record?.audio.takes.length, playback },
  checks,
  scoredClips: scored,
};
console.log(JSON.stringify({ ...report, scoredClips: undefined, samples: report.samples.slice(-4) }, null, 2));
if (outPath) await writeFile(join(root, outPath), JSON.stringify(report, null, 2));
await browser.close();
gateway.close();
asr.kill("SIGKILL");
console.log(checks.map((c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  — ${c.detail}` : ""}`).join("\n"));
if (checks.some((c) => !c.ok)) process.exit(1);
