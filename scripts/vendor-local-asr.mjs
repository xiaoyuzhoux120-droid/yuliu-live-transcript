// 把本地语音模型运行时从 node_modules 复制到 public/vendor/transformers/（dev / build 前自动执行）。
// 不把压缩后的第三方文件提交进 git：体积大，而且其中的标识符会被 GitHub 密钥扫描误报。
// 运行时版本由 package.json 锁定的 @huggingface/transformers 及其依赖 onnxruntime-web 决定。
import { copyFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function vendorLocalAsr() {
  const base = join(root, "node_modules", "@huggingface", "transformers");
  // onnxruntime-web 通常被提升到顶层；没有提升时在 transformers 自己的 node_modules 里
  const nested = join(base, "node_modules", "onnxruntime-web");
  const ortDir = existsSync(nested) ? nested : join(root, "node_modules", "onnxruntime-web");
  if (!existsSync(base)) throw new Error("缺少 @huggingface/transformers，请先 npm install");
  const ortVersion = JSON.parse(readFileSync(join(ortDir, "package.json"), "utf8")).version;
  const worker = readFileSync(join(root, "public", "local-asr-worker.js"), "utf8");
  if (!worker.includes(`ORT_VERSION = "${ortVersion}"`)) {
    throw new Error(`public/local-asr-worker.js 的 ORT_VERSION 与已安装的 onnxruntime-web@${ortVersion} 不一致，请同步修改`);
  }
  const out = join(root, "public", "vendor", "transformers");
  mkdirSync(out, { recursive: true });
  copyFileSync(join(base, "dist", "transformers.min.js"), join(out, "transformers.min.js"));
  for (const name of ["ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.mjs"]) {
    copyFileSync(join(ortDir, "dist", name), join(out, name));
  }
  // 繁→简转换表（opencc-js t2cn，约 110 KB）：Whisper 识别中文常输出繁体，前端按需加载后统一成简体
  const openccOut = join(root, "public", "vendor", "opencc");
  mkdirSync(openccOut, { recursive: true });
  copyFileSync(join(root, "node_modules", "opencc-js", "dist", "umd", "t2cn.js"), join(openccOut, "t2cn.js"));
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  console.log(`local ASR runtime → ${vendorLocalAsr()}`);
}
