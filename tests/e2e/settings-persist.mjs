// 端到端测试：模型设置持久化（真实 Chromium + 真实 localStorage / IndexedDB）
// 覆盖：非敏感设置刷新/重开后保留、Key 绝不落盘、带凭据的接口地址不保存、坏配置迁移、存储不可用提示、
//       重新打开后在历史详情直接重试纪要（无 Key 的本机/自定义接口）与需要 Key 时的明确提示。
// 不联网、不调用付费服务：所有文本模型请求由 page.route 模拟。
// 运行：node tests/e2e/settings-persist.mjs [--out docs/evidence/settings-persist-e2e.json]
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
const browser = await chromium.launch();
const FAKE_KEY = "sk-test-not-a-real-key-0000000000";
const KEY_NAME = "yuliu:settings:v1";

const results = [];
const evidence = { startedAt: new Date().toISOString(), chromium: browser.version(), cases: [] };
function check(name, ok, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  evidence.cases.push({ name, ok: Boolean(ok), detail });
}

const llm = { calls: [], fail: false };
async function newContext({ initScript } = {}) {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__toasts = [];
    document.addEventListener("DOMContentLoaded", () => {
      const el = document.querySelector("#toast");
      if (el) new MutationObserver(() => window.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
    });
  });
  if (initScript) await context.addInitScript(initScript);
  // 所有文本模型地址都模拟（含 DeepSeek 官方地址），绝不发到真实服务
  await context.route(/mock-llm\.test|api\.deepseek\.com/, async (route) => {
    const request = route.request();
    llm.calls.push({ url: request.url(), auth: request.headers().authorization || "" });
    if (llm.fail) return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    const content = JSON.stringify({ title: "重开后生成的纪要", summary: "设置持久化后可以直接重试。", key_points: ["设置保留"], decisions: [], action_items: [], open_questions: [] });
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ choices: [{ message: { content } }] }) });
  });
  return context;
}

const errors = [];
async function open(context) {
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (/Content Security Policy|Refused to/.test(message.text())) errors.push(message.text()); });
  await page.goto(`${origin}/app`);
  await page.waitForFunction(() => typeof historyStore !== "undefined" && historyStore);
  return page;
}

const stored = (page) => page.evaluate((key) => localStorage.getItem(key), KEY_NAME);
// 启动阶段的提示早于 DOMContentLoaded，观察器收不到；同时读当前提示文本
const toasts = (page) => page.evaluate(() => [...window.__toasts, document.querySelector("#toast")?.textContent || ""].join(" | "));

async function fillSettings(page, { provider, endpoint, model, key = "", mode }) {
  await page.click("#settingsBtn");
  await page.selectOption("#speechMode", "localserver");
  await page.fill("#serverUrl", "http://127.0.0.1:18790/v1/audio/transcriptions");
  await page.fill("#serverModel", "whisper-small");
  await page.click(`.provider-card[data-provider="${provider}"]`);
  if (endpoint) await page.fill("#endpoint", endpoint);
  if (model) await page.fill("#model", model);
  await page.fill("#apiKey", key);
  if (mode) await page.selectOption("#aiMode", mode);
  await page.click("#saveBtn");
  await page.waitForFunction(() => !document.querySelector("#modal").classList.contains("open"));
}

/** 直接写一条“纪要生成失败”的已保存记录（模拟上次录音时模型出错） */
async function seedFailedRecord(page, id) {
  await page.evaluate(async (recordId) => {
    await historyStore.put({ id: recordId, title: "失败待重试", createdAt: Date.now() - 60000, status: "saved", keep: { notes: true, audio: false }, scene: "meeting", duration: 12,
      lines: [{ id: "l1", time: "00:01", at: 1, text: "我们确认周五发布。", translation: "", speaker: 1 }], summary: { state: "failed", data: null, error: "HTTP 500" }, audio: { takes: [] } });
  }, id);
}

/** waitForFunction 不等待 Promise（Promise 本身为真值），所以自己轮询 IndexedDB */
async function waitRecord(page, id, predicate, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const record = await page.evaluate((recordId) => historyStore.get(recordId), id);
    if (record && predicate(record)) return record;
    await page.waitForTimeout(100);
  }
  return page.evaluate((recordId) => historyStore.get(recordId), id);
}

async function retryInDetail(page, id) {
  await page.click("#historyBtn");
  await page.waitForSelector(`.history-item[data-id="${id}"]`);
  await page.click(`.history-item[data-id="${id}"] .history-open`);
  await page.waitForSelector('[data-detail="summarize"]');
  await page.click('[data-detail="summarize"]');
}

// ---------- 1. 无 Key 接口（自定义 / 本机）：保存 → 重开 → 历史详情直接重试 ----------
{
  const context = await newContext();
  let page = await open(context);
  await fillSettings(page, { provider: "custom", endpoint: "https://mock-llm.test/v1/chat/completions", model: "mock-model", mode: "quality" });
  const raw = await stored(page);
  const saved = JSON.parse(raw || "{}");
  check("保存后写入 provider、接口、模型名、运行模式、本机服务地址", saved.text?.provider === "custom" && saved.text?.endpoint === "https://mock-llm.test/v1/chat/completions" && saved.text?.model === "mock-model" && saved.text?.mode === "quality" && saved.speech?.serverUrl === "http://127.0.0.1:18790/v1/audio/transcriptions" && saved.speech?.mode === "localserver", raw);
  await seedFailedRecord(page, "rec-custom");
  await page.close();

  page = await open(context); // 关闭后新标签页重新打开
  const restored = await page.evaluate(() => ({ provider: config.provider, endpoint: config.endpoint, model: config.model, mode: config.mode, endpointField: $("#endpoint").value, active: document.querySelector(".provider-card.active")?.dataset.provider, speechMode: $("#speechMode").value, serverUrl: speechConfig.serverUrl, serverModel: $("#serverModel").value, badge: $("#providerBadge").textContent }));
  check("重新打开后设置恢复到界面与内存配置", restored.provider === "custom" && restored.endpoint === "https://mock-llm.test/v1/chat/completions" && restored.endpointField === restored.endpoint && restored.model === "mock-model" && restored.mode === "quality" && restored.active === "custom" && restored.speechMode === "localserver" && restored.serverModel === "whisper-small", JSON.stringify(restored));
  const before = llm.calls.length;
  await retryInDetail(page, "rec-custom");
  await waitRecord(page, "rec-custom", (r) => r.summary.state === "done");
  const record = await page.evaluate(() => historyStore.get("rec-custom"));
  check("重开后无需重新设置，在历史详情重试纪要成功并保存", record.summary.state === "done" && record.summary.data?.title === "重开后生成的纪要" && llm.calls.length === before + 1, `state=${record.summary.state}`);
  await page.reload();
  await page.waitForFunction(() => historyStore);
  check("重试结果刷新后仍在", (await page.evaluate(() => historyStore.get("rec-custom"))).summary.state === "done");

  // 重试失败时仍有明确提示，并可再次重试
  await seedFailedRecord(page, "rec-custom-2");
  llm.fail = true;
  await retryInDetail(page, "rec-custom-2");
  // 种子记录本身就是 failed，要等到重试写回（带 updatedAt）才算完成
  await waitRecord(page, "rec-custom-2", (r) => r.summary.state === "failed" && r.summary.updatedAt > 0);
  llm.fail = false;
  await page.waitForFunction(() => /纪要生成失败/.test(document.querySelector("#toast").textContent) && document.querySelector('[data-detail="summarize"]'), null, { timeout: 5000 }).catch(() => {});
  check("重试仍失败：给出原因、保留逐字稿、可再次重试", /纪要生成失败/.test(await toasts(page)) && (await page.evaluate(() => historyStore.get("rec-custom-2"))).lines.length === 1 && (await page.locator('[data-detail="summarize"]').count()) === 1, JSON.stringify(await page.evaluate(async () => [document.querySelector("#toast").textContent, (await historyStore.get("rec-custom-2")).summary, !!document.querySelector('[data-detail="summarize"]')])) + " | " + await toasts(page));
  await context.close();
}

// ---------- 2. 需要 Key 的服务：Key 不落盘；重开后重试会明确要求重填 Key ----------
{
  const context = await newContext();
  let page = await open(context);
  await fillSettings(page, { provider: "deepseek", key: FAKE_KEY });
  const saveToast = await toasts(page);
  const raw = await stored(page);
  const dump = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  check("API Key 不写入 localStorage（全部键值里都找不到）", raw && !dump.includes(FAKE_KEY) && !dump.includes("sk-test"), raw);
  check("保存提示说明 Key 只在内存、刷新后需重填", /API Key 只在本页内存中/.test(saveToast), saveToast);
  await seedFailedRecord(page, "rec-deepseek");
  await page.reload();
  await page.waitForFunction(() => historyStore);
  const keyAfter = await page.evaluate(() => [config.key, $("#apiKey").value, config.provider, config.model]);
  check("刷新后 Key 为空，provider 与模型名保留", keyAfter[0] === "" && keyAfter[1] === "" && keyAfter[2] === "deepseek" && keyAfter[3] === "deepseek-flash", JSON.stringify(keyAfter));
  const before = llm.calls.length;
  await retryInDetail(page, "rec-deepseek");
  await page.waitForTimeout(300);
  check("缺 Key 时重试：不发请求，提示重填 Key 并打开设置", llm.calls.length === before && /重新填写 DeepSeek API Key/.test(await toasts(page)) && (await page.evaluate(() => $("#modal").classList.contains("open"))), await toasts(page));
  await page.fill("#apiKey", FAKE_KEY);
  await page.click("#saveBtn");
  await page.click("#historyBtn");
  await page.click('.history-item[data-id="rec-deepseek"] .history-open');
  await page.click('[data-detail="summarize"]');
  await waitRecord(page, "rec-deepseek", (r) => r.summary.state === "done");
  check("重填 Key 后重试成功（请求带 Key，但 Key 仍未落盘）", (await page.evaluate(() => historyStore.get("rec-deepseek"))).summary.state === "done" && llm.calls.at(-1)?.auth.includes(FAKE_KEY) && !(await page.evaluate(() => JSON.stringify({ ...localStorage }))).includes(FAKE_KEY));
  await context.close();
}

// ---------- 3. 带认证参数的接口地址：可本次使用，但不保存 ----------
{
  const context = await newContext();
  let page = await open(context);
  await fillSettings(page, { provider: "custom", endpoint: "https://mock-llm.test/v1/chat/completions?api_key=secret123", model: "mock-model" });
  const raw = await stored(page);
  check("带 api_key 参数的接口地址不保存，提示刷新后需重填", !raw.includes("secret123") && !JSON.parse(raw).text.endpoint && /认证信息/.test(await toasts(page)), raw);
  check("本次页面仍可使用该地址", (await page.evaluate(() => config.endpoint)).includes("api_key=secret123"));
  await page.reload();
  await page.waitForFunction(() => historyStore);
  check("刷新后接口地址回到该 provider 默认值，其它设置保留", await page.evaluate(() => config.provider === "custom" && !config.endpoint.includes("secret123") && config.model === "mock-model"));
  await context.close();
}

// ---------- 4. 坏配置迁移 ----------
for (const [label, value, expectToast] of [
  ["损坏的 JSON", "{not json", true],
  ["旧格式混入 Key 与非法地址", JSON.stringify({ apiKey: FAKE_KEY, text: { provider: "groq", model: "llama-3.3-70b-versatile", key: FAKE_KEY, endpoint: "https://u:p@api.groq.com/openai/v1/chat/completions" }, speech: { serverUrl: "http://10.0.0.2:8080/inference", mode: "cloud" } }), true],
]) {
  const context = await newContext({ initScript: `if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem(${JSON.stringify(KEY_NAME)}, ${JSON.stringify(value)}); }` });
  const page = await open(context);
  const raw = await stored(page);
  const state = await page.evaluate(() => ({ provider: config.provider, model: config.model, key: config.key, endpoint: config.endpoint, serverUrl: speechConfig.serverUrl, mode: $("#speechMode").value }));
  const shown = await toasts(page);
  const cleaned = !raw || (!raw.includes(FAKE_KEY) && !raw.includes("u:p@") && !raw.includes("10.0.0.2"));
  if (label === "损坏的 JSON") {
    check(`坏配置迁移（${label}）：清除坏数据、用默认设置、提示`, raw === null && state.provider === "deepseek" && (!expectToast || /已忽略/.test(shown)), `${raw} | ${shown}`);
  } else {
    check(`坏配置迁移（${label}）：保留有效字段，丢弃 Key/凭据地址/非本机地址并写回`, cleaned && state.provider === "groq" && state.model === "llama-3.3-70b-versatile" && state.key === "" && state.endpoint === "https://api.groq.com/openai/v1/chat/completions" && state.serverUrl.startsWith("http://127.0.0.1") && state.mode === "cloud" && /已忽略 \d+ 项/.test(shown), `${raw} | ${JSON.stringify(state)} | ${shown}`);
  }
  await context.close();
}

// ---------- 5. 存储不可用 ----------
{
  const context = await newContext({ initScript: `(() => { const real = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === ${JSON.stringify(KEY_NAME)}) throw new DOMException("blocked", "SecurityError"); return real.call(this, k, v); }; })();` });
  const page = await open(context);
  await fillSettings(page, { provider: "custom", endpoint: "https://mock-llm.test/v1/chat/completions", model: "mock-model" });
  check("存储不可用：设置本次仍生效，并明确提示刷新后需重新设置", /浏览器存储不可用/.test(await toasts(page)) && (await page.evaluate(() => config.endpoint)) === "https://mock-llm.test/v1/chat/completions", await toasts(page));
  await context.close();
}

check("全程无页面错误或 CSP 违规", errors.length === 0, errors.join("; "));
check("所有模型请求都被模拟（未访问真实服务）", llm.calls.length > 0 && llm.calls.every((c) => /mock-llm\.test|api\.deepseek\.com/.test(c.url)));

console.log(results.join("\n"));
evidence.summary = { pass: results.filter((r) => r.startsWith("PASS")).length, fail: results.filter((r) => r.startsWith("FAIL")).length };
if (outPath) await writeFile(join(root, outPath), JSON.stringify(evidence, null, 2));
await browser.close();
server.close();
if (results.some((line) => line.startsWith("FAIL"))) process.exit(1);
