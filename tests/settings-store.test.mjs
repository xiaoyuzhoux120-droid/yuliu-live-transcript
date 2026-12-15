// 设置持久化（public/settings-store.js）单元测试：只存非敏感设置，绝不保存密钥/带凭据的 URL
import { test } from "node:test";
import assert from "node:assert/strict";

await import("../public/settings-store.js");
const S = globalThis.YuliuSettings;

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
}

const good = {
  text: { provider: "ollama", endpoint: "http://127.0.0.1:11434/v1/chat/completions", model: "qwen3:8b", mode: "quality", summaryModel: "" },
  speech: { mode: "localserver", provider: "openai", model: "gpt-transcribe", serverUrl: "http://127.0.0.1:18790/v1/audio/transcriptions", serverModel: "Systran/faster-whisper-small" },
};

test("保存并读回非敏感设置", () => {
  const storage = memoryStorage();
  const saved = S.save(storage, good, 123);
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.dropped, []);
  const loaded = S.load(storage);
  assert.equal(loaded.needsRewrite, false);
  assert.deepEqual(loaded.settings.text, { provider: "ollama", endpoint: good.text.endpoint, model: "qwen3:8b", mode: "quality" });
  assert.equal(loaded.settings.speech.serverUrl, good.speech.serverUrl);
  assert.equal(JSON.parse(storage.getItem(S.STORAGE_KEY)).savedAt, 123);
});

test("API Key / token 字段永不写入，即使调用方误传", () => {
  const storage = memoryStorage();
  const result = S.save(storage, { ...good, apiKey: "sk-abcdefghijklmnopqrstuvwx", text: { ...good.text, key: "sk-abcdefghijklmnopqrstuvwx", token: "t" }, speech: { ...good.speech, key: "gsk_abcdefghijklmnopqrst" } });
  const raw = storage.getItem(S.STORAGE_KEY);
  assert.doesNotMatch(raw, /sk-|gsk_|"key"|"token"|apiKey/);
  assert.deepEqual(result.dropped.map((d) => d.reason).sort(), ["secret-field", "secret-field", "secret-field", "secret-field"]);
});

test("带凭据的 URL 不保存：用户名密码、认证类查询参数、片段、嵌入的密钥", () => {
  const bad = [
    ["https://user:pass@api.example.com/v1/chat/completions", "credentials-in-url"],
    ["https://api.example.com/v1/chat/completions?api_key=abc", "credential-param"],
    ["https://api.example.com/v1/chat/completions?access_token=abc", "credential-param"],
    ["https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc", "credential-param"],
    ["https://api.example.com/v1/chat/completions#token=abc", "credential-fragment"],
    ["https://api.example.com/sk-abcdefghijklmnopqrstuv/chat", "secret-in-url"],
    ["http://api.example.com/v1/chat/completions", "plain-http"],
    ["javascript:alert(1)", "bad-protocol"],
    ["not a url", "invalid-url"],
  ];
  for (const [url, reason] of bad) {
    const { settings, dropped } = S.sanitize({ text: { endpoint: url } });
    assert.equal(settings.text.endpoint, undefined, url);
    assert.deepEqual(dropped, [{ field: "text.endpoint", reason }], url);
  }
  // 普通参数允许（如 Azure 的 api-version）
  assert.equal(S.sanitize({ text: { endpoint: "https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-10-21" } }).settings.text.endpoint !== undefined, true);
});

test("本机服务地址只能指向本机，且不能带凭据", () => {
  assert.equal(S.sanitize({ speech: { serverUrl: "http://localhost:8080/inference" } }).settings.speech.serverUrl, "http://localhost:8080/inference");
  assert.deepEqual(S.sanitize({ speech: { serverUrl: "http://192.168.1.2:8080/inference" } }).dropped, [{ field: "speech.serverUrl", reason: "not-loopback" }]);
  assert.deepEqual(S.sanitize({ speech: { serverUrl: "http://127.0.0.1:18790/v1?token=x" } }).dropped, [{ field: "speech.serverUrl", reason: "credential-param" }]);
});

test("看起来像密钥的模型名、过长或含空白的名字不保存；未知取值丢弃", () => {
  const { settings, dropped } = S.sanitize({ text: { provider: "evil", model: "sk-abcdefghijklmnopqrstuv", mode: "turbo", summaryModel: "a b" }, speech: { mode: "x", model: "m".repeat(300) } });
  assert.deepEqual(settings.text, {});
  assert.deepEqual(settings.speech, {});
  assert.deepEqual(dropped.map((d) => `${d.field}:${d.reason}`).sort(), ["speech.mode:unknown-value", "speech.model:too-long", "text.mode:unknown-value", "text.model:secret-like", "text.provider:unknown-value", "text.summaryModel:bad-characters"]);
});

test("坏配置迁移：损坏 JSON、非对象、旧版本、混入密钥 → 清理并要求写回", () => {
  assert.deepEqual(S.load(memoryStorage({ [S.STORAGE_KEY]: "{oops" })), { settings: null, dropped: [{ field: "*", reason: "corrupt-json" }], needsRewrite: true, error: "" });
  assert.equal(S.load(memoryStorage({ [S.STORAGE_KEY]: "[1,2]" })).needsRewrite, true);
  const legacy = memoryStorage({ [S.STORAGE_KEY]: JSON.stringify({ text: { provider: "deepseek", model: "deepseek-flash", key: "sk-abcdefghijklmnopqrstuvwx" } }) });
  const loaded = S.load(legacy);
  assert.equal(loaded.needsRewrite, true, "没有 version、含 key 字段都要写回");
  assert.deepEqual(loaded.settings.text, { provider: "deepseek", model: "deepseek-flash" });
  S.save(legacy, loaded.settings);
  assert.doesNotMatch(legacy.getItem(S.STORAGE_KEY), /sk-/);
  assert.equal(S.load(legacy).needsRewrite, false);
});

test("存储不可用：读取返回错误而不抛出；保存返回 ok=false", () => {
  const throwing = { getItem() { throw new Error("SecurityError"); }, setItem() { throw new DOMException("full", "QuotaExceededError"); }, removeItem() { throw new Error("x"); } };
  const loaded = S.load(throwing);
  assert.equal(loaded.settings, null);
  assert.match(loaded.error, /storage-unavailable/);
  const saved = S.save(throwing, good);
  assert.equal(saved.ok, false);
  assert.match(saved.error, /full/);
  assert.equal(S.save(null, good).ok, false);
  assert.equal(S.clear(throwing), false);
});

test("浏览器内模型：记住选中的模型与下载源；非法 id、未知下载源（含自建地址）不保存", () => {
  const ok = S.sanitize({ speech: { mode: "local", localModel: "onnx-community/whisper-tiny", localHost: "https://hf-mirror.com/" } });
  assert.deepEqual(ok.settings.speech, { mode: "local", localModel: "onnx-community/whisper-tiny", localHost: "https://hf-mirror.com/" });
  assert.deepEqual(ok.dropped, []);
  const bad = S.sanitize({ speech: { localModel: "../../etc/passwd", localHost: "https://evil.example/?token=abc" } });
  assert.deepEqual(bad.settings.speech, {});
  assert.deepEqual(bad.dropped.map((d) => d.field).sort(), ["speech.localHost", "speech.localModel"]);
  const secret = S.sanitize({ speech: { localModel: "x/sk-abcdefghijklmnopqrstu" } });
  assert.equal(secret.settings.speech.localModel, undefined);
});
