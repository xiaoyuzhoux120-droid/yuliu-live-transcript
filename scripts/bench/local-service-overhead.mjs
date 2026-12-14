// 基准：语流本机服务（网关）带来的额外延迟。
//
// 方法：同一段音频、同一个已加载的上游（sherpa-onnx Whisper），
//   - 预热：直连与经网关各 WARMUP 次（丢弃）
//   - 正式：ROUNDS 轮，每轮直连、经网关各 1 次，奇偶轮交换先后顺序（AB / BA），抵消缓存和 CPU 频率漂移
//   - 每次都记录：端到端耗时、上游自报推理耗时 → 非推理部分 = 端到端 − 推理
//   - 比较：两组中位数、波动（IQR、标准差）、逐轮配对差值（网关 − 直连）的中位数和范围
// 原始数据全部写入 --out 文件。
//
// 运行：YULIU_SHERPA_MODEL_DIR=… YULIU_SHERPA_PYTHON=… node scripts/bench/local-service-overhead.mjs [--rounds 20] [--audio 文件] [--out 结果.json]
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus } from "node:os";
import { loadConfig } from "../local-service/config.mjs";
import { createLocalService } from "../local-service/yuliu-local.mjs";
import { stats } from "../eval/asr-metrics.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
};
const ROUNDS = Number(arg("rounds", 20));
const WARMUP = Number(arg("warmup", 3));
const audioPath = arg("audio", join(root, "tests/fixtures/audio/en-jfk.wav"));
const outPath = arg("out", "");
const modelDir = process.env.YULIU_SHERPA_MODEL_DIR;
const python = process.env.YULIU_SHERPA_PYTHON || "python3";
if (!modelDir) {
  console.log("local-service-overhead: SKIPPED（未设置 YULIU_SHERPA_MODEL_DIR）");
  process.exit(0);
}

const freePort = async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

const asrPort = await freePort();
const asr = spawn(python, [join(root, "scripts/local-service/sherpa_asr_server.py"), "--model-dir", modelDir, "--port", String(asrPort)], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve, reject) => {
  asr.stdout.on("data", (chunk) => { if (/识别服务/.test(String(chunk))) resolve(); });
  asr.on("exit", (code) => reject(new Error(`上游退出 ${code}`)));
});
const gatewayPort = await freePort();
const { config } = loadConfig({ YULIU_PORT: String(gatewayPort), YULIU_ASR_URL: `http://127.0.0.1:${asrPort}/inference`, YULIU_OLLAMA_URL: "off" });
const gateway = createLocalService(config);
await new Promise((resolve) => gateway.listen(gatewayPort, "127.0.0.1", resolve));

const audio = await readFile(audioPath);
const targets = {
  direct: `http://127.0.0.1:${asrPort}/inference`,
  gateway: `http://127.0.0.1:${gatewayPort}/v1/audio/transcriptions`,
};

async function once(kind) {
  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/wav" }), "a.wav");
  form.append("language", "auto");
  const started = performance.now();
  const response = await fetch(targets[kind], { method: "POST", body: form });
  const body = await response.json();
  const totalMs = performance.now() - started;
  if (!response.ok) throw new Error(`${kind} ${response.status} ${JSON.stringify(body)}`);
  return { kind, totalMs: Math.round(totalMs * 10) / 10, inferenceMs: body.inference_ms, nonInferenceMs: Math.round((totalMs - body.inference_ms) * 10) / 10, text: body.text };
}

try {
  for (let i = 0; i < WARMUP; i += 1) { await once("direct"); await once("gateway"); }
  const samples = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const order = round % 2 === 0 ? ["direct", "gateway"] : ["gateway", "direct"];
    const pair = {};
    for (const kind of order) pair[kind] = await once(kind);
    samples.push({ round, order: order.join("→"), direct: pair.direct, gateway: pair.gateway, diffTotalMs: Math.round((pair.gateway.totalMs - pair.direct.totalMs) * 10) / 10, diffNonInferenceMs: Math.round((pair.gateway.nonInferenceMs - pair.direct.nonInferenceMs) * 10) / 10 });
  }
  const pick = (kind, key) => samples.map((s) => s[kind][key]);
  const summary = {
    direct: { totalMs: stats(pick("direct", "totalMs")), inferenceMs: stats(pick("direct", "inferenceMs")), nonInferenceMs: stats(pick("direct", "nonInferenceMs")) },
    gateway: { totalMs: stats(pick("gateway", "totalMs")), inferenceMs: stats(pick("gateway", "inferenceMs")), nonInferenceMs: stats(pick("gateway", "nonInferenceMs")) },
    pairedDiff: { totalMs: stats(samples.map((s) => s.diffTotalMs)), nonInferenceMs: stats(samples.map((s) => s.diffNonInferenceMs)) },
  };
  const meta = { date: new Date().toISOString(), cpu: `${cpus()[0]?.model || "?"} × ${cpus().length}`, model: basename(modelDir.replace(/\/+$/, "")), audio: basename(audioPath), audioBytes: audio.length, warmup: WARMUP, rounds: ROUNDS };
  console.log(`模型 ${meta.model}，音频 ${meta.audio}，预热 ${WARMUP} 次/组，正式 ${ROUNDS} 轮（AB/BA 交替），CPU ${meta.cpu}`);
  const row = (name, s) => ({ 项目: name, 样本: s.n, 中位数: s.median, 最小: s.min, 最大: s.max, P10: s.p10, P90: s.p90, IQR: s.iqr, 标准差: s.sd });
  console.table([
    row("直连·端到端", summary.direct.totalMs),
    row("经网关·端到端", summary.gateway.totalMs),
    row("直连·上游推理", summary.direct.inferenceMs),
    row("经网关·上游推理", summary.gateway.inferenceMs),
    row("直连·非推理部分", summary.direct.nonInferenceMs),
    row("经网关·非推理部分", summary.gateway.nonInferenceMs),
    row("配对差·端到端（网关−直连）", summary.pairedDiff.totalMs),
    row("配对差·非推理部分（网关−直连）", summary.pairedDiff.nonInferenceMs),
  ]);
  if (outPath) await writeFile(outPath, JSON.stringify({ meta, summary, samples }, null, 2));
} finally {
  asr.kill();
  gateway.close();
}
