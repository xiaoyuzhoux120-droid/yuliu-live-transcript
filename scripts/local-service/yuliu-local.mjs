#!/usr/bin/env node
// 语流本机服务（yuliu-local）：线上页面 ↔ 本机模型 之间的一道小网关。零依赖，Node 22+。
//
// 为什么需要它：
//   - 线上 https 页面直接请求 whisper.cpp / Ollama，会碰到 CORS（Ollama 默认拒绝外站来源）、
//     whisper.cpp 默认按英文识别、Ollama 思考型模型输出空译文等问题，用户很难自己排查。
//   - 这里统一做：来源白名单 + CORS 预检、Host 校验（防 DNS 重绑定）、上传大小限制、
//     /health 诊断（上游是否在跑、Ollama 有没有这个模型），以及把错误翻译成能照着改的中文。
//   - 只监听 127.0.0.1；不记录、不保存任何音频或文字。
//
// 用法：
//   node scripts/local-service/yuliu-local.mjs           启动
//   node scripts/local-service/yuliu-local.mjs --check   只检查配置和上游，不启动（退出码 0=正常）
// 配置：见 config.mjs 的 KNOWN_VARS，或 docs/本机服务与排错.md
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { loadConfig, isAllowedOrigin, isAllowedHostHeader } from "./config.mjs";

export const VERSION = "1.0.0";
const MAX_JSON_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function asrKind(asrUrl) {
  return new URL(asrUrl).pathname.replace(/\/+$/, "").endsWith("/inference") ? "whispercpp" : "openai";
}

async function readBody(request, limit) {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, `音频太大（${(declared / 1048576).toFixed(1)} MB），上限 ${(limit / 1048576).toFixed(0)} MB`, "too_large");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `音频太大，上限 ${(limit / 1048576).toFixed(0)} MB`, "too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 请求上游并读完整个响应体。超时覆盖“连接 + 响应头 + 响应体”全过程：
 * 上游先回响应头、再迟迟不结束响应体时也会在 timeoutMs 后中止，并断开到上游的连接。
 * signal：调用方（浏览器）断开时传入，立即中止上游请求、释放连接。
 * 返回 { status, ok, contentType, text }；失败时抛出 name 为 AbortError（超时/取消）或网络错误。
 */
export async function fetchUpstream(url, init, { timeoutMs, fetchImpl = globalThis.fetch, signal } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onCancel = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", onCancel, { once: true });
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { status: response.status, ok: response.ok, contentType: response.headers.get("content-type") || "", text };
  } catch (error) {
    if (controller.signal.aborted) {
      const aborted = new Error(timedOut ? "timeout" : "cancelled");
      aborted.name = "AbortError";
      aborted.reason = timedOut ? "timeout" : "cancelled";
      throw aborted;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCancel);
  }
}

function upstreamDown(name, url, error, hint) {
  if (error?.reason === "cancelled") return new HttpError(499, "调用方已断开，已取消上游请求", "client_closed");
  const timeout = error?.name === "AbortError";
  return new HttpError(502, timeout ? `${name}（${url}）响应超时` : `连不上${name}（${url}）。${hint}`, timeout ? "upstream_timeout" : "upstream_unreachable");
}

/** 探测上游。只看能不能连上，不发送任何音频或文字。 */
export async function probeUpstreams(config, fetchImpl = globalThis.fetch) {
  const result = {
    asr: { url: config.asrUrl, kind: asrKind(config.asrUrl), reachable: false },
    ollama: config.ollamaUrl ? { url: config.ollamaUrl, model: config.ollamaModel, reachable: false, installed: false, models: [] } : null,
  };
  try {
    // whisper.cpp 和 speaches 都会对根路径返回 HTTP 响应；任何状态码都说明进程在跑
    await fetchUpstream(new URL("/", config.asrUrl).href, { method: "GET" }, { timeoutMs: 2500, fetchImpl });
    result.asr.reachable = true;
  } catch (error) {
    result.asr.error = error?.name === "AbortError" ? "timeout" : "unreachable";
  }
  if (result.ollama) {
    try {
      const response = await fetchUpstream(`${config.ollamaUrl}/api/tags`, { method: "GET" }, { timeoutMs: 2500, fetchImpl });
      result.ollama.reachable = true;
      let data = {};
      try { data = JSON.parse(response.text); } catch { /* 非 JSON */ }
      const names = Array.isArray(data.models) ? data.models.map((m) => String(m.name || m.model || "")) : [];
      result.ollama.models = names;
      const want = config.ollamaModel.includes(":") ? config.ollamaModel : `${config.ollamaModel}:latest`;
      result.ollama.installed = names.includes(config.ollamaModel) || names.includes(want);
    } catch (error) {
      result.ollama.error = error?.name === "AbortError" ? "timeout" : "unreachable";
    }
  }
  return result;
}

/** 把探测结果变成给人看的中文建议 */
export function describeProbe(probe, config) {
  const lines = [];
  if (probe.asr.reachable) lines.push(`✓ 语音识别上游在运行：${probe.asr.url}（${probe.asr.kind === "whispercpp" ? "whisper.cpp" : "OpenAI 兼容"}）`);
  else lines.push(`✗ 连不上语音识别上游 ${probe.asr.url}。请先启动 whisper.cpp：whisper-server -m <模型.bin> --host 127.0.0.1 --port 8080，或修改 YULIU_ASR_URL`);
  if (!probe.ollama) lines.push("· 翻译转发已关闭（YULIU_OLLAMA_URL=off）");
  else if (!probe.ollama.reachable) lines.push(`✗ 连不上 Ollama ${probe.ollama.url}（只影响翻译/总结，不影响识别）。启动 Ollama App，或运行 ollama serve`);
  else if (!probe.ollama.installed) lines.push(`✗ Ollama 在运行，但没有模型 ${config.ollamaModel}。运行：ollama pull ${config.ollamaModel}${probe.ollama.models.length ? `（已安装：${probe.ollama.models.join("、")}，也可把 YULIU_OLLAMA_MODEL 改成其中一个）` : ""}`);
  else lines.push(`✓ Ollama 可用，翻译模型 ${config.ollamaModel}`);
  return lines;
}

async function handleTranscription(request, response, config, fetchImpl, signal) {
  const type = String(request.headers["content-type"] || "");
  if (!type.startsWith("multipart/form-data")) throw new HttpError(400, "请用 multipart/form-data 上传音频（字段名 file）", "bad_request");
  const body = await readBody(request, config.maxUploadBytes);
  let form;
  try {
    form = await new Response(body, { headers: { "content-type": type } }).formData();
  } catch {
    throw new HttpError(400, "无法解析上传的表单", "bad_request");
  }
  const file = form.get("file");
  if (!file || typeof file === "string") throw new HttpError(400, "缺少音频文件字段 file", "bad_request");

  const out = new FormData();
  out.append("file", file, file.name || "segment.wav");
  const kind = asrKind(config.asrUrl);
  const language = String(form.get("language") || "").trim();
  // whisper.cpp 服务端默认语言是 en：不传 language 时中文会被当英文“翻译”。自动识别必须显式传 auto。
  if (kind === "whispercpp") out.append("language", language && language !== "auto" ? language : "auto");
  else if (language && language !== "auto") out.append("language", language);
  for (const key of ["prompt", "temperature", "model"]) {
    const value = form.get(key);
    if (typeof value === "string" && value) out.append(key, value);
  }
  out.append("response_format", "json");

  let upstream;
  const started = Date.now();
  try {
    upstream = await fetchUpstream(config.asrUrl, { method: "POST", body: out }, { timeoutMs: config.upstreamTimeoutMs, fetchImpl, signal });
  } catch (error) {
    throw upstreamDown("语音识别服务", config.asrUrl, error, "请确认 whisper.cpp 等识别服务已启动");
  }
  const raw = upstream.text;
  let data = {};
  try { data = JSON.parse(raw); } catch { data = { text: raw }; }
  if (!upstream.ok || data.error) {
    const message = typeof data.error === "string" ? data.error : data.error?.message || `识别服务返回 ${upstream.status}`;
    throw new HttpError(upstream.status >= 400 && upstream.status < 500 ? 400 : 502, `识别服务报错：${message}`, "upstream_error");
  }
  const text = typeof data.text === "string" ? data.text : Array.isArray(data.segments) ? data.segments.map((s) => s.text).join("") : "";
  // duration_ms：本机服务等待上游的总时间；inference_ms：上游自己报告的推理时间（sherpa 参考上游会给，whisper.cpp 不给）
  const result = { text: text.trim(), duration_ms: Date.now() - started };
  if (Number.isFinite(data.inference_ms)) result.inference_ms = data.inference_ms;
  sendJson(response, 200, result);
}

async function handleChat(request, response, config, fetchImpl, signal) {
  if (!config.ollamaUrl) throw new HttpError(503, "本机服务未开启翻译转发（YULIU_OLLAMA_URL=off）", "disabled");
  const body = await readBody(request, MAX_JSON_BYTES);
  let payload;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "请求不是有效的 JSON", "bad_request");
  }
  if (!payload || !Array.isArray(payload.messages)) throw new HttpError(400, "缺少 messages", "bad_request");
  if (!payload.model || payload.model === "default") payload.model = config.ollamaModel;
  // qwen3 等思考型模型默认先“想”，max_tokens 不够时 content 为空。翻译不需要思考，未指定时关掉。
  if (payload.reasoning_effort === undefined && payload.reasoning === undefined) payload.reasoning_effort = "none";
  payload.stream = false;
  let upstream;
  try {
    upstream = await fetchUpstream(`${config.ollamaUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }, { timeoutMs: config.upstreamTimeoutMs, fetchImpl, signal });
  } catch (error) {
    throw upstreamDown("Ollama", config.ollamaUrl, error, "请启动 Ollama App，或在终端运行 ollama serve");
  }
  const raw = upstream.text;
  if (upstream.status === 404 && /not found/i.test(raw)) {
    throw new HttpError(400, `Ollama 里没有模型 ${payload.model}。在终端运行：ollama pull ${payload.model}`, "model_missing");
  }
  response.writeHead(upstream.status, { "content-type": upstream.contentType || "application/json" });
  response.end(raw);
}

function sendJson(response, status, data) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function applyCors(request, response, config) {
  const origin = request.headers.origin;
  response.setHeader("Vary", "Origin");
  if (!origin) return true; // curl / 本机脚本：没有来源，不涉及跨域
  if (!isAllowedOrigin(origin, config.allowedOrigins)) return false;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "content-type");
  response.setHeader("Access-Control-Max-Age", "600");
  // 旧版 Chrome 的 Private Network Access 预检；新版改为“本地网络访问”权限弹窗，多发这个头无害
  if (request.headers["access-control-request-private-network"] === "true") response.setHeader("Access-Control-Allow-Private-Network", "true");
  return true;
}

export function createLocalService(config, { fetchImpl = globalThis.fetch } = {}) {
  return createServer(async (request, response) => {
    // 浏览器中途断开（用户停止录音、关页面）时中止上游请求，不让它继续占着连接和算力
    const clientGone = new AbortController();
    response.on("close", () => { if (!response.writableFinished) clientGone.abort(); });
    try {
      if (!isAllowedHostHeader(request.headers.host, config.port)) {
        throw new HttpError(403, "Host 不是本机地址，已拒绝（防 DNS 重绑定）", "bad_host");
      }
      if (!applyCors(request, response, config)) {
        throw new HttpError(403, `来源 ${request.headers.origin} 不在允许名单里。把它加到 YULIU_ALLOWED_ORIGINS 后重启本机服务`, "origin_not_allowed");
      }
      const path = new URL(request.url, "http://127.0.0.1").pathname;
      if (request.method === "OPTIONS") {
        response.writeHead(204);
        return response.end();
      }
      if (request.method === "GET" && (path === "/health" || path === "/")) {
        const probe = await probeUpstreams(config, fetchImpl);
        return sendJson(response, 200, {
          ok: probe.asr.reachable,
          service: "yuliu-local",
          version: VERSION,
          asr: probe.asr,
          ollama: probe.ollama,
          hints: describeProbe(probe, config),
        });
      }
      if (request.method === "POST" && path === "/v1/audio/transcriptions") return await handleTranscription(request, response, config, fetchImpl, clientGone.signal);
      if (request.method === "POST" && path === "/v1/chat/completions") return await handleChat(request, response, config, fetchImpl, clientGone.signal);
      throw new HttpError(404, `没有这个接口：${request.method} ${path}`, "not_found");
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) console.error("[yuliu-local] 内部错误：", error?.message || error);
      if (!response.headersSent) sendJson(response, status, { error: { message: error.message, code: error.code || "internal" } });
      else response.end();
    }
  });
}

function printConfigProblems({ errors, warnings }) {
  for (const warning of warnings) console.warn(`⚠ ${warning}`);
  for (const error of errors) console.error(`✗ ${error}`);
}

async function main(argv) {
  const loaded = loadConfig(process.env);
  printConfigProblems(loaded);
  if (!loaded.config) {
    console.error("\n配置有误，本机服务没有启动。改好上面的环境变量后重试；不确定时先全部删掉，用默认值启动。");
    return 2;
  }
  const config = loaded.config;
  console.log(`语流本机服务 v${VERSION}`);
  console.log(`  允许的网页：${config.allowedOrigins.join("、")}（以及本机页面）`);
  const probe = await probeUpstreams(config);
  for (const line of describeProbe(probe, config)) console.log(`  ${line}`);
  if (argv.includes("--check")) return probe.asr.reachable ? 0 : 1;

  const server = createLocalService(config);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  }).catch((error) => {
    if (error.code === "EADDRINUSE") console.error(`✗ 端口 ${config.port} 已被占用：可能本机服务已经在运行。换端口：YULIU_PORT=18791`);
    else console.error(`✗ 启动失败：${error.message}`);
    process.exit(1);
  });
  console.log(`\n已启动：http://127.0.0.1:${config.port}`);
  console.log(`  在语流“模型设置 → 本机语音服务”里填：http://127.0.0.1:${config.port}/v1/audio/transcriptions`);
  console.log("  按 Ctrl+C 停止。音频和文字只在本机处理，不会保存。");
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return null;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main(process.argv.slice(2)).then((code) => { if (code !== null) process.exit(code); });
}
