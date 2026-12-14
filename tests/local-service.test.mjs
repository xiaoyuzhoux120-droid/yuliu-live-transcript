// 语流本机服务（scripts/local-service）：配置校验、CORS/Host 安全、请求转发、诊断。
// 上游 whisper.cpp / Ollama 用本进程内的假服务代替，不联网、不调用付费服务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, isAllowedOrigin, isAllowedHostHeader, DEFAULT_PORT } from "../scripts/local-service/config.mjs";
import { createLocalService, probeUpstreams, describeProbe } from "../scripts/local-service/yuliu-local.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(root, "scripts/local-service/yuliu-local.mjs");

/* ------------------------------------------------------------ 配置 -- */

test("默认配置可用：只监听 127.0.0.1，默认允许线上站点", () => {
  const { config, errors, warnings } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, DEFAULT_PORT);
  assert.deepEqual(config.allowedOrigins, ["https://live-transcript.ccwu.cc"]);
  assert.equal(config.ollamaModel, "qwen3:4b");
  assert.equal(config.asrUrl, "http://127.0.0.1:8080/inference");
});

test("YULIU_OLLAMA_MODEL 配置错误：给出能照着改的中文提示，而不是带着错配置启动", () => {
  const cases = [
    [{ YULIU_OLLAMA_MODEL: "" }, /设置了但是空的/],
    [{ YULIU_OLLAMA_MODEL: "   " }, /设置了但是空的/],
    [{ YULIU_OLLAMA_MODEL: "qwen3 4b" }, /含有空格/],
    [{ YULIU_OLLAMA_MODEL: "YULIU_OLLAMA_MODEL=qwen3:4b" }, /变量名或等号/],
    [{ YULIU_OLLAMA_MODEL: "qwen3:" }, /不是有效的 Ollama 模型名/],
    [{ YULIU_OLLAMA_MODEL: "${YULIU_OLLAMA_MODEL}" }, /不是有效的 Ollama 模型名/],
  ];
  for (const [env, pattern] of cases) {
    const { config, errors } = loadConfig(env);
    assert.equal(config, null, JSON.stringify(env));
    assert.match(errors.join("\n"), pattern, JSON.stringify(env));
  }
  // 常见的合法写法，包括 .env 里带引号的
  for (const value of ["qwen3:4b", '"qwen3:4b"', "'llama3.1:8b'", "library/qwen3:4b", "hf.co/org/repo:Q4_K_M", "mistral"]) {
    const { config, errors } = loadConfig({ YULIU_OLLAMA_MODEL: value });
    assert.deepEqual(errors, [], value);
    assert.equal(config.ollamaModel, value.replace(/^['"]|['"]$/g, ""));
  }
});

test("拼错的 YULIU_ 变量会提示正确写法", () => {
  const { warnings, config } = loadConfig({ YULIU_OLAMA_MODEL: "qwen3:4b", YULIU_SOMETHING_ELSE_ENTIRELY: "1" });
  assert.ok(config, "未知变量只警告，不阻止启动");
  assert.match(warnings[0], /YULIU_OLAMA_MODEL.*YULIU_OLLAMA_MODEL/);
  assert.match(warnings[1], /已忽略/);
});

test("来源白名单：拒绝 *、http 外站、带路径的地址", () => {
  assert.match(loadConfig({ YULIU_ALLOWED_ORIGINS: "*" }).errors[0], /不能是 \*/);
  assert.match(loadConfig({ YULIU_ALLOWED_ORIGINS: "http://example.com" }).errors[0], /https/);
  assert.match(loadConfig({ YULIU_ALLOWED_ORIGINS: "https://example.com/app" }).errors[0], /不要带路径.*https:\/\/example\.com/);
  assert.match(loadConfig({ YULIU_ALLOWED_ORIGINS: " , " }).errors[0], /空的/);
  const ok = loadConfig({ YULIU_ALLOWED_ORIGINS: "https://a.example, https://b.example:8443" });
  assert.deepEqual(ok.config.allowedOrigins, ["https://a.example", "https://b.example:8443"]);
});

test("上游必须在本机；端口与数值有范围", () => {
  assert.match(loadConfig({ YULIU_ASR_URL: "http://192.168.1.5:8080/inference" }).errors[0], /必须指向本机/);
  assert.match(loadConfig({ YULIU_OLLAMA_URL: "https://api.example.com" }).errors[0], /必须指向本机/);
  assert.equal(loadConfig({ YULIU_OLLAMA_URL: "off" }).config.ollamaUrl, null);
  assert.match(loadConfig({ YULIU_PORT: "80" }).errors[0], /超出范围/);
  assert.match(loadConfig({ YULIU_PORT: "abc" }).errors[0], /整数/);
  assert.match(loadConfig({ YULIU_MAX_UPLOAD_MB: "0" }).errors[0], /超出范围/);
});

test("来源与 Host 校验", () => {
  const list = ["https://live-transcript.ccwu.cc"];
  assert.equal(isAllowedOrigin("https://live-transcript.ccwu.cc", list), true);
  assert.equal(isAllowedOrigin("http://127.0.0.1:5173", list), true, "本机页面总是允许");
  assert.equal(isAllowedOrigin("http://localhost:3000", list), true);
  assert.equal(isAllowedOrigin("https://evil.example", list), false);
  assert.equal(isAllowedOrigin("null", list), false);
  assert.equal(isAllowedOrigin(undefined, list), false);
  assert.equal(isAllowedHostHeader("127.0.0.1:18790", 18790), true);
  assert.equal(isAllowedHostHeader("localhost:18790", 18790), true);
  assert.equal(isAllowedHostHeader("evil.example:18790", 18790), false, "DNS 重绑定");
  assert.equal(isAllowedHostHeader("127.0.0.1:1", 18790), false);
});

test("命令行：配置错误时不启动，退出码 2，错误写到 stderr", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--check"], { env: { ...process.env, YULIU_OLLAMA_MODEL: "" }, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /YULIU_OLLAMA_MODEL 设置了但是空的/);
  assert.match(run.stderr, /本机服务没有启动/);
});

test("命令行 --check：上游都没启动时给出启动命令，退出码 1", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--check"], {
    env: { ...process.env, YULIU_ASR_URL: "http://127.0.0.1:9/inference", YULIU_OLLAMA_URL: "http://127.0.0.1:9" },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /连不上语音识别上游.*whisper-server/);
  assert.match(run.stdout, /连不上 Ollama/);
});

test("仓库里的 shell 脚本不在 $变量 后直接接中文/全角字符（macOS 自带 bash 3.2 会把它当成变量名的一部分）", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (["node_modules", ".git", "dist", "vendor"].includes(name)) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(sh|command|bash)$/.test(name)) {
        readFileSync(path, "utf8").split("\n").forEach((line, index) => {
          if (/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line)) offenders.push(`${path.slice(root.length + 1)}:${index + 1}: ${line.trim()}`);
        });
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], "请写成 ${VAR}，不要写 $VAR 紧跟中文");
});

/* ------------------------------------------------- 服务：假上游 + 网关 -- */

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function withService(overrides, fn) {
  const seen = { asr: [], chat: [] };
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (request.url === "/inference" && request.method === "POST") {
      const form = await new Response(body, { headers: { "content-type": request.headers["content-type"] } }).formData();
      seen.asr.push(Object.fromEntries([...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : `file:${v.size}`])));
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ text: " 你好 world \n" }));
    }
    if (request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ models: [{ name: "qwen3:4b" }] }));
    }
    if (request.url === "/v1/chat/completions") {
      const payload = JSON.parse(body.toString());
      seen.chat.push(payload);
      if (payload.model !== "qwen3:4b") {
        response.writeHead(404, { "content-type": "application/json" });
        return response.end(JSON.stringify({ error: { message: `model "${payload.model}" not found, try pulling it first` } }));
      }
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ choices: [{ message: { content: "Hello" } }] }));
    }
    response.writeHead(200).end("ok");
  });
  const upstreamPort = await listen(upstream);
  // 先占一个端口拿到号，再用这个号创建网关（Host 校验需要知道端口）
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const { config, errors } = loadConfig({
    YULIU_PORT: String(port),
    YULIU_ASR_URL: `http://127.0.0.1:${upstreamPort}/inference`,
    YULIU_OLLAMA_URL: `http://127.0.0.1:${upstreamPort}`,
    YULIU_MAX_UPLOAD_MB: "1",
    ...overrides,
  });
  assert.deepEqual(errors, []);
  const service = createLocalService(config);
  await new Promise((resolve) => service.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ base, seen, config });
  } finally {
    await new Promise((resolve) => service.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
}

function audioForm(fields = {}, bytes = 3200) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: "audio/wav" }), "segment.wav");
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

const SITE = "https://live-transcript.ccwu.cc";

test("CORS：允许的来源拿到 ACAO 头；其他网站 403；预检返回 204", async () => {
  await withService({}, async ({ base }) => {
    const ok = await fetch(`${base}/health`, { headers: { origin: SITE } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), SITE);
    assert.equal(ok.headers.get("vary"), "Origin");

    const evil = await fetch(`${base}/health`, { headers: { origin: "https://evil.example" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    assert.match((await evil.json()).error.message, /YULIU_ALLOWED_ORIGINS/);

    const preflight = await fetch(`${base}/v1/audio/transcriptions`, {
      method: "OPTIONS",
      headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-private-network": "true" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
    assert.match(preflight.headers.get("access-control-allow-methods"), /POST/);
  });
});

test("Host 头不是本机时拒绝（防 DNS 重绑定）", async () => {
  await withService({}, async ({ base }) => {
    const { request } = await import("node:http");
    const url = new URL(`${base}/health`);
    const status = await new Promise((resolve, reject) => {
      const req = request({ host: url.hostname, port: url.port, path: "/health", headers: { host: `attacker.example:${url.port}` } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  });
});

test("识别转发：自动识别时给 whisper.cpp 显式传 language=auto（它默认按英文），返回去掉空白的文字", async () => {
  await withService({}, async ({ base, seen }) => {
    const auto = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", headers: { origin: SITE }, body: audioForm({ prompt: "Kubernetes" }) });
    assert.equal(auto.status, 200);
    const data = await auto.json();
    assert.equal(data.text, "你好 world");
    assert.equal(seen.asr[0].language, "auto");
    assert.equal(seen.asr[0].prompt, "Kubernetes");
    assert.equal(seen.asr[0].response_format, "json");
    assert.equal(seen.asr[0].file, "file:3200");

    await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", headers: { origin: SITE }, body: audioForm({ language: "zh" }) });
    assert.equal(seen.asr[1].language, "zh", "手动选择的语言原样传递");
  });
});

test("识别转发：超过上传上限返回 413；缺少文件 400；上游没启动 502 并说明", async () => {
  await withService({}, async ({ base }) => {
    const big = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: audioForm({}, 2 * 1024 * 1024) });
    assert.equal(big.status, 413);
    const form = new FormData();
    form.append("language", "zh");
    const missing = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: form });
    assert.equal(missing.status, 400);
  });
  await withService({ YULIU_ASR_URL: "http://127.0.0.1:9/inference" }, async ({ base }) => {
    const down = await fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: audioForm() });
    assert.equal(down.status, 502);
    const body = await down.json();
    assert.equal(body.error.code, "upstream_unreachable");
    assert.match(body.error.message, /whisper\.cpp/);
  });
});

test("翻译转发：补上默认模型并关闭思考；缺模型时提示 ollama pull", async () => {
  await withService({}, async ({ base, seen }) => {
    const ok = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { origin: SITE, "content-type": "application/json" },
      body: JSON.stringify({ model: "default", messages: [{ role: "user", content: "你好" }] }),
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, "Hello");
    assert.equal(seen.chat[0].model, "qwen3:4b");
    assert.equal(seen.chat[0].reasoning_effort, "none");
    assert.equal(seen.chat[0].stream, false);

    const missing = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "llama3.1:8b", reasoning_effort: "medium", messages: [] }),
    });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error.message, /ollama pull llama3\.1:8b/);
    assert.equal(seen.chat[1].reasoning_effort, "medium", "调用方显式指定时不覆盖");
  });
});

test("/health 报告上游状态与 Ollama 模型是否已安装", async () => {
  await withService({}, async ({ base }) => {
    const data = await (await fetch(`${base}/health`)).json();
    assert.equal(data.service, "yuliu-local");
    assert.equal(data.ok, true);
    assert.equal(data.asr.kind, "whispercpp");
    assert.equal(data.ollama.installed, true);
  });
  await withService({ YULIU_OLLAMA_MODEL: "qwen3:8b" }, async ({ base }) => {
    const data = await (await fetch(`${base}/health`)).json();
    assert.equal(data.ollama.installed, false);
    assert.match(data.hints.join("\n"), /ollama pull qwen3:8b.*已安装：qwen3:4b/);
  });
});

test("describeProbe：上游都不可达时给出启动命令", async () => {
  const { config } = loadConfig({ YULIU_ASR_URL: "http://127.0.0.1:9/inference", YULIU_OLLAMA_URL: "http://127.0.0.1:9" });
  const probe = await probeUpstreams(config);
  assert.equal(probe.asr.reachable, false);
  const lines = describeProbe(probe, config).join("\n");
  assert.match(lines, /whisper-server/);
  assert.match(lines, /ollama serve/);
});

/* ------------------------------ 上游超时覆盖完整响应体；断开时释放连接 -- */

// 模拟“回了响应头，但响应体迟迟不结束”的上游（例如推理卡死、Ollama 生成不停）
async function withHangingUpstream(env, fn) {
  const state = { open: 0, connections: 0 };
  const upstream = createServer((request, response) => {
    request.resume();
    state.open += 1;
    state.connections += 1;
    response.on("close", () => { state.open -= 1; });
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"text":"'); // 永不 end
  });
  const upstreamPort = await listen(upstream);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const { config } = loadConfig({ YULIU_PORT: String(port), YULIU_ASR_URL: `http://127.0.0.1:${upstreamPort}/inference`, YULIU_OLLAMA_URL: `http://127.0.0.1:${upstreamPort}`, ...env });
  const service = createLocalService(config);
  await new Promise((resolve) => service.listen(port, "127.0.0.1", resolve));
  try {
    await fn({ base: `http://127.0.0.1:${port}`, state });
  } finally {
    upstream.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
}

const waitFor = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return check();
};

test("回归：上游只回响应头不结束响应体时，识别与翻译都在超时后返回 502，并断开上游连接", async () => {
  await withHangingUpstream({ YULIU_UPSTREAM_TIMEOUT_MS: "1000" }, async ({ base, state }) => {
    for (const [path, init] of [
      ["/v1/audio/transcriptions", { method: "POST", body: audioForm() }],
      ["/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "qwen3:4b", messages: [] }) }],
    ]) {
      const started = Date.now();
      const response = await fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(8000) });
      const elapsed = Date.now() - started;
      assert.equal(response.status, 502, path);
      assert.equal((await response.json()).error.code, "upstream_timeout", path);
      assert.ok(elapsed >= 900 && elapsed < 3000, `${path} 应在约 1 秒超时，实际 ${elapsed} ms`);
      assert.ok(await waitFor(() => state.open === 0), `${path} 超时后上游连接应被关闭，仍有 ${state.open} 个`);
    }
  });
});

test("回归：浏览器中途断开时立即取消上游请求，不等到超时", async () => {
  await withHangingUpstream({ YULIU_UPSTREAM_TIMEOUT_MS: "60000" }, async ({ base, state }) => {
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/audio/transcriptions`, { method: "POST", body: audioForm(), signal: controller.signal });
    assert.ok(await waitFor(() => state.connections === 1), "请求已到达上游");
    const cancelledAt = Date.now();
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(await waitFor(() => state.open === 0, 2000), "上游连接应随浏览器断开而关闭");
    assert.ok(Date.now() - cancelledAt < 2000);
  });
});

test("fetchUpstream：响应体分批慢慢到达但在超时内完成时，返回完整内容", async () => {
  const { fetchUpstream } = await import("../scripts/local-service/yuliu-local.mjs");
  const slow = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"text":"慢');
    setTimeout(() => response.end('一点"}'), 300);
  });
  const port = await listen(slow);
  try {
    const result = await fetchUpstream(`http://127.0.0.1:${port}/`, { method: "GET" }, { timeoutMs: 2000 });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.text).text, "慢一点");
    await assert.rejects(fetchUpstream(`http://127.0.0.1:${port}/`, { method: "GET" }, { timeoutMs: 100 }), (error) => error.name === "AbortError" && error.reason === "timeout");
  } finally {
    slow.closeAllConnections();
    await new Promise((resolve) => slow.close(resolve));
  }
});
