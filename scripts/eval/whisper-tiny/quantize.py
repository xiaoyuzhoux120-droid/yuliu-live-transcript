"""把 optimum 导出的 ONNX 量化成 transformers.js 的 q8 文件名（*_quantized.onnx），并整理成 HF 目录结构。
用法：python -I quantize.py <optimum 导出目录> <输出目录>"""
import os, shutil, sys
import onnx
from onnxruntime.quantization import quantize_dynamic, QuantType
from optimum.onnx import merge_decoders

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(f"{dst}/onnx", exist_ok=True)
tmp = f"{dst}/.q"
os.makedirs(tmp, exist_ok=True)
q = dict(weight_type=QuantType.QUInt8, per_channel=False, reduce_range=False)
quantize_dynamic(f"{src}/encoder_model.onnx", f"{dst}/onnx/encoder_model_quantized.onnx", **q)
# merged 解码器带 If 子图，quantize_dynamic 不会进子图：先分别量化两个解码器再合并
for name in ["decoder_model", "decoder_with_past_model"]:
    quantize_dynamic(f"{src}/{name}.onnx", f"{tmp}/{name}.onnx", **q)
merge_decoders(onnx.load(f"{tmp}/decoder_model.onnx"), onnx.load(f"{tmp}/decoder_with_past_model.onnx"), strict=False, save_path=f"{dst}/onnx/decoder_model_merged_quantized.onnx")
shutil.rmtree(tmp)
for f in ["config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "added_tokens.json", "vocab.json", "merges.txt"]:
    shutil.copy(f"{src}/{f}", f"{dst}/{f}")
print("done", dst)
