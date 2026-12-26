/**
 * Every colour, size, shape and time of the product, in one place: the desktop windows
 * (`src/renderer/src/tokens.css`, written by `scripts/design-tokens.ts`), the phone page
 * (`src/core/stationPageStyle.ts`), and the numbers the Android, watch and Apple apps copy.
 *
 * One cyan for structure and the main action; pink only for what is hers; amber only for "she
 * needs your answer or your care"; coral only for loss and errors. Light is the same room in
 * daylight, under the same names. Components use the names and never a raw value.
 */

export interface ThemedToken {
  readonly dark: string;
  readonly light: string;
  readonly use: string;
}

/** A tile of eight faint specks: positions, colour and strength of each. */
const STAR_TILE: readonly (readonly [x: number, y: number, rgb: string, strength: number])[] = [
  [23, 41, "234 246 255", 28],
  [148, 12, "98 227 255", 22],
  [271, 88, "234 246 255", 30],
  [87, 149, "234 246 255", 21],
  [214, 201, "98 227 255", 26],
  [309, 262, "234 246 255", 22],
  [41, 283, "234 246 255", 25],
  [166, 331, "98 227 255", 28],
];
const STARS = STAR_TILE.map(
  ([x, y, rgb, strength]) =>
    `radial-gradient(circle at ${x}px ${y}px, rgb(${rgb} / ${strength}%) 0 0.6px, transparent 1.2px) 0 0 / 331px 373px`,
).join(", ");

/** What differs between dark and light. */
export const THEMED_TOKENS = {
  bg: { dark: "#081427", light: "#eaf1f9", use: "page" },
  "bg-hi": { dark: "#0d1f3d", light: "#f8fbff", use: "soft light at the top of a page" },
  side: { dark: "#0b1a33", light: "#f2f7fc", use: "navigation column of the desktop windows" },
  surface: { dark: "#10233f", light: "#ffffff", use: "cards, sheets, rows" },
  "surface-2": { dark: "#18325a", light: "#dfeaf6", use: "chosen segment, card under the mouse" },
  field: { dark: "#0b1b34", light: "#f3f8fd", use: "what one types into, and commands" },
  glass: {
    dark: "rgb(9 21 41 / 95%)",
    light: "rgb(250 253 255 / 97%)",
    use: "floats over any desktop picture",
  },
  mine: { dark: "#1c3d6b", light: "#cbe2f7", use: "what the user said" },
  scrim: { dark: "rgb(2 8 18 / 66%)", light: "rgb(16 38 70 / 42%)", use: "behind a sheet" },

  line: {
    dark: "rgb(150 205 255 / 12%)",
    light: "rgb(18 58 108 / 13%)",
    use: "between rows; decoration",
  },
  "line-strong": {
    dark: "rgb(150 205 255 / 26%)",
    light: "rgb(18 58 108 / 30%)",
    use: "above a total, around glass",
  },
  "field-line": {
    dark: "#587aa6",
    light: "#7488a3",
    use: "edge of a field or a switch: 3:1 or more on every ground",
  },

  text: { dark: "#eaf6ff", light: "#0c1f38", use: "everything one reads" },
  "text-2": { dark: "#adc4e0", light: "#3c5472", use: "second lines, icons" },
  "text-3": {
    dark: "#8da7c9",
    light: "#506885",
    use: "the quietest text there is; still 4.5:1 or more",
  },

  accent: { dark: "#62e3ff", light: "#076a93", use: "as text, icon, line, focus" },
  "accent-fill": { dark: "#62e3ff", light: "#0a79a6", use: "the one filled button of a view" },
  "accent-fill-hi": { dark: "#8eebff", light: "#0b6f98", use: "its hover" },
  "accent-ink": { dark: "#03131f", light: "#ffffff", use: "on the filled button" },
  "accent-soft": {
    dark: "rgb(98 227 255 / 13%)",
    light: "rgb(9 132 168 / 12%)",
    use: "chosen card, step numbers",
  },
  quiet: {
    dark: "rgb(118 172 255 / 17%)",
    light: "rgb(30 90 160 / 11%)",
    use: "normal buttons, the page one is on",
  },
  "quiet-hi": {
    dark: "rgb(118 172 255 / 28%)",
    light: "rgb(30 90 160 / 19%)",
    use: "their hover, empty part of a bar",
  },

  hers: { dark: "#ff9bcb", light: "#ad2f6c", use: "waves, words that are hers" },
  "hers-fill": { dark: "#ff8ac2", light: "#c2417f", use: "round button while listening" },
  "hers-ink": { dark: "#2b0618", light: "#ffffff", use: "on it" },
  "hers-soft": {
    dark: "rgb(255 138 194 / 15%)",
    light: "rgb(230 80 150 / 12%)",
    use: "listening foot",
  },

  ok: { dark: "#6cf5c2", light: "#0a6e4c", use: "done, can be undone" },
  "ok-dot": { dark: "#6cf5c2", light: "#0f9a6c", use: "its dot" },
  "ok-soft": { dark: "rgb(108 245 194 / 13%)", light: "rgb(16 160 110 / 13%)", use: "its tag" },
  warn: { dark: "#ffc873", light: "#7d4c00", use: "her question, care" },
  "warn-dot": { dark: "#ffc266", light: "#c47600", use: "its dot" },
  "warn-soft": {
    dark: "rgb(255 194 102 / 14%)",
    light: "rgb(240 165 40 / 20%)",
    use: "Answer button, count",
  },
  danger: { dark: "#ff9384", light: "#b0281a", use: "loss, errors" },
  "danger-soft": { dark: "rgb(255 110 90 / 16%)", light: "rgb(215 60 40 / 11%)", use: "final yes" },

  lift: {
    dark: "0 16px 40px rgb(0 6 18 / 50%), 0 2px 8px rgb(0 6 18 / 35%)",
    light: "0 16px 40px rgb(24 56 100 / 20%), 0 2px 8px rgb(24 56 100 / 12%)",
    use: "sheet, balloon",
  },
  "lift-small": {
    dark: "0 4px 14px rgb(0 6 18 / 42%)",
    light: "0 3px 12px rgb(24 56 100 / 15%)",
    use: "status plate, round companion buttons",
  },

  "mood-calm": { dark: "98 227 255", light: "10 140 180", use: "her light: neutral, sleepy" },
  "mood-warm": { dark: "255 138 194", light: "206 74 138", use: "happy, excited, listening" },
  "mood-think": { dark: "127 176 255", light: "58 112 205", use: "thinking" },
  "mood-low": { dark: "154 168 222", light: "100 116 178", use: "worried, sad, out of reach" },
  "ring-a": { dark: "78%", light: "72%", use: "strength of her ring" },
  "glow-a": { dark: "30%", light: "26%", use: "of the glow around it" },
  "aura-a": { dark: "13%", light: "18%", use: "of the light behind her" },
  "disc-hi": { dark: "#27548a", light: "#86bfe4", use: "behind her small portrait" },
  "disc-lo": { dark: "#10233f", light: "#3f7fae", use: "its edge" },
  "ring-core": {
    dark: "rgb(7 18 37 / 42%)",
    light: "rgb(255 255 255 / 50%)",
    use: "keeps her ring readable on any desktop picture",
  },
  stars: {
    dark: STARS,
    light: "linear-gradient(transparent, transparent)",
    use: "first talk, her page",
  },
} as const satisfies Record<string, ThemedToken>;

export type ThemedTokenName = keyof typeof THEMED_TOKENS;

/**
 * The same in dark and light. Spaces are px, so that they do not grow with the text; type is
 * rem, so that it follows the text size of the phone, the system or the setting.
 */
const SHARED_TOKENS = {
  mood: "var(--mood-calm)",
  "r-s": "8px",
  "r-m": "12px",
  "r-l": "16px",
  "r-xl": "20px",
  "r-2xl": "28px",
  "r-full": "999px",
  "s-1": "4px",
  "s-2": "8px",
  "s-3": "12px",
  "s-4": "16px",
  "s-5": "20px",
  "s-6": "24px",
  "s-8": "32px",
  "s-10": "40px",
  "lh-tight": "1.25",
  "lh-body": "1.5",
  fast: "120ms",
  calm: "260ms",
  ease: "cubic-bezier(0.2, 0.8, 0.2, 1)",
} as const satisfies Record<string, string>;

/** Type in px at the normal text size. 13 is the smallest size there is. */
export const TYPE_SIZES = {
  phone: { meta: 13, small: 14, body: 16, title: 20, page: 24 },
  desktop: { meta: 13, small: 13, body: 15, title: 18, page: 26 },
} as const;

export type DesignPlatform = keyof typeof TYPE_SIZES;

const PLATFORM_TOKENS = {
  phone: {
    "font-body":
      'ui-rounded, "SF Pro Rounded", system-ui, -apple-system, Roboto, "Noto Sans", sans-serif',
    "font-display": "var(--font-body)",
    "font-code": 'ui-monospace, "JetBrains Mono", "Roboto Mono", "DejaVu Sans Mono", monospace',
    "w-body": "400",
    "w-strong": "600",
    "w-title": "700",
    "r-btn": "var(--r-l)",
    tap: "48px",
  },
  desktop: {
    "font-body": '"M PLUS Rounded 1c", "Noto Sans CJK JP", "Noto Sans", system-ui, sans-serif',
    "font-display": '"Chakra Petch", "M PLUS Rounded 1c", "Noto Sans", system-ui, sans-serif',
    "font-code": '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", ui-monospace, monospace',
    "w-body": "500",
    "w-strong": "700",
    "w-title": "600",
    "r-btn": "var(--r-m)",
    tap: "36px",
  },
} as const satisfies Record<DesignPlatform, Record<string, string>>;

/** Her mood colours her ring, her light and the lit corners of her panel. Never a button. */
const MOOD_RULES = [
  [["happy", "excited", "smug", "surprised", "listening"], "mood-warm"],
  [["thinking"], "mood-think"],
  [["worried", "sad"], "mood-low"],
] as const satisfies readonly (readonly [readonly string[], ThemedTokenName])[];

/** The desktop's earlier names, for rules not rewritten yet. New rules use the names above. */
const DESKTOP_ALIASES = {
  void: "var(--bg)",
  "void-glass": "var(--glass)",
  hull: "var(--surface)",
  "hull-hi": "var(--surface-2)",
  "hull-line": "var(--line)",
  edge: "var(--line-strong)",
  "edge-strong": "var(--accent)",
  starlight: "var(--text)",
  nebula: "var(--text-2)",
  "nebula-dim": "var(--text-3)",
  holo: "var(--accent)",
  "holo-hi": "var(--accent-fill-hi)",
  "holo-ink": "var(--accent-ink)",
  "holo-soft": "var(--accent-soft)",
  aurora: "var(--hers)",
  "aurora-soft": "var(--hers-soft)",
  beacon: "var(--warn)",
  "beacon-soft": "var(--warn-soft)",
  flare: "var(--danger)",
  "flare-soft": "var(--danger-soft)",
  signal: "var(--ok)",
  "signal-soft": "var(--ok-soft)",
  glow: "0 0 16px rgb(var(--mood) / var(--glow-a))",
  starfield: "var(--stars)",
  "ease-out": "var(--ease)",
  paper: "var(--surface)",
  ink: "var(--text)",
  "ink-soft": "var(--text-2)",
  lemon: "var(--warn-soft)",
  blush: "var(--hers-soft)",
  sky: "var(--accent-soft)",
  outline: "1px solid var(--line-strong)",
  drop: "var(--lift-small)",
} as const satisfies Record<string, string>;

/** The text sizes the desktop offers, in percent of the normal one. */
export const TEXT_SIZES = [100, 115, 130, 150] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

export type Theme = "dark" | "light";

function declarations(values: Readonly<Record<string, string>>): string[] {
  return Object.entries(values).map(([name, value]) => `--${name}: ${value};`);
}

function themed(theme: Theme): string[] {
  return Object.entries(THEMED_TOKENS).map(([name, token]) => `--${name}: ${token[theme]};`);
}

function typeSizes(platform: DesignPlatform): string[] {
  return Object.entries(TYPE_SIZES[platform]).map(([name, px]) => `--t-${name}: ${px / 16}rem;`);
}

function rule(selector: string, lines: readonly string[]): string {
  return `${selector} {\n${lines.map((line) => `  ${line}`).join("\n")}\n}`;
}

/**
 * The tokens as a stylesheet. Dark is the base; light follows the system, and `data-theme` on
 * `<html>` decides instead. Only the desktop has the earlier names and its own text size.
 */
export function designTokensCss(platform: DesignPlatform): string {
  const light = ["color-scheme: light;", ...themed("light")];
  const rules = [
    rule(":root", [
      "color-scheme: dark;",
      ...themed("dark"),
      ...declarations(SHARED_TOKENS),
      ...typeSizes(platform),
      ...declarations(PLATFORM_TOKENS[platform]),
      ...(platform === "desktop" ? declarations(DESKTOP_ALIASES) : []),
    ]),
    `@media (prefers-color-scheme: light) {\n${rule(':root:not([data-theme="dark"])', light)}\n}`,
    rule(':root[data-theme="light"]', light),
    ...MOOD_RULES.map(([moods, token]) =>
      rule(
        [
          ...moods.map((mood) => `[data-mood="${mood}"]`),
          ...(token === "mood-low" ? ['[data-link="lost"]'] : []),
        ].join(",\n"),
        [`--mood: var(--${token});`],
      ),
    ),
    ...(platform === "desktop"
      ? TEXT_SIZES.filter((size) => size !== 100).map((size) =>
          rule(`:root[data-text="${size}"]`, [`font-size: ${size}%;`]),
        )
      : []),
  ];
  return `${rules.join("\n")}\n`;
}
