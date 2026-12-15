// 真实链路：识别 + 翻译 + 纪要（免费、本机 CPU）。
// Chromium 假麦克风播放仓库里的测试音频 → 工作台（真实 CSP，https 来源）→ 语流本机服务
//   → sherpa-onnx 真实识别；翻译/纪要 → 语流本机服务 → 真实 Ollama（本脚本自己启动）。
// 覆盖：中英混合翻译、翻译开关、纪要生成、纪要失败（Ollama 被关）→ 刷新后在历史详情重试、
// 三种保存组合（都保存 / 只保存纪要 / 只保存原音频）+ 不保存、刷新恢复与回放。
// 音频是合成/公有领域片段，不是真实录音；模型都是免费开源模型，不调用任何付费服务。
//
// 运行（模型名必须已在 OLLAMA_MODELS 里）：
//   YULIU_SHERPA_MODEL_DIR=/tmp/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17 \
//   YULIU_SHERPA_PYTHON=/tmp/asrvenv/bin/python \
//   YULIU_OLLAMA_BIN=/tmp/ollama/bin/ollama OLLAMA_MODELS=/tmp/ollama-models YULIU_OLLAMA_MODEL=qwen3:1.7b \
//   node tests/e2e/real-ollama-chain.mjs [--out docs/evidence/real-ollama-chain.json]
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { loadConfig } from "../../scripts/local-service/config.mjs";
import { createLocalService } from "../../scripts/local-service/yuliu-local.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const outPath = arg("out", "");
const modelDir = (process.env.YULIU_SHERPA_MODEL_DIR || "").split(",")[0];
const python = process.env.YULIU_SHERPA_PYTHON || "python3";
const ollamaBin = process.env.YULIU_OLLAMA_BIN || "";
const ollamaModel = process.env.YULIU_OLLAMA_MODEL || "qwen3:1.7b";
const skip = (why) => { console.log(`real-ollama-chain: SKIPPED（${why}）`); process.exit(0); };
if (!modelDir || !existsSync(modelDir)) skip("未设置 YULIU_SHERPA_MODEL_DIR");
if (!ollamaBin || !existsSync(ollamaBin)) skip("未设置 YULIU_OLLAMA_BIN");
if (spawnSync(python, ["-c", "import sherpa_onnx, numpy"], { stdio: "ignore" }).status !== 0) skip("没有 sherpa-onnx");
const { chromium } = require("playwright");
const { vendorLocalAsr } = await import("../../scripts/vendor-local-asr.mjs");
vendorLocalAsr();

/* ---------------------------------------------------------- 测试音频 -- */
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
const GAP = new Int16Array(Math.round(RATE * 1.6));
const parts = [new Int16Array(Math.round(RATE * 0.5))];
for (const clip of clips) parts.push(clip.pcm, GAP);
const total = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
let at = 0;
for (const part of parts) { total.set(part, at); at += part.length; }
const audioSeconds = total.length / RATE;
const dir = await mkdtemp(join(tmpdir(), "yuliu-ollama-"));
const wavPath = join(dir, "meeting.wav");
await writeFile(wavPath, wavBuffer(RATE, total));

/* ------------------------------------------------------------ 服务 -- */
const freePort = async () => { const s = createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };
const waitFor = (child, pattern, name, ms = 120000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${name} ${ms / 1000} 秒内没有启动`)), ms);
  const onData = (chunk) => { if (pattern.test(String(chunk))) { clearTimeout(timer); resolve(); } };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`${name} 退出 ${code}`)); });
});

const asrPort = await freePort();
const asr = spawn(python, [join(root, "scripts/local-service/sherpa_asr_server.py"), "--model-dir", modelDir, "--port", String(asrPort)], { stdio: ["ignore", "pipe", "pipe"] });
await waitFor(asr, /识别服务/, "sherpa");

const ollamaPort = await freePort();
const ollamaLog = [];
let ollama = null;
async function startOllama() {
  // detached：自成进程组，关掉时连同 Ollama 拉起的 llama-server 子进程一起结束（只杀 serve 会留下占 3 GB 内存的孤儿进程）
  ollama = spawn(ollamaBin, ["serve"], { env: { ...process.env, OLLAMA_HOST: `127.0.0.1:${ollamaPort}`, OLLAMA_DEBUG: "" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  ollama.stderr.on("data", (c) => ollamaLog.push(String(c)));
  await waitFor(ollama, /Listening on/, "ollama");
  const tags = await (await fetch(`http://127.0.0.1:${ollamaPort}/api/tags`)).json();
  if (!tags.models?.some((m) => m.name === ollamaModel)) throw new Error(`Ollama 里没有 ${ollamaModel}（OLLAMA_MODELS=${process.env.OLLAMA_MODELS || "默认"}）`);
}
function stopOllama() { if (ollama) { try { process.kill(-ollama.pid, "SIGKILL"); } catch { ollama.kill("SIGKILL"); } } ollama = null; }
await startOllama();
// 预热：第一次载入模型要几秒，不算进翻译延迟
await fetch(`http://127.0.0.1:${ollamaPort}/api/chat`, { method: "POST", body: JSON.stringify({ model: ollamaModel, stream: false, think: false, messages: [{ role: "user", content: "hi" }], options: { num_predict: 1 } }) });

const SITE = "https://live-transcript.test";
const gatewayPort = await freePort();
const { config } = loadConfig({ YULIU_PORT: String(gatewayPort), YULIU_ASR_URL: `http://127.0.0.1:${asrPort}/inference`, YULIU_OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`, YULIU_OLLAMA_MODEL: ollamaModel, YULIU_ALLOWED_ORIGINS: SITE });
const gateway = createLocalService(config);
await new Promise((r) => gateway.listen(gatewayPort, "127.0.0.1", r));
const gatewayBase = `http://127.0.0.1:${gatewayPort}`;

/* ------------------------------------------------------------ 页面 -- */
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
const outside = [];
await context.route((url) => !/^http:\/\/127\.0\.0\.1:/.test(url.href) && !url.href.startsWith(SITE), (route) => { outside.push(route.request().url()); return route.fulfill({ status: 404, body: "offline" }); });
await context.route(`${SITE}/**`, async (route) => {
  const file = await serveApp(new URL(route.request().url()).pathname);
  return route.fulfill({ status: file.status, contentType: file.type, headers: file.type.startsWith("text/html") ? { "content-security-policy": CSP } : {}, body: file.body });
});
try { await context.grantPermissions(["microphone", "local-network-access"], { origin: SITE }); } catch { await context.grantPermissions(["microphone"], { origin: SITE }); }
await context.addInitScript(() => {
  const trace = { chat: [], toasts: [] };
  window.__trace = trace;
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = String(input?.url || input);
    if (!url.includes("/v1/chat/completions")) return fetchOriginal(input, init);
    let kind = "other";
    try { kind = /会议纪要|summary/i.test(JSON.parse(init?.body || "{}").messages?.[0]?.content || "") ? "summary" : "translate"; } catch { /* keep */ }
    const entry = { start: performance.now(), kind, recording: typeof recording !== "undefined" && recording };
    trace.chat.push(entry);
    try {
      const response = await fetchOriginal(input, init);
      entry.end = performance.now();
      entry.status = response.status;
      const body = await response.clone().json().catch(() => ({}));
      entry.content = String(body?.choices?.[0]?.message?.content ?? body?.error?.message ?? "").slice(0, 400);
      entry.usage = body?.usage || null;
      return response;
    } catch (error) {
      entry.end = performance.now();
      entry.status = 0;
      throw error;
    }
  };
  document.addEventListener("DOMContentLoaded", () => {
    const el = document.querySelector("#toast");
    new MutationObserver(() => { if (el.textContent) trace.toasts.push(el.textContent); }).observe(el, { childList: true, characterData: true, subtree: true });
  });
});
process.on("exit", () => { stopOllama(); asr.kill("SIGKILL"); });
const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));
page.on("console", (m) => { if (/Content Security Policy|Refused to/.test(m.text())) problems.push(m.text()); });

const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: Boolean(ok), detail: typeof detail === "string" ? detail : JSON.stringify(detail) }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 300)}` : ""}`); };
const ready = () => page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore);
async function waitRecord(id, predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  let record = null;
  while (Date.now() < end) {
    record = await page.evaluate((rid) => historyStore.get(rid), id);
    if (record && predicate(record)) return record;
    await page.waitForTimeout(200);
  }
  return record;
}
async function setTranslate(on) {
  await page.evaluate((value) => { const t = document.querySelector("#translateToggle"); if (t.checked !== value) t.click(); }, on);
}

await page.goto(`${SITE}/app`);
await ready();
await page.click("#settingsBtn");
await page.selectOption("#speechMode", "localserver");
await page.fill("#serverUrl", `${gatewayBase}/v1/audio/transcriptions`);
await page.click('.provider-card[data-provider="ollama"]');
await page.fill("#endpoint", `${gatewayBase}/v1/chat/completions`);
await page.fill("#model", "default");
await page.click("#saveBtn");
await page.waitForFunction(() => !document.querySelector("#modal").classList.contains("open"));

/** 录一整段测试音频；duringRecording 在录音期间轮询调用 */
async function recordOnce(during) {
  await page.click("#recordBtn");
  await page.waitForFunction(() => recording, null, { timeout: 40000 });
  const start = Date.now();
  const seen = new Map(); // line id → { addedMs, translatedMs }
  while ((Date.now() - start) / 1000 < audioSeconds + 4) {
    const now = Date.now() - start;
    const snapshot = await page.evaluate(() => lines.map((l) => ({ id: l.id, translation: l.translation })));
    for (const l of snapshot) {
      if (!seen.has(l.id)) seen.set(l.id, { addedMs: now, translatedMs: null });
      if (l.translation && seen.get(l.id).translatedMs === null) seen.get(l.id).translatedMs = now;
    }
    if (during) await during(now, snapshot);
    await page.waitForTimeout(250);
  }
  await page.click("#recordBtn");
  await page.waitForFunction(() => !recording, null, { timeout: 60000 });
  await page.waitForSelector("#saveDialog:not([hidden])", { timeout: 30000 });
  return { id: await page.evaluate(() => sessionId), seen };
}
async function save({ notes, audio, title }) {
  await page.fill("#saveTitle", title);
  await page.setChecked("#saveNotes", notes);
  await page.setChecked("#saveAudio", audio);
  await page.click("#saveConfirm");
  await page.waitForSelector("#saveDialog", { state: "hidden", timeout: 60000 });
}
const summaryDone = (timeout = 240000) => page.waitForFunction(() => ["done", "failed", "nomodel"].includes(summaryState), null, { timeout, polling: 500 }).then(() => page.evaluate(() => summaryState));
const newSession = async () => { await page.click("#newSessionBtn"); await page.waitForFunction(() => !lines.length); };
const report = { date: new Date().toISOString(), environment: "Linux x86_64，4 核 CPU，无 GPU；Chromium（Playwright）；页面来源 https://live-transcript.test（真实 CSP）", asrModel: modelDir.split("/").filter(Boolean).at(-1), textModel: ollamaModel, ollama: (/version is ([\d.]+)/.exec(spawnSync(ollamaBin, ["--version"], { encoding: "utf8" }).stdout + "") || [])[1] || "unknown", audioSeconds: Math.round(audioSeconds * 10) / 10, sessions: {} };

/* ---------------- 1. 翻译开 → 纪要 → 都保存 ---------------- */
await page.selectOption("#targetLang", "en");
await setTranslate(true);
const s1 = await recordOnce();
await page.evaluate(() => translator.flush());
const s1State = await summaryDone();
const s1Lines = await page.evaluate(() => lines.map((l) => ({ text: l.text, translation: l.translation })));
const zhLines = s1Lines.filter((l) => /[\u4e00-\u9fff]/.test(l.text));
const s1Trace = await page.evaluate(() => window.__trace.chat.splice(0));
const translations = s1Trace.filter((c) => c.kind === "translate");
const latencies = [...s1.seen.values()].filter((v) => v.translatedMs !== null).map((v) => v.translatedMs - v.addedMs).sort((a, b) => a - b);
report.sessions.both = { lines: s1Lines, summaryState: s1State, summary: await page.evaluate(() => lastSummary), translateRequests: translations.map((c) => ({ ms: Math.round(c.end - c.start), status: c.status, usage: c.usage })), summaryRequests: s1Trace.filter((c) => c.kind === "summary").map((c) => ({ ms: Math.round(c.end - c.start), status: c.status, usage: c.usage })), translationLatencyMs: latencies };
// 目标语言是英文：本来就是英文的句子按设计跳过（ai-engine 的 skipped 计数），含中文的句子必须有译文
const enLines = s1Lines.filter((l) => !/[\u4e00-\u9fff]/.test(l.text));
check("翻译开：含中文的句子都有译文，没有思考过程混进译文", zhLines.length >= 2 && zhLines.every((l) => l.translation && !/<\/?think/i.test(l.translation)), s1Lines);
check("已是目标语言（英文）的句子不发翻译、不重复显示", enLines.length >= 1 && enLines.every((l) => !l.translation), { english: enLines.length, translateRequests: translations.length });
check("中文/中英混合句译成英文（译文以拉丁字母为主）", zhLines.length >= 1 && zhLines.every((l) => (l.translation.match(/[A-Za-z]/g) || []).length > (l.translation.match(/[\u4e00-\u9fff]/g) || []).length), zhLines.map((l) => l.translation));
check("真实 Ollama 生成纪要（有标题和要点，不是逐字稿）", s1State === "done" && report.sessions.both.summary?.title && (report.sessions.both.summary.key_points?.length || report.sessions.both.summary.summary), report.sessions.both.summary);
await save({ notes: true, audio: true, title: "真实链路：都保存" });

/* ---------------- 2. 翻译关 + Ollama 被关 → 纪要失败 → 只保存纪要 ---------------- */
await newSession();
await setTranslate(false);
const s2 = await recordOnce(async (now) => { if (now > (audioSeconds - 3) * 1000 && ollama) stopOllama(); });
const s2State = await summaryDone(120000);
const s2Trace = await page.evaluate(() => window.__trace.chat.splice(0));
report.sessions.notesOnly = { lines: (await page.evaluate(() => lines.length)), summaryState: s2State, chat: s2Trace.map((c) => ({ kind: c.kind, recording: c.recording, status: c.status, content: c.content })), toasts: await page.evaluate(() => window.__trace.toasts.slice(-3)) };
check("翻译关：录音期间不发任何翻译请求", s2Trace.filter((c) => c.kind === "translate").length === 0, s2Trace.map((c) => c.kind));
check("Ollama 被关：纪要失败，逐字稿保留并提示原因", s2State === "failed" && report.sessions.notesOnly.lines >= 2 && (await page.evaluate(() => lastSummaryError)).length > 0, { state: s2State, error: await page.evaluate(() => lastSummaryError) });
await save({ notes: true, audio: false, title: "真实链路：只保存纪要" });

/* ---------------- 3. 录音中途关翻译 → 只保存原音频 ---------------- */
await startOllama();
await newSession();
await setTranslate(true);
let toggledAt = null;
const s3 = await recordOnce(async (now, snapshot) => { if (toggledAt === null && snapshot.length >= 1) { await setTranslate(false); toggledAt = await page.evaluate(() => performance.now()); } });
await summaryDone();
const s3Trace = await page.evaluate(() => window.__trace.chat.splice(0));
const lateTranslations = s3Trace.filter((c) => c.kind === "translate" && toggledAt !== null && c.start > toggledAt);
report.sessions.audioOnly = { toggledAfterLines: 1, translateBefore: s3Trace.filter((c) => c.kind === "translate" && c.start <= toggledAt).length, translateAfter: lateTranslations.length, lines: await page.evaluate(() => lines.map((l) => ({ text: l.text, translation: l.translation }))) };
check("录音中途关翻译：之后不再发翻译请求，后面的句子没有译文", toggledAt !== null && lateTranslations.length === 0 && report.sessions.audioOnly.lines.slice(1).every((l) => !l.translation), report.sessions.audioOnly);
await save({ notes: false, audio: true, title: "真实链路：只保存原音频" });

/* ---------------- 4. 不保存 ---------------- */
await newSession();
const s4 = await recordOnce();
await page.click("#saveDiscard");
await page.click("#saveDiscard");
await page.waitForSelector("#saveDialog", { state: "hidden", timeout: 30000 });
await summaryDone().catch(() => {});

/* ---------------- 刷新后核对 ---------------- */
await page.reload();
await ready();
const records = await page.evaluate(() => historyStore.list());
const byId = Object.fromEntries(records.map((r) => [r.id, r]));
const r1 = byId[s1.id], r2 = byId[s2.id], r3 = byId[s3.id];
report.history = records.map((r) => ({ id: r.id, title: r.title, keep: r.keep, lines: r.lines.length, translated: r.lines.filter((l) => l.translation).length, summary: r.summary.state, audioTakes: r.audio.takes.length }));
check("刷新后“都保存”：逐字稿、译文、纪要、原音频都在", r1 && r1.keep.notes && r1.keep.audio && r1.lines.length === s1Lines.length && r1.lines.filter((l) => l.translation).length === zhLines.length && r1.summary.state === "done" && r1.audio.takes.length >= 1, report.history.find((r) => r.id === s1.id));
check("刷新后“只保存纪要”：有逐字稿、纪要失败可重试、没有原音频", r2 && r2.keep.notes && !r2.keep.audio && r2.lines.length >= 2 && r2.summary.state === "failed" && r2.audio.takes.length === 0, report.history.find((r) => r.id === s2.id));
check("刷新后“只保存原音频”：没有逐字稿和纪要，只有音频", r3 && !r3.keep.notes && r3.keep.audio && r3.lines.length === 0 && r3.summary.state === "none" && r3.audio.takes.length >= 1, report.history.find((r) => r.id === s3.id));
check("“不保存”的那次不在历史里", !byId[s4.id], records.map((r) => r.id));

// 详情：都保存 → 能看到纪要和回放
await page.click("#historyBtn");
await page.click(`.history-item[data-id="${s1.id}"] .history-open`);
await page.waitForSelector("#historyDetail audio");
const detail1 = await page.evaluate(async () => {
  const audio = document.querySelector("#historyDetail audio");
  for (let i = 0; i < 100 && !(audio.readyState >= 1 && Number.isFinite(audio.duration)); i += 1) await new Promise((r) => setTimeout(r, 50));
  await audio.play();
  await new Promise((r) => setTimeout(r, 800));
  audio.pause();
  return { text: document.querySelector("#historyDetail").innerText.slice(0, 600), duration: audio.duration, played: audio.currentTime };
});
check("历史详情显示真实纪要并可回放原音频", detail1.played > 0.3 && Math.abs(detail1.duration - audioSeconds) < 6 && detail1.text.includes(r1.summary.data.title), detail1);
await page.click('[data-detail="back"]');

// 只保存原音频：详情里不显示纪要按钮
await page.click(`.history-item[data-id="${s3.id}"] .history-open`);
await page.waitForSelector("#historyDetail audio");
check("“只保存原音频”的详情：有回放，没有“生成纪要”", (await page.locator('[data-detail="summarize"]').count()) === 0);
await page.click('[data-detail="back"]');

// 只保存纪要（之前失败）：Ollama 已恢复，刷新后在详情重试
await page.click(`.history-item[data-id="${s2.id}"] .history-open`);
await page.waitForSelector('[data-detail="summarize"]');
check("“只保存纪要”的详情：没有回放", (await page.locator("#historyDetail audio").count()) === 0);
const retryStart = Date.now();
await page.click('[data-detail="summarize"]');
const retried = await waitRecord(s2.id, (r) => r.summary.state === "done" || (r.summary.state === "failed" && r.summary.updatedAt > retryStart), 240000);
report.sessions.notesOnly.retry = { state: retried?.summary.state, ms: Date.now() - retryStart, data: retried?.summary.data, error: retried?.summary.error };
check("Ollama 恢复后，刷新页面在历史详情重试纪要成功", retried?.summary.state === "done" && retried.summary.data?.title, report.sessions.notesOnly.retry);
await page.reload();
await ready();
check("重试得到的纪要刷新后仍在", (await page.evaluate((id) => historyStore.get(id), s2.id))?.summary.state === "done");

check("全程无页面错误或 CSP 违规", problems.length === 0, problems.join("; "));
check("没有请求发往本机以外的地址（只有测试站点和 127.0.0.1）", outside.length === 0, outside);

report.checks = checks;
report.problems = problems;
if (outPath) await writeFile(join(root, outPath), JSON.stringify(report, null, 2));
await browser.close();
gateway.close();
asr.kill("SIGKILL");
stopOllama();
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
if (failed) process.exit(1);
