import sys, json, os
import importlib.util, site
WDIR = os.path.join(site.getsitepackages()[0], "whisper")
spec = importlib.util.spec_from_file_location("wtok", os.path.join(WDIR, "tokenizer.py"))
wtok = importlib.util.module_from_spec(spec); spec.loader.exec_module(wtok)
get_tokenizer, LANGUAGES = wtok.get_tokenizer, wtok.LANGUAGES
from transformers.convert_slow_tokenizer import TikTokenConverter
from transformers import PreTrainedTokenizerFast, WhisperFeatureExtractor, GenerationConfig
out = sys.argv[1]
wt = get_tokenizer(multilingual=True, num_languages=99, language=None, task="transcribe")
enc = wt.encoding
specials = sorted(enc._special_tokens.items(), key=lambda kv: kv[1])
print("specials", len(specials), specials[:3], specials[-2:], "n_vocab", enc.n_vocab)
tik = os.path.join(WDIR, "assets", "multilingual.tiktoken")
conv = TikTokenConverter(vocab_file=tik, pattern=enc._pat_str, additional_special_tokens=[s for s, _ in specials])
tk = conv.converted()
tok = PreTrainedTokenizerFast(tokenizer_object=tk, bos_token="<|endoftext|>", eos_token="<|endoftext|>", unk_token="<|endoftext|>", pad_token="<|endoftext|>", model_max_length=448)
for s, i in specials:
    got = tok.convert_tokens_to_ids(s)
    assert got == i, (s, i, got)
assert tok.encode("Ask not what your country can do for you", add_special_tokens=False) == enc.encode("Ask not what your country can do for you")
assert tok.encode("我们今天确认发布计划", add_special_tokens=False) == enc.encode("我们今天确认发布计划")
tok.save_pretrained(out)
cfg = json.load(open(os.path.join(out, "tokenizer_config.json")))
cfg["tokenizer_class"] = "WhisperTokenizer"
json.dump(cfg, open(os.path.join(out, "tokenizer_config.json"), "w"), ensure_ascii=False, indent=2)
WhisperFeatureExtractor(feature_size=80).save_pretrained(out)
gc = GenerationConfig.from_pretrained(out)
lang_to_id = {f"<|{code}|>": enc._special_tokens[f"<|{code}|>"] for code in list(LANGUAGES)[:99]}
gc.lang_to_id = lang_to_id
gc.task_to_id = {"transcribe": wt.transcribe, "translate": wt.translate}
gc.is_multilingual = True
gc.no_timestamps_token_id = wt.no_timestamps
gc.prev_sot_token_id = wt.sot_prev
gc.decoder_start_token_id = wt.sot
gc.bos_token_id = wt.eot; gc.eos_token_id = wt.eot; gc.pad_token_id = wt.eot
gc.max_length = 448
gc.begin_suppress_tokens = [220, wt.eot]
gc.suppress_tokens = sorted(set(wt.non_speech_tokens))
gc.forced_decoder_ids = [[1, None], [2, wt.transcribe], [3, wt.no_timestamps]]
gc.save_pretrained(out)
print("lang", len(lang_to_id), "suppress", len(gc.suppress_tokens), "timestamp_begin", wt.timestamp_begin)
