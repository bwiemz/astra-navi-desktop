import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HubPinnedRepo } from "../../src/core/hubModelPins.ts";
import { KOKORO_REPO } from "../../src/core/voice/kokoroModel.ts";

/**
 * A model folder the real Kokoro loader reads, with a real ONNX graph of 468 bytes in place of
 * the weights: it takes the model's three inputs and answers 2,400 samples of 0.1 for every
 * token. Everything around it (the model library, the phonemes, the voices, onnxruntime) is
 * the real thing.
 */

const GRAPH = [
  "CAg6yQMKFQoJaW5wdXRfaWRzEgFzIgVTaGFwZQomEgFrIghDb25zdGFudCoXCgV2YWx1ZSoLCAEQBzoC4BJCAWugAQQK",
  "JRIBaSIIQ29uc3RhbnQqFgoFdmFsdWUqCggBEAc6AQFCAWmgAQQKEQoBcwoBaRIBdCIGR2F0aGVyChAKAXQKAWsSA2xl",
  "biIDTXVsCjUKA2xlbhICdzAiD0NvbnN0YW50T2ZTaGFwZSoZCgV2YWx1ZSoNCAEQASIEzczMPUIBdqABBAonCgVzdHls",
  "ZRICc3MiCVJlZHVjZVN1bSoPCghrZWVwZGltcxgAoAECCiYSAXoiCENvbnN0YW50KhcKBXZhbHVlKgsQASIEAAAAAEIB",
  "eqABBAoQCgJzcwoBehICc3oiA011bAoTCgVzcGVlZAoBehICcHoiA011bAoRCgJ3MAoCc3oSAncxIgNBZGQKFwoCdzEK",
  "AnB6Egh3YXZlZm9ybSIDQWRkEgFtWhkKCWlucHV0X2lkcxIMCgoIBxIGCgIIAQoAWhgKBXN0eWxlEg8KDQgBEgkKAggB",
  "CgMIgAJaEwoFc3BlZWQSCgoICAESBAoCCAFiFAoId2F2ZWZvcm0SCAoGCAESAgoAQgQKABAR",
].join("");

/** Every sign the phonemes are made of, each its own token. */
const SIGNS = "$;:,.!?\u2014\u2026\"() abcdefghijklmnopqrstuvwxyz\u0251\u0250\u00e6\u0259\u025a\u025b\u025c\u0261\u026a\u014b\u0254\u0279\u0283\u028a\u028c\u0292\u0294\u02c8\u02cc\u02d0\u03b8\u00f0\u1d4a\u1d7b";

const FILES: Record<string, string | Buffer> = {
  "config.json": JSON.stringify({ model_type: "style_text_to_speech_2" }),
  "tokenizer.json": JSON.stringify({
    version: "1.0",
    truncation: null,
    padding: null,
    added_tokens: [],
    normalizer: null,
    pre_tokenizer: { type: "Split", pattern: { Regex: "" }, behavior: "Isolated", invert: false },
    post_processor: {
      type: "TemplateProcessing",
      single: [
        { SpecialToken: { id: "$", type_id: 0 } },
        { Sequence: { id: "A", type_id: 0 } },
        { SpecialToken: { id: "$", type_id: 0 } },
      ],
      pair: [],
      special_tokens: { $: { id: "$", ids: [0], tokens: ["$"] } },
    },
    decoder: null,
    model: {
      type: "WordLevel",
      vocab: Object.fromEntries([...SIGNS].map((sign, index) => [sign, index])),
      unk_token: "$",
    },
  }),
  "tokenizer_config.json": JSON.stringify({
    tokenizer_class: "PreTrainedTokenizerFast",
    model_max_length: 512,
    unk_token: "$",
  }),
  "onnx/model_quantized.onnx": Buffer.from(GRAPH, "base64"),
};

/** Writes the folder and returns the pin its files are checked against. */
export async function putTinyKokoro(cacheDir: string): Promise<HubPinnedRepo> {
  const files: Record<string, HubPinnedRepo["files"][string]> = {};
  for (const [name, contents] of Object.entries(FILES)) {
    const path = join(cacheDir, ...KOKORO_REPO.split("/"), ...name.split("/"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
    files[name] = {
      size: Buffer.byteLength(contents),
      sha256: createHash("sha256").update(contents).digest("hex"),
    };
  }
  return { revision: "0".repeat(40), files };
}
