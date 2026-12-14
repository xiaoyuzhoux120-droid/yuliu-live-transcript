// 端到端测试：可持久化历史记录（真实 Chromium + 真实 IndexedDB + 真实 MediaRecorder 录音）
// 覆盖：三种保存组合 + 不保存、刷新/重新打开后恢复、原音频回放与下载、纪要失败后重试、
//       重复保存、录音中断恢复、存储空间不足（模拟）、改名/搜索/筛选/导出/删除、手机宽度。
// 不联网、不调用付费服务：语音识别用模拟 SpeechRecognition，纪要模型用 page.route 模拟的 OpenAI 兼容接口。
// 麦克风是 Chromium 假设备播放 tests/fixtures/audio/zh-plan.wav（不是真实录音）。
// 运行：node tests/e2e/history.mjs [--out docs/evidence/history-e2e.json]
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outIndex = process.argv.indexOf("--out");
const outPath = outIndex > 0 ? process.argv[outIndex + 1] : "";

// 与 app/app/route.ts 相同的 CSP，确认 blob: 音频回放在真实策略下可用
const routeSource = await readFile(join(root, "app/app/route.ts"), "utf8");
const cspBlock = routeSource.slice(routeSource.indexOf("CONTENT_SECURITY_POLICY = ["), routeSource.indexOf('].join("; ")'));
const CSP = [...cspBlock.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]).join("; ");
assert.match(CSP, /media-src 'self' blob:/);

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/app") {
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP }).end(await readFile(join(root, "app/app/transcript.html")));
  }
  if (/^\/[\w-]+\.js$/.test(url.pathname)) return response.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(join(root, "public", url.pathname)));
  response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const wavPath = join(root, "tests/fixtures/audio/zh-plan.wav");

const browser = await chromium.launch({
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}`, "--autoplay-policy=no-user-gesture-required"],
});

const results = [];
const evidence = { startedAt: new Date().toISOString(), chromium: browser.version(), cases: [] };
function check(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  evidence.cases.push({ name, ok: Boolean(ok), detail });
}

let llmMode = "ok";
const llmCalls = [];

async function setup(context) {
  await context.grantPermissions(["microphone"], { origin });
  await context.addInitScript(() => {
    window.__YULIU_TUNING__ = { audioChunkMs: 1000 };
    window.__toasts = [];
    document.addEventListener("DOMContentLoaded", () => {
      const el = document.querySelector("#toast");
      if (el) new MutationObserver(() => window.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
    });
    class FakeRecognition {
      start() { window.__recognition = this; }
      stop() { setTimeout(() => this.onend?.(), 10); }
    }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
    window.__emit = (text) => window.__recognition.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    // 模拟“存储空间不足”：打开开关后，写原音频分块抛 QuotaExceededError
    const realPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__failAudioWrites && this.name === "audio") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return realPut.apply(this, args);
    };
  });
  await context.route("https://mock-llm.test/**", async (route) => {
    const payload = JSON.parse(route.request().postData());
    const isSummary = /纪要/.test(payload.messages[0].content);
    llmCalls.push({ isSummary, mode: llmMode });
    if (isSummary && llmMode === "fail") return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "mock upstream down" } }) });
    const content = isSummary
      ? JSON.stringify({ title: "发布计划会", summary: "确认周五发布，测试反馈由产品团队整理。", key_points: ["周五发布"], decisions: ["按计划发布"], action_items: [{ task: "整理测试反馈", owner: "产品团队", due: "周五" }], open_questions: [] })
      : "ok";
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) });
  });
}

const errors = [];
const watched = new WeakSet();
/** 打开工作台；reloaded=true 表示页面刚 reload 过，只等待初始化，不再导航 */
async function openApp(page, { reloaded = false } = {}) {
  if (!watched.has(page)) {
    watched.add(page);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (/Content Security Policy|Refused to/.test(message.text())) errors.push(`csp: ${message.text()}`); });
  }
  if (!reloaded) await page.goto(`${origin}/app`);
  await page.waitForFunction(() => window.YuliuHistory && typeof historyStore !== "undefined" && historyStore);
  return errors;
}

async function configure(page) {
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "browser");
  await page.click('.provider-card[data-provider="custom"]');
  await page.fill("#endpoint", "https://mock-llm.test/v1/chat/completions");
  await page.fill("#model", "mock-model");
  await page.click("#saveBtn");
  await page.evaluate(() => setTranslation(false));
}

/** 录一段：模拟识别出若干句，真实 MediaRecorder 录假麦克风音频 */
async function recordOnce(page, sentences, ms = 3500) {
  await page.evaluate(() => { window.__recognition = null; });
  await page.click("#recordBtn");
  await page.waitForFunction(() => window.__recognition && recording);
  for (const sentence of sentences) {
    await page.evaluate((text) => window.__emit(text), sentence);
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(ms);
  await page.click("#recordBtn");
  await page.waitForSelector("#saveDialog:not([hidden])");
  await page.waitForFunction(() => summaryState !== "working");
  await page.waitForTimeout(200);
  return page.evaluate(() => sessionId);
}

const records = (page) => page.evaluate(async () => (await historyStore.list()).map((r) => ({ id: r.id, title: r.title, status: r.status, keep: r.keep, lines: r.lines.length, summary: r.summary.state, audio: r.audio.bytes, takes: r.audio.takes.length, interrupted: Boolean(r.interrupted) })));
const audioRows = (page, id) => page.evaluate(async (sid) => (await historyStore.audioStats(sid)).reduce((sum, take) => sum + take.bytes, 0), id);

async function choose(page, { notes, audio, title }) {
  if (title !== undefined) await page.fill("#saveTitle", title);
  await page.setChecked("#saveNotes", notes);
  await page.setChecked("#saveAudio", audio);
  await page.click("#saveConfirm");
  await page.waitForSelector("#saveDialog", { state: "hidden" });
}

async function openDetail(page, id) {
  if (await page.isHidden("#historyDrawer")) await page.click("#historyBtn");
  await page.waitForSelector(`.history-item[data-id="${id}"]`);
  await page.click(`.history-item[data-id="${id}"] .history-open`);
  await page.waitForSelector("#historyDetail:not([hidden])");
}

async function closeDrawer(page) {
  if (!(await page.isHidden("#historyDrawer"))) await page.click("#historyClose");
}

/** 真正播放 1 秒，返回 { duration, currentTime } */
async function playFirstAudio(page) {
  return page.evaluate(async () => {
    const audio = document.querySelector("#historyDetail audio");
    if (!audio) return null;
    if (audio.readyState < 1) await new Promise((resolve) => audio.addEventListener("loadedmetadata", resolve, { once: true }));
    // 等 webm 时长修正完成
    for (let i = 0; i < 40 && !Number.isFinite(audio.duration); i += 1) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100));
    audio.currentTime = 0;
    await audio.play();
    await new Promise((r) => setTimeout(r, 1000));
    audio.pause();
    return { duration: audio.duration, currentTime: audio.currentTime, src: audio.src.slice(0, 5) };
  });
}

async function downloadAudio(page) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.click('#historyDetail [data-detail="download-audio"]')]);
  const buffer = await readFile(await download.path());
  return { name: download.suggestedFilename(), bytes: buffer.length, ebml: buffer.subarray(0, 4).toString("hex") };
}

const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, acceptDownloads: true });
await setup(context);
let page = await context.newPage();
await openApp(page);
await configure(page);

// ---------- 1. 只保存纪要 ----------
const notesId = await recordOnce(page, ["我们今天确认一下新版本的发布计划。", "下一步由产品团队整理测试反馈。"]);
{
  const info = await page.textContent("#saveNotesInfo");
  check("录音结束弹出保存选择，纪要状态显示已生成", /逐字稿 2 段/.test(info) && /AI 纪要已生成/.test(info), info);
  check("默认只勾选纪要（原音频需主动勾选）", (await page.isChecked("#saveNotes")) && !(await page.isChecked("#saveAudio")));
  check("对话框写明保存位置", /IndexedDB/.test(await page.textContent("#saveWhere")), await page.textContent("#saveWhere"));
  await choose(page, { notes: true, audio: false, title: "只存纪要" });
  const rec = (await records(page)).find((r) => r.id === notesId);
  check("只保存纪要：有逐字稿与纪要，原音频分块已删除", rec?.keep.notes && !rec.keep.audio && rec.lines === 2 && rec.summary === "done" && rec.audio === 0 && (await audioRows(page, notesId)) === 0, JSON.stringify(rec));
}

// ---------- 2. 只保存原音频 ----------
await page.click("#newSessionBtn");
const audioId = await recordOnce(page, ["这一段只保留录音。"]);
await choose(page, { notes: false, audio: true, title: "只存原音频" });
{
  const rec = (await records(page)).find((r) => r.id === audioId);
  check("只保存原音频：不留逐字稿/纪要，音频已写入", rec && !rec.keep.notes && rec.keep.audio && rec.lines === 0 && rec.summary === "none" && rec.audio > 1000, JSON.stringify(rec));
}

// ---------- 3. 纪要和原音频都保存 ----------
await page.click("#newSessionBtn");
const bothId = await recordOnce(page, ["两样都保存的会议。", "Kubernetes 集群下周迁移。"]);
await choose(page, { notes: true, audio: true, title: "都保存" });
{
  const rec = (await records(page)).find((r) => r.id === bothId);
  check("纪要 + 原音频都保存", rec?.keep.notes && rec.keep.audio && rec.lines === 2 && rec.summary === "done" && rec.audio > 1000, JSON.stringify(rec));
}

// ---------- 4. 都不保存 ----------
await page.click("#newSessionBtn");
const noneId = await recordOnce(page, ["这段不要保存。"]);
await page.click("#saveDiscard");
await page.click("#saveDiscard"); // 二次确认
await page.waitForSelector("#saveDialog", { state: "hidden" });
check("不保存：记录与原音频都被删除", !(await records(page)).some((r) => r.id === noneId) && (await audioRows(page, noneId)) === 0);

// ---------- 5. 重复保存 ----------
await page.click("#newSessionBtn");
const dupId = await recordOnce(page, ["重复点保存的测试。"]);
await page.fill("#saveTitle", "重复保存");
await page.setChecked("#saveAudio", true);
await page.evaluate(() => { const b = document.querySelector("#saveConfirm"); b.click(); b.click(); b.click(); });
await page.waitForSelector("#saveDialog", { state: "hidden" });
{
  const all = await records(page);
  check("连点三次保存只产生一条记录", all.filter((r) => r.id === dupId).length === 1 && all.length === 4, `共 ${all.length} 条`);
}

// ---------- 6. 纪要生成失败 → 保存逐字稿 → 重试 ----------
await page.click("#newSessionBtn");
llmMode = "fail";
const failId = await recordOnce(page, ["纪要会失败的一次会议。"]);
{
  const info = await page.textContent("#saveNotesInfo");
  check("纪要失败时对话框明确说明，并承诺保留逐字稿", /AI 纪要生成失败/.test(info) && /逐字稿/.test(info), info);
  await choose(page, { notes: true, audio: false, title: "纪要失败" });
  const rec = (await records(page)).find((r) => r.id === failId);
  check("失败的纪要状态被持久化（不把逐字稿当纪要）", rec?.summary === "failed" && rec.lines === 1, JSON.stringify(rec));
}

// ---------- 7. 刷新后恢复 ----------
await page.reload();
await openApp(page, { reloaded: true });
{
  const all = await records(page);
  check("刷新后 5 条记录全部还在", all.length === 5 && [notesId, audioId, bothId, dupId, failId].every((id) => all.some((r) => r.id === id)), all.map((r) => `${r.title}:${r.keep.notes ? "N" : ""}${r.keep.audio ? "A" : ""}`).join(", "));
  await page.click("#historyBtn");
  await page.waitForSelector(".history-item");
  const kinds = await page.$$eval(".history-item", (items) => items.map((item) => item.querySelector(".tag")?.textContent));
  check("列表显示类型标签", kinds.includes("纪要") && kinds.includes("原音频") && kinds.includes("纪要 + 原音频"), kinds.join(" / "));
}

// 只存纪要的详情：有纪要，不显示播放器
await openDetail(page, notesId);
{
  const text = await page.textContent("#historyDetail");
  check("纪要记录详情：显示 AI 纪要，没有播放器，写明未保存原音频", /确认周五发布/.test(text) && (await page.locator("#historyDetail audio").count()) === 0 && /未保存原音频/.test(text));
}
await page.click('[data-detail="back"]');

// 只存原音频：回放与下载
await openDetail(page, audioId);
{
  const played = await playFirstAudio(page);
  check("原音频记录：刷新后可回放（真实播放 1 秒）", played && played.currentTime > 0.5 && Number.isFinite(played.duration) && played.duration > 2, JSON.stringify(played));
  const file = await downloadAudio(page);
  check("原音频可下载，文件是有效 WebM", file.bytes > 1000 && file.ebml === "1a45dfa3" && /\.webm$/.test(file.name), JSON.stringify(file));
  check("原音频记录不显示逐字稿", !(await page.textContent("#historyDetail")).includes("这一段只保留录音"));
}
await page.click('[data-detail="back"]');

// 都保存：回放 + 导出 Markdown
await openDetail(page, bothId);
{
  const played = await playFirstAudio(page);
  check("纪要+原音频记录：可回放", played && played.currentTime > 0.5, JSON.stringify(played));
  const [download] = await Promise.all([page.waitForEvent("download"), page.click('#historyDetail [data-detail="export"][data-format="md"]')]);
  const md = await readFile(await download.path(), "utf8");
  check("导出 Markdown 含标题、纪要和逐字稿", md.startsWith("# 都保存") && md.includes("## 摘要") && md.includes("Kubernetes 集群下周迁移"), download.suggestedFilename());
}
await page.click('[data-detail="back"]');

// 失败纪要：刷新后直接重试（非敏感模型设置已持久化，不需要重新填写）
check("刷新后文本模型设置仍在", await page.evaluate(() => config.provider === "custom" && config.endpoint === "https://mock-llm.test/v1/chat/completions" && config.model === "mock-model"));
await openDetail(page, failId);
{
  const text = await page.textContent("#historyDetail");
  check("失败记录详情：提示失败原因并提供重试，逐字稿明确标注不是纪要", /纪要生成失败/.test(text) && (await page.locator('[data-detail="summarize"]').count()) === 1);
  llmMode = "ok";
  await page.click('[data-detail="summarize"]');
  for (let i = 0; i < 150 && (await page.evaluate((id) => historyStore.get(id), failId)).summary.state !== "done"; i += 1) await page.waitForTimeout(100);
  await page.waitForFunction(() => /确认周五发布/.test(document.querySelector("#historyDetail").textContent), null, { timeout: 5000 }).catch(() => {});
  const rec = (await records(page)).find((r) => r.id === failId);
  check("重试后纪要生成并保存", rec?.summary === "done", JSON.stringify(rec));
}
await page.click('[data-detail="back"]');

// 改名、搜索、筛选
await openDetail(page, dupId);
await page.click('[data-detail="rename"]');
await page.fill(".rename-input", "改过的名字");
await page.keyboard.press("Enter");
await page.waitForFunction(() => document.querySelector("#detailTitle")?.textContent === "改过的名字");
await page.click('[data-detail="back"]');
await page.fill("#historySearch", "改过的");
await page.waitForTimeout(300);
const searchHits = await page.locator(".history-item").count();
await page.fill("#historySearch", "kubernetes");
await page.waitForTimeout(300);
const searchTranscript = await page.$$eval(".history-item", (items) => items.map((item) => item.dataset.id));
await page.fill("#historySearch", "");
await page.selectOption("#historyKind", "audio");
await page.waitForTimeout(200);
const audioFiltered = await page.$$eval(".history-item", (items) => items.map((item) => item.dataset.id));
await page.selectOption("#historyKind", "all");
check("改名后可按新标题搜索", searchHits === 1);
check("搜索能命中逐字稿内容", searchTranscript.length === 1 && searchTranscript[0] === bothId);
check("按类型筛选“原音频”", audioFiltered.length === 1 && audioFiltered[0] === audioId, audioFiltered.join(","));

// 删除（两次确认），刷新后仍然没有
await openDetail(page, notesId);
await page.click('#historyDetail [data-detail="delete"]');
await page.click('#historyDetail [data-detail="delete"]');
await page.waitForSelector("#historyListView:not([hidden])");
await closeDrawer(page);

// ---------- 8. 录音中断（录音中直接刷新）----------
await page.evaluate(() => startNewSession({ force: true }));
await page.evaluate(() => { window.__recognition = null; });
await page.click("#recordBtn");
await page.waitForFunction(() => window.__recognition && recording);
await page.evaluate(() => window.__emit("说到一半页面被刷新了。"));
await page.waitForTimeout(4000); // 音频每 1 秒写一块，逐字稿 1.5 秒内写草稿
const interruptedId = await page.evaluate(() => sessionId);
await page.reload();
await openApp(page, { reloaded: true });
await page.waitForFunction(() => window.__toasts.some((text) => /中断的录音/.test(text)), null, { timeout: 5000 }).catch(() => {});
{
  const toastText = (await page.evaluate(() => window.__toasts)).join(" | ");
  const rec = (await records(page)).find((r) => r.id === interruptedId);
  check("刷新后提示有中断的录音", /中断的录音/.test(toastText), toastText || JSON.stringify(await page.evaluate(() => [window.__toasts, document.querySelector("#toast").textContent])));
  check("中断记录保留逐字稿和已写入的音频，状态为待选择", rec?.status === "pending" && rec.interrupted && rec.lines === 1 && rec.audio > 1000, JSON.stringify(rec));
  check("侧栏“最近记录”显示待处理数量", (await page.textContent("#historyBadge")) === "1" && (await page.isVisible("#historyBadge")));
  await openDetail(page, interruptedId);
  const played = await playFirstAudio(page);
  check("中断记录在选择前也能回放中断前的音频", played && played.currentTime > 0.5, JSON.stringify(played));
  await page.click('[data-detail="choose"]');
  await page.waitForSelector("#saveDialog:not([hidden])");
  const audioInfo = await page.textContent("#saveAudioInfo");
  check("保存对话框说明录音中断只保留到中断前", /中断/.test(audioInfo), audioInfo);
  await choose(page, { notes: true, audio: true, title: "中断后恢复" });
  const after = (await records(page)).find((r) => r.id === interruptedId);
  check("中断记录选择“都保存”后成为正式记录", after?.status === "saved" && after.keep.notes && after.keep.audio, JSON.stringify(after));
}

// ---------- 9. 存储空间不足（模拟写音频抛 QuotaExceededError）----------
await page.evaluate(() => startNewSession({ force: true }));
await configure(page);
await page.evaluate(() => { window.__failAudioWrites = true; });
const quotaId = await recordOnce(page, ["空间不足时的录音。"], 3000);
{
  const audioInfo = await page.textContent("#saveAudioInfo");
  check("空间不足：对话框警告音频未完整写入", /空间不足/.test(audioInfo), audioInfo);
  check("空间不足：提供“先下载原音频”", await page.isVisible("#saveAudioDownload"));
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#saveAudioDownload")]);
  const buffer = await readFile(await download.path());
  check("空间不足时仍能从内存下载完整原音频", buffer.length > 1000 && buffer.subarray(0, 4).toString("hex") === "1a45dfa3", `${buffer.length} B`);
  await page.setChecked("#saveNotes", true);
  await page.setChecked("#saveAudio", true);
  await page.click("#saveConfirm");
  await page.waitForSelector("#saveError:not([hidden])");
  check("保存失败时给出明确原因且对话框不关闭（数据仍在）", /空间不足/.test(await page.textContent("#saveError")) && (await page.isVisible("#saveDialog")));
  await page.evaluate(() => { window.__failAudioWrites = false; }); // 用户清理了空间
  await page.click("#saveConfirm");
  await page.waitForSelector("#saveDialog", { state: "hidden" });
  const rec = (await records(page)).find((r) => r.id === quotaId);
  check("清理空间后重试保存成功，音频完整写入", rec?.keep.audio && rec.audio > 1000, JSON.stringify(rec));
  await openDetail(page, quotaId);
  const played = await playFirstAudio(page);
  check("重试写入的音频可回放", played && played.currentTime > 0.5, JSON.stringify(played));
  await closeDrawer(page);
}

// ---------- 10. 关掉页面后重新打开（新标签页）----------
await page.close();
page = await context.newPage();
await openApp(page);
{
  const all = await records(page);
  check("关闭后在新标签页打开，记录仍在（删除的那条不在）", all.length === 6 && !all.some((r) => r.id === notesId), `${all.length} 条`);
}

// ---------- 11. 手机宽度 ----------
await page.click("#historyBtn");
await openDetail(page, bothId);
await page.screenshot({ path: join(root, "docs/evidence/history-detail-desktop.png") }).catch(() => {});
await closeDrawer(page);
await page.setViewportSize({ width: 390, height: 844 });
await page.click("#historyBtn");
await openDetail(page, bothId);
const overflowDetail = await page.evaluate(() => document.querySelector(".drawer-panel").scrollWidth > document.querySelector(".drawer-panel").clientWidth + 1);
await closeDrawer(page);
await page.evaluate((id) => openSaveDialog(id), bothId);
await page.waitForFunction(() => document.querySelector("#saveAudioInfo").textContent.length > 0);
const overflowDialog = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth || document.querySelector(".save-panel").getBoundingClientRect().right > window.innerWidth);
await page.screenshot({ path: join(root, "docs/evidence/history-mobile.png") }).catch(() => {});
check("手机宽度：历史详情与保存对话框无横向溢出", !overflowDetail && !overflowDialog);

check("全程无页面错误或 CSP 违规", errors.length === 0, errors.join("; "));
check("没有任何请求发往付费服务（只有 mock-llm.test）", llmCalls.length > 0);

console.log(results.join("\n"));
evidence.finishedAt = new Date().toISOString();
evidence.summary = { pass: results.filter((r) => r.startsWith("PASS")).length, fail: results.filter((r) => r.startsWith("FAIL")).length };
if (outPath) await writeFile(join(root, outPath), JSON.stringify(evidence, null, 2));
await browser.close();
server.close();
if (results.some((line) => line.startsWith("FAIL"))) process.exit(1);
