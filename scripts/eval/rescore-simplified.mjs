// 用已记录的真实模型输出（docs/evidence/real-asr-chain.json）复算：
// 页面开启“中文统一为简体”后，用户实际看到的文字（= 严格口径）的错误率是多少。
// 转换使用与前端相同的 opencc-js t2cn 包（前端 public/vendor/opencc/t2cn.js 即复制自它）。
// 不重新跑模型；模型输出原文来自上一轮真实链路测试。
// 运行：node scripts/eval/rescore-simplified.mjs [--out docs/evidence/simplified-rescore.json]
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { errorRate } from "./asr-metrics.mjs";

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { Converter } = require("opencc-js/t2cn");
const evidence = JSON.parse(await readFile(join(root, "docs/evidence/real-asr-chain.json"), "utf8"));
const variants = { t: Converter({ from: "t", to: "cn" }), tw: Converter({ from: "tw", to: "cn" }), hk: Converter({ from: "hk", to: "cn" }) };

const rows = [];
for (const model of evidence.models) {
  for (const fixture of model.fixtures) {
    if (!fixture.available || !/\p{Script=Han}/u.test(fixture.reference)) continue;
    for (const kind of ["chain", "wholeFile"]) {
      const hyp = fixture[kind].text;
      const row = { model: model.model, file: fixture.file, kind, metric: fixture[kind].metric, before: errorRate(fixture.reference, hyp).rate };
      for (const [name, convert] of Object.entries(variants)) {
        const converted = convert(hyp);
        row[`after_${name}`] = errorRate(fixture.reference, converted).rate;
        if (name === "t") row.convertedText = converted;
      }
      row.original = hyp;
      rows.push(row);
    }
  }
}
const pct = (v) => `${(v * 100).toFixed(1)}%`;
console.table(rows.map((r) => ({ 模型: r.model.replace("sherpa-onnx-", ""), 音频: r.file, 方式: r.kind, 指标: r.metric, 转换前: pct(r.before), "转换后(t)": pct(r.after_t), "转换后(tw)": pct(r.after_tw), "转换后(hk)": pct(r.after_hk), 转换后文字: r.convertedText })));
const outIndex = process.argv.indexOf("--out");
if (outIndex > 0) {
  await writeFile(join(root, process.argv[outIndex + 1]), JSON.stringify({ date: new Date().toISOString(), source: "docs/evidence/real-asr-chain.json（" + evidence.date + " 真实模型输出）", converter: "opencc-js 1.4.2 t2cn", rows }, null, 2));
}
