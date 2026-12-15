# 自己转出浏览器内 Whisper Tiny（只用于测试）

`tests/e2e/real-browser-model.mjs` 要用真实模型文件测试下载、取消、失败恢复、删除和 WASM 推理。云端沙箱连不上 Hugging Face，所以从 OpenAI 官方权重自己转出与 `onnx-community/whisper-tiny` 目录结构相同的文件（int8）。线上用户仍从 Hugging Face / HF-Mirror 下载官方文件，这里的产物**不随仓库发布**。

1. 权重 `tiny.pt`：先核对 SHA-256，必须等于 OpenAI 官方下载地址里的哈希 `65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9`（见 `openai-whisper` 包 `whisper/__init__.py`）。2026-12-15 的测试用的是 Kaggle 上的副本，哈希一致。
2. 环境：`python3 -m venv /tmp/convvenv`，`pip install --index-url https://download.pytorch.org/whl/cpu torch`，`pip install "transformers<4.57" "optimum[onnx]" onnx onnxruntime tiktoken`，`pip install --no-deps openai-whisper==20250625`（只用它的分词表文件）。
3. 转换：
   ```bash
   python -I to_hf.py tiny.pt /tmp/conv/hf          # 权重 → HF WhisperForConditionalGeneration
   python -I tok.py /tmp/conv/hf                    # 分词器、特征提取、generation_config（与 tiktoken 逐 id 校验）
   # generation_config.json 里把 "_from_model_config" 改成 false
   optimum-cli export onnx --model /tmp/conv/hf --task automatic-speech-recognition-with-past /tmp/conv/onnx
   python -I quantize.py /tmp/conv/onnx /tmp/conv/model
   YULIU_BROWSER_MODEL_DIR=/tmp/conv/model npm run test:real-browser-model
   ```
产物约 63 MB（编码器 10 MB、解码器 50 MB）。Python 端核对：en-jfk 整段识别与 OpenAI 原版一致。
