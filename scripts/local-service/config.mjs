// 语流本机服务（yuliu-local）的配置读取与校验。纯函数，便于单元测试。
//
// 所有配置都来自环境变量 YULIU_*，没有配置文件。任何一项不合法都会给出中文错误和改法，
// 而不是让进程带着错误配置启动、等到页面里才报“连不上”。

export const DEFAULT_PORT = 18790;
export const DEFAULT_ORIGINS = ["https://live-transcript.ccwu.cc"];

// 已知变量。拼错的 YULIU_* 会被提示“你是不是想写 …”
export const KNOWN_VARS = {
  YULIU_PORT: "本机服务端口，默认 18790",
  YULIU_ALLOWED_ORIGINS: "允许调用本机服务的网页来源，逗号分隔；localhost/127.0.0.1 页面总是允许",
  YULIU_ASR_URL: "语音识别上游：whisper.cpp 的 /inference 或任何 OpenAI 兼容 /v1/audio/transcriptions",
  YULIU_OLLAMA_URL: "Ollama 地址，默认 http://127.0.0.1:11434；设为 off 关闭翻译转发",
  YULIU_OLLAMA_MODEL: "翻译/总结用的 Ollama 模型，默认 qwen3:4b",
  YULIU_MAX_UPLOAD_MB: "单段音频上限（MB），默认 25",
  YULIU_UPSTREAM_TIMEOUT_MS: "等待上游返回的最长时间（毫秒），默认 120000",
};

// Ollama 模型名：name 或 namespace/name，可带 :tag。例如 qwen3:4b、library/qwen3:4b、hf.co/org/repo:Q4_K_M
const OLLAMA_MODEL_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,2}(:[a-z0-9][a-z0-9._-]*)?$/i;

function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

/** 去掉首尾空白和一层成对引号（.env 或 launchctl 里常见的 "qwen3:4b" 写法） */
function clean(value) {
  if (value === undefined || value === null) return undefined;
  let text = String(value).trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function parseLoopbackUrl(raw, name, errors, { allowOff = false } = {}) {
  if (allowOff && raw.toLowerCase() === "off") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`${name}="${raw}" 不是有效地址，例如 http://127.0.0.1:8080/inference`);
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    errors.push(`${name} 只支持 http:// 或 https://（现在是 ${url.protocol}）`);
    return undefined;
  }
  if (!isLoopbackHost(url.hostname)) {
    // 本机服务的意义就是“音频不出本机”，不允许把上游指到别的机器
    errors.push(`${name} 必须指向本机（127.0.0.1 或 localhost），现在是 ${url.hostname}`);
    return undefined;
  }
  if (url.username || url.password) {
    errors.push(`${name} 里不能带用户名或密码`);
    return undefined;
  }
  return url;
}

function parsePositiveInt(raw, name, { min, max }, errors) {
  if (!/^\d+$/.test(raw)) {
    errors.push(`${name}="${raw}" 必须是整数`);
    return undefined;
  }
  const value = Number(raw);
  if (value < min || value > max) {
    errors.push(`${name}=${value} 超出范围（${min}–${max}）`);
    return undefined;
  }
  return value;
}

/** 来源只接受 scheme://host[:port]，不接受路径、通配符 */
function parseOrigin(raw, errors) {
  if (raw === "*") {
    errors.push("YULIU_ALLOWED_ORIGINS 不能是 *：那样任何网页都能在你不知情时调用本机模型。请写具体网址，例如 https://live-transcript.ccwu.cc");
    return undefined;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`YULIU_ALLOWED_ORIGINS 里的 "${raw}" 不是有效网址，例如 https://live-transcript.ccwu.cc`);
    return undefined;
  }
  if (url.origin === "null" || (url.protocol !== "https:" && url.protocol !== "http:")) {
    errors.push(`YULIU_ALLOWED_ORIGINS 里的 "${raw}" 必须以 https:// 开头`);
    return undefined;
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    errors.push(`YULIU_ALLOWED_ORIGINS 里的 "${raw}" 是 http:// 网站：只有本机页面可以用 http，线上网站请写 https://`);
    return undefined;
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    errors.push(`YULIU_ALLOWED_ORIGINS 只写网站来源，不要带路径：把 "${raw}" 改成 "${url.origin}"`);
    return undefined;
  }
  return url.origin;
}

/**
 * 读取并校验配置。
 * @returns {{ config: object|null, errors: string[], warnings: string[] }}
 *   有任何 error 时 config 为 null，调用方应打印错误并以非 0 退出。
 */
export function loadConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const get = (name) => clean(env[name]);

  for (const name of Object.keys(env)) {
    if (!name.startsWith("YULIU_") || name in KNOWN_VARS) continue;
    const guess = Object.keys(KNOWN_VARS)
      .map((known) => [known, editDistance(name, known)])
      .sort((a, b) => a[1] - b[1])[0];
    warnings.push(guess && guess[1] <= 3
      ? `未知配置 ${name}，你是不是想写 ${guess[0]}？（${KNOWN_VARS[guess[0]]}）`
      : `未知配置 ${name}，已忽略`);
  }

  const portRaw = get("YULIU_PORT");
  const port = portRaw ? parsePositiveInt(portRaw, "YULIU_PORT", { min: 1024, max: 65535 }, errors) : DEFAULT_PORT;

  const originsRaw = get("YULIU_ALLOWED_ORIGINS");
  let allowedOrigins = DEFAULT_ORIGINS;
  if (originsRaw !== undefined) {
    const list = originsRaw.split(",").map((item) => item.trim()).filter(Boolean);
    if (!list.length) errors.push("YULIU_ALLOWED_ORIGINS 是空的：不设置这个变量就会使用默认的线上地址");
    allowedOrigins = list.map((item) => parseOrigin(item, errors)).filter(Boolean);
  }

  const asrRaw = get("YULIU_ASR_URL") || "http://127.0.0.1:8080/inference";
  const asrUrl = parseLoopbackUrl(asrRaw, "YULIU_ASR_URL", errors);

  const ollamaRaw = get("YULIU_OLLAMA_URL") || "http://127.0.0.1:11434";
  const ollamaUrl = parseLoopbackUrl(ollamaRaw, "YULIU_OLLAMA_URL", errors, { allowOff: true });

  let ollamaModel = "qwen3:4b";
  const modelRaw = env.YULIU_OLLAMA_MODEL;
  if (modelRaw !== undefined) {
    const model = clean(modelRaw);
    if (!model) {
      errors.push("YULIU_OLLAMA_MODEL 设置了但是空的。要么删掉这一行（使用默认 qwen3:4b），要么写成 YULIU_OLLAMA_MODEL=qwen3:4b");
    } else if (/\s/.test(model)) {
      errors.push(`YULIU_OLLAMA_MODEL="${model}" 含有空格。模型名形如 qwen3:4b，可用 \`ollama list\` 查看`);
    } else if (/^YULIU_|=/.test(model)) {
      errors.push(`YULIU_OLLAMA_MODEL="${model}" 看起来把变量名或等号写进了值里，应写成 YULIU_OLLAMA_MODEL=qwen3:4b`);
    } else if (!OLLAMA_MODEL_RE.test(model)) {
      errors.push(`YULIU_OLLAMA_MODEL="${model}" 不是有效的 Ollama 模型名，形如 qwen3:4b，可用 \`ollama list\` 查看`);
    } else {
      ollamaModel = model;
    }
  }

  const uploadRaw = get("YULIU_MAX_UPLOAD_MB");
  const maxUploadMb = uploadRaw ? parsePositiveInt(uploadRaw, "YULIU_MAX_UPLOAD_MB", { min: 1, max: 200 }, errors) : 25;

  const timeoutRaw = get("YULIU_UPSTREAM_TIMEOUT_MS");
  const upstreamTimeoutMs = timeoutRaw ? parsePositiveInt(timeoutRaw, "YULIU_UPSTREAM_TIMEOUT_MS", { min: 1000, max: 600000 }, errors) : 120000;

  if (errors.length) return { config: null, errors, warnings };
  return {
    config: {
      host: "127.0.0.1", // 只监听本机，局域网其他设备访问不到
      port,
      allowedOrigins,
      asrUrl: asrUrl.href,
      ollamaUrl: ollamaUrl ? ollamaUrl.href.replace(/\/$/, "") : null,
      ollamaModel,
      maxUploadBytes: maxUploadMb * 1024 * 1024,
      upstreamTimeoutMs,
    },
    errors,
    warnings,
  };
}

/** 本机页面（开发/自托管）总是允许；其余必须在名单里 */
export function isAllowedOrigin(origin, allowedOrigins) {
  if (!origin) return false;
  if (allowedOrigins.includes(origin)) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

/** 防 DNS 重绑定：Host 头必须是本机名 */
export function isAllowedHostHeader(hostHeader, port) {
  if (!hostHeader) return false;
  const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  return allowed.includes(String(hostHeader).toLowerCase());
}
