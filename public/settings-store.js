/*
 * 语流 · 设置持久化（纯函数，无 DOM 依赖）
 *
 * 浏览器中挂载到 window.YuliuSettings；Node 中可直接 import 测试。
 *
 * 安全边界（沿用线程 E 的结论：密钥只在页面内存，不写 localStorage / Cookie / 服务器）：
 *   - 只保存“非敏感”设置：文本模型的 provider / 接口地址 / 模型名 / 运行模式 / 总结模型，
 *     语音识别方式 / 云端服务 / 语音模型名，以及只指向本机的本机服务地址与模型名。
 *   - 永不保存：任何 API Key / token；带用户名密码、带认证类查询参数或片段、看起来嵌着密钥的 URL；
 *     看起来像密钥的“模型名”。这些字段在保存和读取两端都会被过滤，读取到旧的坏数据会被丢弃并重写。
 *   - 白名单：只认识下面列出的字段，其它字段（包括将来误加的 key 字段）一律丢弃。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.YuliuSettings = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const STORAGE_KEY = "yuliu:settings:v1";
  const VERSION = 1;

  const TEXT_PROVIDERS = ["deepseek", "siliconflow", "openrouter", "groq", "ollama", "custom"];
  const TEXT_MODES = ["economy", "quality"];
  const SPEECH_MODES = ["auto", "browser", "cloud", "local", "localserver"];
  const SPEECH_PROVIDERS = ["openai", "groq"];
  const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
  // 浏览器内模型的下载源只能是这两个（与 local-asr.js 的 MODEL_HOSTS 一致）；模型 id 形如 onnx-community/whisper-base
  const MODEL_HOSTS = ["https://huggingface.co/", "https://hf-mirror.com/"];
  const MODEL_ID = /^[A-Za-z0-9_.-]{1,80}\/[A-Za-z0-9_.-]{1,80}$/;

  // 查询参数名 / 片段里出现这些词就视为带认证信息（api_key、access_token、X-Amz-Signature、sig、auth…）
  const CREDENTIAL_PARAM = /(key|token|secret|auth|sig|signature|passw|pwd|session|credential|bearer|cookie|jwt|apikey)/i;
  // 常见密钥前缀：OpenAI/DeepSeek sk-、Groq gsk_、xAI xai-、HF hf_、GitHub ghp_、Google AIza、Slack xox?-、JWT eyJ…
  const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9]{12,}|xai-[A-Za-z0-9]{12,}|hf_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/;

  /** 返回不能保存的原因；空字符串表示可以保存 */
  function urlProblem(value, { loopbackOnly = false } = {}) {
    let url;
    try {
      url = new URL(String(value || ""));
    } catch {
      return "invalid-url";
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return "bad-protocol";
    const loopback = LOOPBACK_HOSTS.includes(url.hostname);
    if (loopbackOnly && !loopback) return "not-loopback";
    if (url.protocol === "http:" && !loopback) return "plain-http";
    if (url.username || url.password) return "credentials-in-url";
    for (const name of url.searchParams.keys()) if (CREDENTIAL_PARAM.test(name)) return "credential-param";
    if (url.hash && CREDENTIAL_PARAM.test(url.hash)) return "credential-fragment";
    if (SECRET_LIKE.test(decodeURIComponentSafe(url.href))) return "secret-in-url";
    return "";
  }

  function decodeURIComponentSafe(value) {
    try { return decodeURIComponent(value); } catch { return value; }
  }

  function cleanName(value, { max = 200 } = {}) {
    const text = String(value ?? "").trim();
    if (!text) return { value: "", problem: "" };
    if (text.length > max) return { value: "", problem: "too-long" };
    if (/[\s\u0000-\u001f]/.test(text)) return { value: "", problem: "bad-characters" };
    if (SECRET_LIKE.test(text)) return { value: "", problem: "secret-like" };
    return { value: text, problem: "" };
  }

  /**
   * 把任意输入（界面上的值，或从 localStorage 读出的旧数据）整理成可保存的设置。
   * @returns {{ settings: object, dropped: Array<{ field: string, reason: string }> }}
   */
  function sanitize(input) {
    const dropped = [];
    const source = input && typeof input === "object" ? input : {};
    const text = source.text && typeof source.text === "object" ? source.text : {};
    const speech = source.speech && typeof source.speech === "object" ? source.speech : {};
    const out = { version: VERSION, text: {}, speech: {} };

    const pick = (group, field, value, allowed) => {
      if (value === undefined || value === null || value === "") return;
      if (allowed.includes(value)) out[group][field] = value;
      else dropped.push({ field: `${group}.${field}`, reason: "unknown-value" });
    };
    const name = (group, field, value) => {
      const result = cleanName(value);
      if (result.problem) dropped.push({ field: `${group}.${field}`, reason: result.problem });
      else if (result.value) out[group][field] = result.value;
    };
    const url = (group, field, value, options) => {
      if (value === undefined || value === null || value === "") return;
      const problem = urlProblem(value, options);
      if (problem) dropped.push({ field: `${group}.${field}`, reason: problem });
      else out[group][field] = String(value).trim();
    };

    pick("text", "provider", text.provider, TEXT_PROVIDERS);
    url("text", "endpoint", text.endpoint);
    name("text", "model", text.model);
    pick("text", "mode", text.mode, TEXT_MODES);
    name("text", "summaryModel", text.summaryModel);

    pick("speech", "mode", speech.mode, SPEECH_MODES);
    pick("speech", "provider", speech.provider, SPEECH_PROVIDERS);
    name("speech", "model", speech.model);
    url("speech", "serverUrl", speech.serverUrl, { loopbackOnly: true });
    name("speech", "serverModel", speech.serverModel);
    if (speech.localModel !== undefined && speech.localModel !== null && speech.localModel !== "") {
      if (MODEL_ID.test(String(speech.localModel)) && !SECRET_LIKE.test(String(speech.localModel))) out.speech.localModel = String(speech.localModel);
      else dropped.push({ field: "speech.localModel", reason: "bad-model-id" });
    }
    pick("speech", "localHost", speech.localHost, MODEL_HOSTS);

    // 白名单之外的字段（尤其是 key / apiKey / token）只记录“已丢弃”，不保留值
    const known = { text: ["provider", "endpoint", "model", "mode", "summaryModel"], speech: ["mode", "provider", "model", "serverUrl", "serverModel", "localModel", "localHost"] };
    for (const [group, values] of [["text", text], ["speech", speech]]) {
      for (const field of Object.keys(values)) if (!known[group].includes(field)) dropped.push({ field: `${group}.${field}`, reason: /key|token|secret|auth|pass/i.test(field) ? "secret-field" : "unknown-field" });
    }
    for (const field of Object.keys(source)) if (!["version", "text", "speech", "savedAt"].includes(field)) dropped.push({ field, reason: /key|token|secret|auth|pass/i.test(field) ? "secret-field" : "unknown-field" });
    return { settings: out, dropped };
  }

  /**
   * 读取已保存设置。坏 JSON、旧版本、含敏感字段的数据都会被清理；needsRewrite 为 true 时调用方应写回清理结果。
   * @returns {{ settings: object|null, dropped: Array, needsRewrite: boolean, error: string }}
   */
  function load(storage) {
    let raw;
    try {
      raw = storage?.getItem(STORAGE_KEY);
    } catch (error) {
      return { settings: null, dropped: [], needsRewrite: false, error: `storage-unavailable: ${error?.message || error}` };
    }
    if (!raw) return { settings: null, dropped: [], needsRewrite: false, error: "" };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { settings: null, dropped: [{ field: "*", reason: "corrupt-json" }], needsRewrite: true, error: "" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { settings: null, dropped: [{ field: "*", reason: "not-an-object" }], needsRewrite: true, error: "" };
    const { settings, dropped } = sanitize(parsed);
    const versionMismatch = parsed.version !== VERSION;
    return { settings, dropped, needsRewrite: dropped.length > 0 || versionMismatch, error: "" };
  }

  /** 保存：先过滤再写。返回 { ok, dropped, error }；ok=false 表示浏览器存储不可用或已满 */
  function save(storage, input, now = Date.now()) {
    const { settings, dropped } = sanitize(input);
    try {
      if (!storage) throw new Error("no localStorage");
      storage.setItem(STORAGE_KEY, JSON.stringify({ ...settings, savedAt: now }));
      return { ok: true, settings, dropped, error: "" };
    } catch (error) {
      return { ok: false, settings, dropped, error: error?.message || String(error) };
    }
  }

  function clear(storage) {
    try { storage?.removeItem(STORAGE_KEY); return true; } catch { return false; }
  }

  return { STORAGE_KEY, VERSION, urlProblem, sanitize, load, save, clear, SECRET_LIKE };
});
