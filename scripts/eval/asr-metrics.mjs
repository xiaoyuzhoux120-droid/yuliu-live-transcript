// 语音识别准确率指标：英文 WER、中文 CER、中英混说 MER。纯函数，无依赖（简繁转换由调用方传入）。
//
// 规范化（参考与识别结果同样处理）：
//   1. Unicode NFKC（全角字母数字 → 半角），英文转小写
//   2. 可选：繁体 → 简体（toSimplified 回调）。“严格”指标不转换，繁体字算错；“简繁归一”指标转换后再比
//   3. 去掉所有标点和符号（中英文标点、引号、破折号等），连续空白合并
// 分词（混合语言的关键）：
//   - 每个汉字（\p{Script=Han}）是一个单位   → 中文按字计 CER
//   - 每个拉丁字母/数字串是一个单位（单词）     → 英文按词计 WER
//   - 两者都有时统一按“汉字 + 英文单词”混合单位计 MER，这样 “release plan” 算 2 个单位，而不是 12 个字母
// 错误率 = (替换 S + 删除 D + 插入 I) / 参考单位数 N，可能大于 1。

export function normalizeText(text, { toSimplified } = {}) {
  let value = String(text || "").normalize("NFKC").toLowerCase();
  if (toSimplified) value = toSimplified(value);
  return value.replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function tokenize(text) {
  // 注意 \p{L} 也包含汉字，所以英文单词部分要排除汉字，否则 “land周五” 会被当成一个词
  return String(text).match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:'(?:(?!\p{Script=Han})\p{L})+)?/gu) || [];
}

/** Levenshtein 对齐，返回替换/删除/插入次数 */
export function alignCounts(ref, hyp) {
  const n = ref.length;
  const m = hyp.length;
  // dp[i][j] = [cost, S, D, I]
  let prev = Array.from({ length: m + 1 }, (_, j) => [j, 0, 0, j]);
  for (let i = 1; i <= n; i += 1) {
    const row = [[i, 0, i, 0]];
    for (let j = 1; j <= m; j += 1) {
      const same = ref[i - 1] === hyp[j - 1];
      const diag = prev[j - 1];
      const up = prev[j]; // 删除 ref[i-1]
      const left = row[j - 1]; // 插入 hyp[j-1]
      const candidates = [
        [diag[0] + (same ? 0 : 1), diag[1] + (same ? 0 : 1), diag[2], diag[3]],
        [up[0] + 1, up[1], up[2] + 1, up[3]],
        [left[0] + 1, left[1], left[2], left[3] + 1],
      ];
      candidates.sort((a, b) => a[0] - b[0]);
      row.push(candidates[0]);
    }
    prev = row;
  }
  const [, S, D, I] = prev[m];
  return { S, D, I };
}

export function metricName(refTokens) {
  const han = refTokens.some((t) => /\p{Script=Han}/u.test(t));
  const latin = refTokens.some((t) => /[a-z0-9]/i.test(t));
  if (han && latin) return "MER";
  return han ? "CER" : "WER";
}

/**
 * 计算错误率。
 * @returns {{ metric, n, S, D, I, rate, ref, hyp }}  rate 为 0–1+ 的小数
 */
export function errorRate(reference, hypothesis, options = {}) {
  const ref = tokenize(normalizeText(reference, options));
  const hyp = tokenize(normalizeText(hypothesis, options));
  const { S, D, I } = alignCounts(ref, hyp);
  return { metric: metricName(ref), n: ref.length, S, D, I, rate: ref.length ? (S + D + I) / ref.length : (hyp.length ? 1 : 0), ref: ref.join(" "), hyp: hyp.join(" ") };
}

/** 统计：中位数、最小、最大、p10/p90、四分位距、平均、标准差 */
export function stats(values) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0 };
  const q = (p) => {
    const pos = (n - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const r = (x) => Math.round(x * 10) / 10;
  return { n, median: r(q(0.5)), min: r(sorted[0]), max: r(sorted[n - 1]), p10: r(q(0.1)), p90: r(q(0.9)), iqr: r(q(0.75) - q(0.25)), mean: r(mean), sd: r(sd) };
}
