#!/usr/bin/env python3
"""语流 · 轻量本机识别上游（sherpa-onnx：Whisper 或 SenseVoice ONNX）。

和 whisper.cpp 的 whisper-server 接口一致（POST /inference，也接受 /v1/audio/transcriptions），
给 yuliu-local 网关当上游用。用途：
  1. 自动化测试：云端沙箱无法访问 Hugging Face，但能从 GitHub Releases 取 sherpa-onnx 的 Whisper 模型，
     用它跑真实模型推理，验证“浏览器 → 网关 → 模型 → 字幕”整条链路。
  2. 不想编译 whisper.cpp 的用户：pip install sherpa-onnx numpy 即可，CPU 可用。

只接收 16-bit PCM WAV（语流前端发给本机服务的就是这种格式）。只监听 127.0.0.1，不保存音频。

用法：
  python3 scripts/local-service/sherpa_asr_server.py --model-dir <sherpa-onnx-whisper-tiny 目录> [--port 8080]
模型下载：
  Whisper tiny（约 116 MB）：https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2
  SenseVoice int8（约 163 MB，中文 / 中英混合更准，自带标点）：
    https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2
目录里有 *-encoder.int8.onnx 视为 Whisper；有 model.int8.onnx + tokens.txt 视为 SenseVoice。
"""
import argparse
import io
import json
import os
import sys
import threading
import time
import wave
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BYTES = 25 * 1024 * 1024


def parse_multipart(content_type, body):
    """返回 {字段名: (文件名或 None, bytes)}"""
    message = BytesParser(policy=HTTP).parsebytes(
        b"Content-Type: " + content_type.encode("latin-1") + b"\r\n\r\n" + body
    )
    fields = {}
    if not message.is_multipart():
        return fields
    for part in message.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if name:
            fields[name] = (part.get_filename(), part.get_payload(decode=True) or b"")
    return fields


def read_wav(data):
    import numpy as np

    with wave.open(io.BytesIO(data), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise ValueError("只支持 16-bit PCM WAV")
        rate = wav.getframerate()
        channels = wav.getnchannels()
        frames = wav.readframes(wav.getnframes())
    samples = np.frombuffer(frames, dtype="<i2").astype("float32") / 32768.0
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return rate, samples


SENSE_VOICE_LANGUAGES = {"zh": "zh", "en": "en", "ja": "ja", "ko": "ko", "yue": "yue"}


class Recognizers:
    """每种语言一个识别器（语言在创建时指定；空字符串 = 自动检测）。"""

    def __init__(self, model_dir, threads):
        self.model_dir = model_dir
        self.threads = threads
        self.cache = {}
        self.lock = threading.Lock()
        prefix = None
        for name in os.listdir(model_dir):
            if name.endswith("-encoder.int8.onnx"):
                prefix = name[: -len("-encoder.int8.onnx")]
        self.kind = "whisper"
        if not prefix and os.path.exists(os.path.join(model_dir, "model.int8.onnx")) and os.path.exists(os.path.join(model_dir, "tokens.txt")):
            self.kind = "sense-voice"
            prefix = os.path.basename(os.path.normpath(model_dir))
        if not prefix:
            raise SystemExit(f"在 {model_dir} 里没找到 *-encoder.int8.onnx（Whisper）或 model.int8.onnx + tokens.txt（SenseVoice）")
        self.prefix = prefix

    def get(self, language):
        import sherpa_onnx

        with self.lock:
            if self.kind == "sense-voice":
                language = SENSE_VOICE_LANGUAGES.get(language.split("-")[0].lower(), "") if language else ""
            if language not in self.cache and self.kind == "sense-voice":
                self.cache[language] = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                    model=os.path.join(self.model_dir, "model.int8.onnx"),
                    tokens=os.path.join(self.model_dir, "tokens.txt"),
                    language=language or "auto",
                    use_itn=True,  # 输出标点和数字规范化
                    num_threads=self.threads,
                )
            if language not in self.cache:
                d, p = self.model_dir, self.prefix
                self.cache[language] = sherpa_onnx.OfflineRecognizer.from_whisper(
                    encoder=f"{d}/{p}-encoder.int8.onnx",
                    decoder=f"{d}/{p}-decoder.int8.onnx",
                    tokens=f"{d}/{p}-tokens.txt",
                    language=language,
                    task="transcribe",
                    num_threads=self.threads,
                )
            return self.cache[language]


def make_handler(recognizers):
    class Handler(BaseHTTPRequestHandler):
        server_version = "yuliu-sherpa/1.0"

        def log_message(self, fmt, *args):  # 不打印请求内容
            pass

        def send_json(self, status, data):
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self.send_json(200, {"status": "ok", "model": recognizers.prefix})

        def do_POST(self):
            if self.path.split("?")[0] not in ("/inference", "/v1/audio/transcriptions"):
                return self.send_json(404, {"error": "not found"})
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BYTES:
                return self.send_json(413, {"error": "音频为空或太大"})
            fields = parse_multipart(self.headers.get("Content-Type", ""), self.rfile.read(length))
            if "file" not in fields:
                return self.send_json(400, {"error": "缺少 file 字段"})
            language = fields.get("language", (None, b""))[1].decode("utf-8").strip()
            if language in ("auto", ""):
                language = ""
            try:
                rate, samples = read_wav(fields["file"][1])
            except Exception as error:  # noqa: BLE001
                return self.send_json(415, {"error": f"无法读取 WAV：{error}"})
            started = time.time()
            recognizer = recognizers.get(language)
            stream = recognizer.create_stream()
            stream.accept_waveform(rate, samples)
            recognizer.decode_stream(stream)
            self.send_json(200, {
                "text": stream.result.text.strip(),
                "language": (getattr(stream.result, "lang", "") or language).strip("<|>"),
                "audio_seconds": round(len(samples) / rate, 2),
                "inference_ms": round((time.time() - started) * 1000),
            })

    return Handler


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--threads", type=int, default=2)
    args = parser.parse_args()
    if not os.path.isdir(args.model_dir):
        raise SystemExit(f"模型目录不存在：{args.model_dir}")
    recognizers = Recognizers(args.model_dir, args.threads)
    recognizers.get("")  # 启动时先加载自动识别模型，第一句不卡
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(recognizers))
    print(f"sherpa-onnx {'SenseVoice' if recognizers.kind == 'sense-voice' else 'Whisper'} 识别服务：http://127.0.0.1:{args.port}/inference（模型 {recognizers.prefix}）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
