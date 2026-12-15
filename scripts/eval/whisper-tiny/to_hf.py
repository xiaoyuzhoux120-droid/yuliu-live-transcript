import sys, json, torch
from transformers import WhisperConfig, WhisperForConditionalGeneration
ckpt = torch.load(sys.argv[1], map_location="cpu", weights_only=False)
d = ckpt["dims"]; sd = ckpt["model_state_dict"]
print(d)
def rename(k):
    k = k.replace("blocks", "layers").replace("mlp.0", "fc1").replace("mlp.2", "fc2").replace("mlp_ln", "final_layer_norm")
    k = k.replace(".cross_attn_ln", ".encoder_attn_layer_norm").replace(".cross_attn.", ".encoder_attn.").replace(".attn_ln", ".self_attn_layer_norm").replace(".attn.", ".self_attn.")
    k = k.replace(".query", ".q_proj").replace(".key", ".k_proj").replace(".value", ".v_proj").replace(".out.", ".out_proj.")
    k = k.replace("encoder.ln_post", "encoder.layer_norm").replace("decoder.ln.", "decoder.layer_norm.")
    k = k.replace("encoder.positional_embedding", "encoder.embed_positions.weight").replace("decoder.positional_embedding", "decoder.embed_positions.weight")
    k = k.replace("decoder.token_embedding", "decoder.embed_tokens")
    return "model." + k
new = {rename(k): v for k, v in sd.items()}
config = WhisperConfig(
    vocab_size=d["n_vocab"], num_mel_bins=d["n_mels"], d_model=d["n_audio_state"],
    encoder_layers=d["n_audio_layer"], encoder_attention_heads=d["n_audio_head"], decoder_layers=d["n_text_layer"], decoder_attention_heads=d["n_text_head"],
    encoder_ffn_dim=4 * d["n_audio_state"], decoder_ffn_dim=4 * d["n_text_state"], max_source_positions=d["n_audio_ctx"], max_target_positions=d["n_text_ctx"],
    decoder_start_token_id=50258, bos_token_id=50257, eos_token_id=50257, pad_token_id=50257,
)
model = WhisperForConditionalGeneration(config)
missing, unexpected = model.load_state_dict(new, strict=False)
print("missing", missing, "unexpected", unexpected)
model.tie_weights()
model.save_pretrained(sys.argv[2])
