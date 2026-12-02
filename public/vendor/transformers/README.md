# 本地语音模型运行时（第三方，原样托管）

这些 `.js` / `.mjs` **不提交到 git**：`npm run dev` / `npm run build` 前由 `scripts/vendor-local-asr.mjs` 从 `node_modules` 自动复制（版本由 package.json 锁定）。手动复制：`node scripts/vendor-local-asr.mjs`。

| 文件 | 来源 | 许可证 |
| --- | --- | --- |
| `transformers.min.js` | npm `@huggingface/transformers@4.3.2` 的 `dist/transformers.min.js`（已内置 onnxruntime-web JS 部分） | Apache-2.0，见 `LICENSE-transformers.txt` |
| `ort-wasm-simd-threaded.asyncify.mjs`、`ort-wasm-simd-threaded.mjs` | npm `onnxruntime-web@1.31.0-dev.20260914-8d85527a0` 的 `dist/` | MIT（Copyright (c) Microsoft Corporation） |

为什么托管在本站：工作台的 CSP 是 `script-src 'self'`，不能从 CDN 加载脚本。

为什么 `.wasm` 不在这里：`ort-wasm-simd-threaded.asyncify.wasm` 约 29 MB，超过 Cloudflare Workers 静态文件 25 MiB 的上限。
它在第一次使用本地模型时从 jsDelivr（或国内镜像 npmmirror）下载，属于 `connect-src https:`，编译需要 CSP 的 `'wasm-unsafe-eval'`。
transformers.js 会把它缓存进 Cache Storage，之后离线可用。

升级方法：`npm install --save-exact @huggingface/transformers@<新版本>`，再把 `public/local-asr-worker.js` 里的 `ORT_VERSION`
改成 `node -p "require('onnxruntime-web/package.json').version"` 的输出（不一致时复制脚本会报错）。

4.3.2 版本的 SHA-256（供核对）：
```
8b5a3171f8876bab2b1820a7d65eb87628e3d30bb5ea85b9dd398e76eb34decb  transformers.min.js
0966b6105cd936744498aa60df7a22cbd47af3374dbc64a9ab561c08a71e3611  ort-wasm-simd-threaded.asyncify.mjs
c57ca56328877353a575e51bbca6f18450027d6c9bf2307a2cb2c41363b4de9f  ort-wasm-simd-threaded.mjs
```
