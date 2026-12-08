import type { KokoroTTS } from "kokoro-js";
import {
  HELPER_MODELS,
  HelperModelNotDownloadedError,
  helperModelsMissing,
  NEVER_DOWNLOAD,
  type MayDownloadHelper,
} from "../helperModels.ts";
import { loadFromVerifiedHub } from "../verifiedHub.ts";
import type { LanguageCode } from "../languages.ts";
import type { SpokenAudio, VoiceBackend } from "./backend.ts";

const TTS_MODEL = HELPER_MODELS.kokoro.repo;

/**
 * The light voice: the small Kokoro model, running on the processor. It needs no
 * graphics card and no extra set-up, but it only speaks English and its built-in
 * voices are ordinary speaking voices, not character voices.
 */
export class LightVoice implements VoiceBackend {
  readonly label = "light voice";
  private readonly cacheDir: string;
  private readonly voice: string;
  private readonly speed: number;
  private readonly mayDownload: MayDownloadHelper;
  private tts: Promise<KokoroTTS> | null = null;

  /** @param options.mayDownload The user's yes to fetching Kokoro; never by default. */
  constructor(options: {
    cacheDir: string;
    voice: string;
    speed: number;
    mayDownload?: MayDownloadHelper;
  }) {
    this.mayDownload = options.mayDownload ?? NEVER_DOWNLOAD;
    this.cacheDir = options.cacheDir;
    this.voice = options.voice;
    this.speed = options.speed;
  }

  supports(language: LanguageCode): boolean {
    return language === "en";
  }

  warm(): Promise<void> {
    return this.model().then(() => undefined);
  }

  async synthesize(sentence: string): Promise<SpokenAudio> {
    const tts = await this.model();
    const audio = await tts.generate(sentence, {
      // The library types voices as a fixed list; an unknown name fails inside generate.
      voice: this.voice as NonNullable<Parameters<KokoroTTS["generate"]>[1]>["voice"],
      speed: this.speed,
    });
    return { samples: audio.audio as Float32Array, sampleRate: audio.sampling_rate };
  }

  rest(): Promise<void> {
    this.tts = null;
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    return this.rest();
  }

  private model(): Promise<KokoroTTS> {
    if (!this.tts) {
      // Not here and not allowed: refused before the library is asked, so nothing is fetched.
      if (helperModelsMissing(["kokoro"], this.cacheDir, this.mayDownload).length > 0) {
        return Promise.reject(new HelperModelNotDownloadedError("Speaking aloud", ["kokoro"]));
      }
      // Only the pinned files of the model, each checked against its digest (verifiedHub.ts);
      // one that is missing or does not match is fetched only once the user has allowed it.
      const loading = Promise.all([
        import("@huggingface/transformers"),
        import("kokoro-js"),
      ]).then(([{ env }, { KokoroTTS }]) =>
        loadFromVerifiedHub(
          env,
          { repos: [TTS_MODEL], cacheDir: this.cacheDir, mayDownload: this.mayDownload("kokoro") },
          () => KokoroTTS.from_pretrained(TTS_MODEL, { dtype: "q8", device: "cpu" }),
        ),
      );
      this.tts = loading;
      // A failed load (no network on first use) should be retried next time, not remembered.
      loading.catch(() => {
        if (this.tts === loading) this.tts = null;
      });
    }
    return this.tts;
  }
}
