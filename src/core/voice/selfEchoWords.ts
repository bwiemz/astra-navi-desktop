// What she said, timed per word, and the rule that decides whether words the microphone heard
// are her own speech coming back. Pure: time comes only from the injected `now`, and nothing here
// starts a timer. Epoch milliseconds throughout (the listener, the renderer's playback acks and
// the voice controller all use the OS wall clock).

/** How long after her audio ends a word that starts is still taken as the echo of it. */
export const START_GRACE_MS = 250;
/** How far before the utterance's start her words are still compared. */
const LOOKBACK_MS = 800;
/** How long a segment or an unacked chunk is kept. */
const KEEP_MS = 15_000;
/**
 * An ack time further back than SKEW_BEHIND_MS, or further ahead than SKEW_AHEAD_MS, is replaced by
 * now(). Both processes read the same OS clock, so a time far ahead is a long queue (the speaker
 * has no backpressure, and a long reply schedules its later chunks minutes out), not skew.
 */
const SKEW_BEHIND_MS = 5_000;
const SKEW_AHEAD_MS = 1_800_000;
const MIN_WORDS = 3;
const MATCH_SHARE = 0.8;
const STRETCH_FACTOR = 1.5;

export interface SelfEchoAck {
  chunkId?: number;
  text?: string;
  startedAtMs: number;
  durationMs?: number;
  /** "scheduled" when queued for playback, "started" when the audio really began. */
  phase?: "scheduled" | "started";
}

interface Segment {
  chunkId?: number;
  text: string;
  start: number;
  durationMs: number;
  /** Set when her audio was cut or drained here: nothing after it was played. */
  cutAt?: number;
  /** Set when this was outside text she read out, not her own wording. */
  outsideText?: true;
  /** What the voice said when a say-as respelled `text`; heard words may match either. */
  alsoSaid?: string;
}

interface Pending {
  text: string;
  alsoSaid?: string;
  durationMs: number;
  sentAt: number;
  outsideText?: true;
}

interface TimedWord {
  word: string;
  at: number;
}

const ONES: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};
const TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

/** Words with the character offset where each starts; number words are read as digits. */
function scanWords(text: string): { word: string; offset: number }[] {
  const raw: { word: string; offset: number }[] = [];
  for (const m of text.matchAll(WORD_PATTERN)) {
    raw.push({ word: m[0].toLowerCase().replace(/['’]/g, ""), offset: m.index });
  }
  const out: { word: string; offset: number }[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const cur = raw[i];
    if (!cur) continue;
    const tens = TENS[cur.word];
    if (tens !== undefined) {
      const next = raw[i + 1]?.word;
      const ones = next === undefined ? undefined : ONES[next];
      if (ones !== undefined && ones >= 1 && ones <= 9) {
        out.push({ word: String(tens + ones), offset: cur.offset });
        i += 1;
        continue;
      }
      out.push({ word: String(tens), offset: cur.offset });
      continue;
    }
    const ones = ONES[cur.word];
    out.push({ word: ones === undefined ? cur.word : String(ones), offset: cur.offset });
  }
  return out;
}

/** Normalised words: lower case, punctuation dropped, number words as digits ("twenty five" is "25"). */
export function echoWords(text: string): string[] {
  return scanWords(text).map((w) => w.word);
}

function segmentEnd(seg: Segment): number {
  const natural = seg.start + seg.durationMs;
  return seg.cutAt === undefined ? natural : Math.max(seg.start, Math.min(natural, seg.cutAt));
}

/** Each word's start time: the segment start plus the share of its characters before the word. */
function segmentWords(seg: Segment, text: string = seg.text): TimedWord[] {
  const total = Math.max(1, text.length);
  const words: TimedWord[] = [];
  for (const { word, offset } of scanWords(text)) {
    const at = seg.start + (offset / total) * seg.durationMs;
    if (seg.cutAt !== undefined && at >= seg.cutAt) continue;
    words.push({ word, at });
  }
  return words;
}

/** Longest common subsequence length of two word lists. */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = x === b[j - 1] ? (prev[j - 1] ?? 0) + 1 : Math.max(prev[j] ?? 0, cur[j - 1] ?? 0);
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

export class SelfEcho {
  private readonly now: () => number;
  private segments: Segment[] = [];
  private readonly pending = new Map<number, Pending>();

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** A speaker chunk was sent for playback; it counts once acked. */
  noteSent(
    chunkId: number,
    text: string,
    durationMs: number,
    options: { outsideText?: boolean; alsoSaid?: string } = {},
  ): void {
    this.prune();
    this.pending.set(chunkId, {
      text,
      ...(options.alsoSaid !== undefined && options.alsoSaid !== text
        ? { alsoSaid: options.alsoSaid }
        : {}),
      durationMs,
      sentAt: this.now(),
      ...(options.outsideText === true ? { outsideText: true as const } : {}),
    });
  }

  /**
   * The renderer's playback ack: matched by chunkId, else (only when it names no chunk) by text
   * among pending chunks. A "started" ack for a chunk already acked re-times its segment to when
   * the audio really began, unless a cut has clipped the segment.
   */
  ack(ack: SelfEchoAck): void {
    this.prune();
    const now = this.now();
    const startedAt =
      ack.startedAtMs < now - SKEW_BEHIND_MS || ack.startedAtMs > now + SKEW_AHEAD_MS
        ? now
        : ack.startedAtMs;
    if (ack.phase === "started" && ack.chunkId !== undefined) {
      const seg = this.segments.find((s) => s.chunkId === ack.chunkId);
      if (seg) {
        if (seg.cutAt === undefined) {
          seg.start = startedAt;
          if (ack.durationMs !== undefined) seg.durationMs = ack.durationMs;
        }
        return;
      }
    }
    let id = ack.chunkId !== undefined && this.pending.has(ack.chunkId) ? ack.chunkId : undefined;
    if (id === undefined && ack.chunkId === undefined && ack.text !== undefined) {
      const wanted = echoWords(ack.text).join(" ");
      for (const [pid, p] of this.pending) {
        if (
          echoWords(p.text).join(" ") === wanted ||
          (p.alsoSaid !== undefined && echoWords(p.alsoSaid).join(" ") === wanted)
        ) {
          id = pid;
          break;
        }
      }
    }
    const chunk = id === undefined ? undefined : this.pending.get(id);
    if (id === undefined || chunk === undefined) return;
    this.pending.delete(id);
    this.segments.push({
      chunkId: id,
      text: chunk.text,
      start: startedAt,
      durationMs: ack.durationMs ?? chunk.durationMs,
      ...(chunk.alsoSaid !== undefined ? { alsoSaid: chunk.alsoSaid } : {}),
      ...(chunk.outsideText ? { outsideText: true as const } : {}),
    });
  }

  /** A voiced filler: audible from now() for durationMs. */
  noteHeardNow(text: string, durationMs: number): void {
    this.prune();
    this.segments.push({ text, start: this.now(), durationMs });
  }

  /** Her audio was stopped now: clip every played segment, drop acked-but-not-started and pending chunks. */
  cut(): void {
    this.prune();
    this.pending.clear();
    this.clip(true);
  }

  /** The renderer drained (often a gap between sentences): clip only started segments; keep the rest. */
  playbackIdle(): void {
    this.prune();
    this.clip(false);
  }

  isEcho(
    words: string,
    speechStartAt: number | undefined,
    speechEndAt: number | undefined,
  ): boolean {
    this.prune();
    if (speechStartAt === undefined) return false;
    const spoken = echoWords(words);
    if (spoken.length < MIN_WORDS) return false;
    const endAt = speechEndAt ?? this.now();

    const audible = this.segments.some(
      (seg) => seg.start <= speechStartAt && speechStartAt <= segmentEnd(seg) + START_GRACE_MS,
    );
    if (!audible) return false;

    // Her words as shown, and (when a say-as respelled some) as the voice said them: each is
    // judged alone, by the same rule, never mixed.
    const wordLists = [(seg: Segment) => segmentWords(seg)];
    if (this.segments.some((seg) => seg.alsoSaid !== undefined)) {
      wordLists.push((seg) => segmentWords(seg, seg.alsoSaid ?? seg.text));
    }
    return wordLists.some((wordsOf) =>
      this.matchesHers(
        spoken,
        this.segments
          .flatMap(wordsOf)
          .filter((w) => w.at >= speechStartAt - LOOKBACK_MS && w.at <= endAt)
          .sort((a, b) => a.at - b.at)
          .map((w) => w.word),
      ),
    );
  }

  private matchesHers(spoken: readonly string[], hers: readonly string[]): boolean {
    const need = Math.ceil(MATCH_SHARE * spoken.length);
    const stretch = Math.floor(STRETCH_FACTOR * spoken.length);
    // A longer stretch never matches fewer words, so the full-length window at each start covers
    // every shorter one that starts there.
    for (let i = 0; i + need <= hers.length; i += 1) {
      if (lcsLength(spoken, hers.slice(i, i + stretch)) >= need) return true;
    }
    return false;
  }

  /** True when speech starting at speechStartAt falls inside audio of hers that was outside text. */
  startsInOutsideText(speechStartAt: number | undefined): boolean {
    this.prune();
    if (speechStartAt === undefined) return false;
    return this.segments.some(
      (seg) =>
        seg.outsideText === true &&
        seg.start <= speechStartAt &&
        speechStartAt <= segmentEnd(seg) + START_GRACE_MS,
    );
  }

  /** Clip started segments at now(). With `dropUnstarted`, segments that had not started go too. */
  private clip(dropUnstarted: boolean): void {
    const now = this.now();
    this.segments = this.segments.filter((seg) => {
      if (seg.start >= now) return !dropUnstarted;
      if (seg.cutAt === undefined || seg.cutAt > now) seg.cutAt = now;
      return true;
    });
  }

  private prune(): void {
    const now = this.now();
    this.segments = this.segments.filter((seg) => segmentEnd(seg) + KEEP_MS >= now);
    for (const [id, p] of this.pending) {
      if (p.sentAt + KEEP_MS < now) this.pending.delete(id);
    }
  }
}
