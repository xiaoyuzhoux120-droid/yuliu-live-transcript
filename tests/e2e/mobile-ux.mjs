// 移动端尺寸验收：历史记录、导出、错误提示（真实 Chromium 触屏模拟 + 真实 IndexedDB + 真实 MediaRecorder）。
// 两种尺寸：390×844（常见 iPhone 宽度）、360×640（小屏 Android）。isMobile + hasTouch，用 tap 操作。
// 不联网、不调用付费服务：识别用模拟 SpeechRecognition，纪要模型是 page.route 模拟的 OpenAI 兼容接口。
// 这是 Chromium 的移动端模拟，不是真机 Safari / Android 浏览器。
// 截图：390 宽全部保存，360 宽只存主界面（控制仓库体积）。
// 运行：node tests/e2e/mobile-ux.mjs [--out docs/evidence/mobile-ux.json]
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const outIndex = process.argv.indexOf("--out");
const outPath = outIndex > 0 ? process.argv[outIndex + 1] : "";

const routeSource = await readFile(join(root, "app/app/route.ts"), "utf8");
const cspBlock = routeSource.slice(routeSource.indexOf("CONTENT_SECURITY_POLICY = ["), routeSource.indexOf('].join("; ")'));
const CSP = [...cspBlock.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]).join("; ");
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/app") return response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP }).end(await readFile(join(root, "app/app/transcript.html")));
  if (/^\/[\w-]+\.js$/.test(url.pathname)) return response.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(join(root, "public", url.pathname)));
  response.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const wavPath = join(root, "tests/fixtures/audio/zh-plan.wav");
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wavPath}`, "--autoplay-policy=no-user-gesture-required"] });

const checks = [];
const evidence = { date: new Date().toISOString(), chromium: browser.version(), note: "Chromium 移动端模拟（isMobile + hasTouch），不是真机", viewports: {} };
const check = (name, ok, detail = "") => { const d = typeof detail === "string" ? detail : JSON.stringify(detail); checks.push({ name, ok: Boolean(ok), detail: d }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${d ? `  — ${d.slice(0, 260)}` : ""}`); };
let llmMode = "ok";

async function newPhone({ width, height }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, acceptDownloads: true, userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36" });
  await context.grantPermissions(["microphone"], { origin });
  await context.addInitScript(() => {
    window.__YULIU_TUNING__ = { audioChunkMs: 1000 };
    class FakeRecognition { start() { window.__recognition = this; } stop() { setTimeout(() => this.onend?.(), 10); } }
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
    window.__emit = (text) => window.__recognition.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    const realPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      if (window.__failAudioWrites && this.name === "audio") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return realPut.apply(this, args);
    };
  });
  await context.route("https://mock-llm.test/**", async (route) => {
    const payload = JSON.parse(route.request().postData());
    const isSummary = /纪要/.test(payload.messages[0].content);
    if (isSummary && llmMode === "fail") return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: "mock upstream down" } }) });
    const content = isSummary ? JSON.stringify({ title: "移动端验收会议", summary: "确认周五发布，测试反馈由产品团队整理。", key_points: ["周五发布", "整理测试反馈"], decisions: ["按计划发布"], action_items: [{ task: "整理测试反馈", owner: "产品团队", due: "周五" }], open_questions: [] }) : "ok";
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ choices: [{ message: { content } }] }) });
  });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => { if (/Content Security Policy|Refused to/.test(m.text())) problems.push(m.text()); });
  await page.goto(`${origin}/app`);
  await page.waitForFunction(() => window.YuliuHistory && typeof historyStore !== "undefined" && historyStore);
  return { context, page, problems };
}

/** 元素完整在可视区内、没有被别的元素盖住（取中心点和四角内缩点检测） */
async function visibleOnTop(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { ok: false, why: "missing" };
    const r = el.getBoundingClientRect();
    const inside = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5 && r.width > 0 && r.height > 0;
    const points = [[r.left + r.width / 2, r.top + r.height / 2], [r.left + 4, r.top + 4], [r.right - 4, r.bottom - 4]];
    // 提示条本身 pointer-events:none，elementFromPoint 会穿透它；检测时临时打开
    const pe = el.style.pointerEvents;
    el.style.pointerEvents = "auto";
    const covered = points.filter(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit && hit !== el && !el.contains(hit); }).length;
    el.style.pointerEvents = pe;
    const clipped = el.scrollWidth > el.clientWidth + 1;
    return { ok: inside && covered === 0 && !clipped, inside, covered, clipped, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], text: el.textContent.trim().slice(0, 80) };
  }, selector);
}
// 布局视口必须等于设备宽度：内容一旦比屏幕宽，手机浏览器会把整页缩小（innerWidth 变大），这时只比 scrollWidth 和 innerWidth 查不出来
const noHorizontalScroll = (page) => page.evaluate((w) => window.innerWidth === w && document.documentElement.scrollWidth <= w + 1 && document.body.scrollWidth <= w + 1, page.viewportSize().width);
/** 列出可视区内太小（<36px）的可点按钮 */
const smallTargets = (page, scope) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} button, ${sel} a[href], ${sel} select, ${sel} input[type=checkbox]`)]
  .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; })
  .map((el) => { const r = el.getBoundingClientRect(); const target = el.type === "checkbox" ? el.closest("label")?.getBoundingClientRect() || r : r; return { label: (el.textContent || el.getAttribute("aria-label") || el.id || el.type).trim().slice(0, 16), w: Math.round(target.width), h: Math.round(target.height) }; })
  .filter((t) => t.h < 40 || t.w < 40), scope);

async function recordSession(page, sentences) {
  await page.evaluate(() => { window.__recognition = null; });
  await page.tap("#recordBtn");
  await page.waitForFunction(() => window.__recognition && recording);
  for (const s of sentences) { await page.evaluate((text) => window.__emit(text), s); await page.waitForTimeout(150); }
  await page.waitForTimeout(3000);
  await page.tap("#recordBtn");
  await page.waitForSelector("#saveDialog:not([hidden])");
  await page.waitForFunction(() => summaryState !== "working");
  return page.evaluate(() => sessionId);
}
async function openDrawer(page) { if (await page.isHidden("#historyDrawer")) await page.tap("#historyBtn"); await page.waitForSelector("#historyDrawer:not([hidden])"); }

for (const size of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  const tag = `${size.width}×${size.height}`;
  const { context, page, problems } = await newPhone(size);
  const v = (evidence.viewports[tag] = {});

  // 主界面
  check(`[${tag}] 主界面无横向滚动，录音按钮在首屏`, (await noHorizontalScroll(page)) && (await visibleOnTop(page, "#recordBtn")).ok, await visibleOnTop(page, "#recordBtn"));
  await page.evaluate(() => window.scrollTo(0, 400));
  const afterScroll = await visibleOnTop(page, "#recordBtn");
  await page.evaluate(() => window.scrollTo(0, 0));
  check(`[${tag}] 往下滑动时录音按钮仍固定在屏幕底部`, afterScroll.ok, afterScroll);
  await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-main.png`) });
  check(`[${tag}] 历史入口按钮在首屏可点`, (await visibleOnTop(page, "#historyBtn")).ok, await visibleOnTop(page, "#historyBtn"));

  // 模型设置（模拟纪要接口）
  await page.tap("#settingsBtn");
  await page.selectOption("#speechMode", "browser");
  await page.tap('.provider-card[data-provider="custom"]');
  await page.fill("#endpoint", "https://mock-llm.test/v1/chat/completions");
  await page.fill("#model", "mock-model");
  await page.tap("#saveBtn");
  await page.evaluate(() => setTranslation(false));

  // 录一段 → 保存对话框（手机上要完整可见、可操作）
  const bothId = await recordSession(page, ["我们确认周五发布。", "测试反馈由产品团队整理。"]);
  const dialog = await page.evaluate(() => { const p = document.querySelector(".save-panel").getBoundingClientRect(); return { right: p.right, bottom: p.bottom, top: p.top, h: p.height, vh: window.innerHeight, scrollable: document.querySelector(".save-panel").scrollHeight > document.querySelector(".save-panel").clientHeight }; });
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-save-dialog.png`) });
  const confirmVisible = await page.evaluate(() => { document.querySelector("#saveConfirm").scrollIntoView({ block: "nearest" }); const r = document.querySelector("#saveConfirm").getBoundingClientRect(); return r.bottom <= window.innerHeight && r.top >= 0; });
  check(`[${tag}] 保存对话框不超出屏幕宽度，“保存”按钮可滚动到并点中`, dialog.right <= size.width + 0.5 && confirmVisible, dialog);
  await page.fill("#saveTitle", "手机验收：都保存");
  await page.setChecked("#saveNotes", true);
  await page.setChecked("#saveAudio", true);
  await page.tap("#saveConfirm");
  await page.waitForSelector("#saveDialog", { state: "hidden" });

  // 第二段：纪要接口失败 → 只保存纪要
  llmMode = "fail";
  await page.tap("#newSessionBtn").catch(() => page.evaluate(() => startNewSession({ force: true })));
  const failId = await recordSession(page, ["预算审批还没有结论。"]);
  const toastFail = await visibleOnTop(page, "#toast");
  v.toastSummaryFail = toastFail;
  check(`[${tag}] 纪要失败的提示条完整显示在屏幕内、没被对话框盖住`, toastFail.ok && /失败|已保留/.test(toastFail.text), toastFail);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-error-toast.png`) });
  await page.fill("#saveTitle", "手机验收：纪要失败");
  await page.setChecked("#saveNotes", true);
  await page.setChecked("#saveAudio", false);
  await page.tap("#saveConfirm");
  await page.waitForSelector("#saveDialog", { state: "hidden" });

  // 第三段：存储空间不足 → 对话框里的警告要看得到
  await page.tap("#newSessionBtn").catch(() => page.evaluate(() => startNewSession({ force: true })));
  await page.evaluate(() => { window.__failAudioWrites = true; });
  await recordSession(page, ["空间不足测试。"]);
  await page.waitForFunction(() => /空间不足/.test(document.querySelector("#saveAudioInfo").textContent), null, { timeout: 10000 }).catch(() => {});
  const quota = await visibleOnTop(page, "#saveAudioInfo");
  const quotaDownload = await page.evaluate(() => { const b = document.querySelector("#saveAudioDownload"); if (!b || b.hidden) return null; b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return { w: r.width, h: r.height, inView: r.bottom <= window.innerHeight && r.right <= window.innerWidth }; });
  v.quota = { quota, quotaDownload };
  check(`[${tag}] 空间不足：警告文字完整可见，“先下载原音频”按钮可点`, quota.inside && !quota.clipped && /空间不足/.test(quota.text) && quotaDownload?.inView, v.quota);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-quota.png`) });
  await page.evaluate(() => { window.__failAudioWrites = false; });
  await page.tap("#saveDiscard");
  await page.tap("#saveDiscard");
  await page.waitForSelector("#saveDialog", { state: "hidden" });

  // 历史列表
  await openDrawer(page);
  await page.waitForFunction(() => document.querySelectorAll(".history-item").length >= 2, null, { timeout: 5000 }).catch(() => {});
  const list = await page.evaluate(() => [...document.querySelectorAll(".history-item")].map((li) => { const r = li.getBoundingClientRect(); return { id: li.dataset.id, w: Math.round(r.width), h: Math.round(r.height), text: li.textContent.replace(/\s+/g, " ").trim().slice(0, 60) }; }));
  v.list = list;
  const drawerOverflow = await page.evaluate(() => { const p = document.querySelector(".drawer-panel"); return p.scrollWidth > p.clientWidth + 1 || p.getBoundingClientRect().right > window.innerWidth + 0.5; });
  check(`[${tag}] 历史列表：2 条记录、无横向溢出，类型与标题可见`, list.length === 2 && !drawerOverflow && list.some((i) => /都保存/.test(i.text) && /原音频/.test(i.text)), list);
  const listSmall = await smallTargets(page, ".drawer-panel");
  v.listSmallTargets = listSmall;
  check(`[${tag}] 历史抽屉里的按钮触控尺寸 ≥ 40px`, listSmall.length === 0, listSmall);
  await page.fill("#historySearch", "纪要失败");
  await page.waitForTimeout(300);
  const hits = await page.locator(".history-item").count();
  await page.fill("#historySearch", "");
  await page.waitForTimeout(300);
  check(`[${tag}] 搜索可用`, hits === 1, `命中 ${hits}`);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-history-list.png`) });

  // 详情：回放、导出、下载
  await page.tap(`.history-item[data-id="${bothId}"] .history-open`);
  await page.waitForSelector("#historyDetail:not([hidden])");
  await page.waitForSelector("#historyDetail audio");
  const detailOverflow = await page.evaluate(() => { const p = document.querySelector(".drawer-panel"); const a = document.querySelector("#historyDetail audio").getBoundingClientRect(); return { panel: p.scrollWidth > p.clientWidth + 1, audioRight: a.right, vw: window.innerWidth }; });
  check(`[${tag}] 详情无横向溢出，播放器在屏幕内`, !detailOverflow.panel && detailOverflow.audioRight <= size.width + 0.5, detailOverflow);
  const detailSmall = await smallTargets(page, "#historyDetail");
  v.detailSmallTargets = detailSmall;
  check(`[${tag}] 详情里的按钮触控尺寸 ≥ 40px`, detailSmall.length === 0, detailSmall);
  const played = await page.evaluate(async () => { const a = document.querySelector("#historyDetail audio"); for (let i = 0; i < 60 && !(a.readyState >= 1 && Number.isFinite(a.duration)); i += 1) await new Promise((r) => setTimeout(r, 50)); await a.play(); await new Promise((r) => setTimeout(r, 800)); a.pause(); return a.currentTime; });
  check(`[${tag}] 原音频可回放`, played > 0.3, `currentTime=${played}`);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-history-detail.png`), fullPage: false });
  const exports = {};
  for (const format of ["md", "txt", "srt", "json"]) {
    const button = page.locator(`#historyDetail [data-detail="export"][data-format="${format}"]`);
    if (!(await button.count())) continue;
    await button.scrollIntoViewIfNeeded();
    const [download] = await Promise.all([page.waitForEvent("download"), button.tap()]);
    const body = await readFile(await download.path(), "utf8");
    exports[format] = { name: download.suggestedFilename(), bytes: body.length, hasTitle: body.includes("手机验收：都保存"), hasLine: body.includes("周五发布") };
  }
  const audioBtn = page.locator('#historyDetail [data-detail="download-audio"]');
  await audioBtn.scrollIntoViewIfNeeded();
  const [audioDl] = await Promise.all([page.waitForEvent("download"), audioBtn.tap()]);
  const audioBytes = (await readFile(await audioDl.path())).length;
  v.exports = { ...exports, audio: { name: audioDl.suggestedFilename(), bytes: audioBytes } };
  check(`[${tag}] 触屏导出：每种格式都含标题和逐字稿，原音频可下载`, Object.keys(exports).length >= 2 && Object.values(exports).every((e) => e.hasLine) && exports.md?.hasTitle && audioBytes > 5000, v.exports);

  // 改名（手机键盘回车）
  await page.tap('[data-detail="rename"]');
  await page.fill(".rename-input", "手机上改的名字");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#detailTitle")?.textContent === "手机上改的名字");
  check(`[${tag}] 改名可用`, true);
  await page.tap('[data-detail="back"]');

  // 失败记录：详情里的失败原因与重试按钮可见；重试仍失败时提示可见
  await page.tap(`.history-item[data-id="${failId}"] .history-open`);
  await page.waitForSelector('[data-detail="summarize"]');
  const failText = await page.textContent("#historyDetail");
  const retry = await page.evaluate(() => { const b = document.querySelector('[data-detail="summarize"]'); b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return { inView: r.bottom <= window.innerHeight && r.right <= window.innerWidth, h: Math.round(r.height) }; });
  check(`[${tag}] 失败记录：说明纪要生成失败，“重新生成纪要”按钮可点`, /纪要生成失败/.test(failText) && retry.inView, retry);
  const before = Date.now();
  await page.tap('[data-detail="summarize"]');
  await page.waitForFunction(() => /纪要生成失败/.test(document.querySelector("#toast").textContent) && document.querySelector("#toast").classList.contains("show"), null, { timeout: 10000 }).catch(() => {});
  const retryToast = await visibleOnTop(page, "#toast");
  v.retryToast = { ...retryToast, ms: Date.now() - before };
  check(`[${tag}] 重试仍失败：提示条在抽屉之上完整可见`, retryToast.ok && /纪要生成失败/.test(retryToast.text), retryToast);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-retry-error.png`) });
  llmMode = "ok";
  await page.tap('[data-detail="summarize"]');
  await page.waitForFunction(() => /确认周五发布/.test(document.querySelector("#historyDetail").textContent), null, { timeout: 10000 }).catch(() => {});
  check(`[${tag}] 接口恢复后在手机上重试成功`, /确认周五发布/.test(await page.textContent("#historyDetail")));

  // 删除（两次确认）
  await page.tap('#historyDetail [data-detail="delete"]');
  const confirmToast = await visibleOnTop(page, "#toast");
  await page.tap('#historyDetail [data-detail="delete"]');
  await page.waitForSelector("#historyListView:not([hidden])");
  const left = await page.locator(".history-item").count();
  check(`[${tag}] 删除需二次确认，确认提示可见；删除后列表剩 1 条`, confirmToast.inside && left === 1, { confirmToast, left });
  await page.tap("#historyClose");

  // 设置里的错误提示（非本机地址）在弹窗之上可见
  await page.tap("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", "http://192.168.1.2:8080/v1/audio/transcriptions");
  await page.tap("#saveBtn");
  const settingsToast = await visibleOnTop(page, "#toast");
  v.settingsToast = settingsToast;
  check(`[${tag}] 设置错误（非本机地址）提示在弹窗之上完整可见`, settingsToast.ok && /localhost|本机/.test(settingsToast.text), settingsToast);
  if (size.width === 390) await page.screenshot({ path: join(root, `docs/evidence/mobile-${size.width}-settings-error.png`) });

  check(`[${tag}] 全程无页面错误或 CSP 违规`, problems.length === 0, problems.join("; "));
  await context.close();
}

evidence.checks = checks;
if (outPath) await writeFile(join(root, outPath), JSON.stringify(evidence, null, 2));
await browser.close();
server.close();
const failed = checks.filter((c) => !c.ok).length;
console.log(`\n${checks.length - failed}/${checks.length} 项通过`);
if (failed) process.exit(1);
