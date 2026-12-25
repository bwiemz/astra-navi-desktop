import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  designTokensCss,
  THEMED_TOKENS,
  type Theme,
  type ThemedTokenName,
} from "../src/shared/designTokens.ts";

/**
 * Writes the design tokens where a language other than TypeScript needs them. The values are
 * changed in `src/shared/designTokens.ts` only.
 *
 *   node scripts/design-tokens.ts            writes src/renderer/src/tokens.css
 *   node scripts/design-tokens.ts --check    fails when that file is out of date
 *   node scripts/design-tokens.ts --print android-light|android-dark|wear|apple|phone-css
 */

const DESKTOP_CSS = fileURLToPath(new URL("../src/renderer/src/tokens.css", import.meta.url));

/** The desktop's file: `designTokensCss` under a line that says where to change it. */
export function desktopTokensFile(): string {
  return `/* Written by scripts/design-tokens.ts from src/shared/designTokens.ts. Change it there. */\n${designTokensCss("desktop")}`;
}

/** The colour names of the Android phone app, and the token each one takes its value from. */
export const ANDROID_COLOURS = {
  page: "bg",
  card: "surface",
  field: "field",
  field_line: "field-line",
  text: "text",
  soft: "text-2",
  quietest: "text-3",
  sky: "accent-fill",
  sky_text: "accent",
  on_sky: "accent-ink",
  quiet_button: "quiet",
  blush: "hers-fill",
  sun: "warn",
  danger: "danger",
  ok: "ok",
  top: "bg",
  top_text: "text",
  ink: "text",
  paper: "surface",
} as const satisfies Record<string, ThemedTokenName>;

/** The watch app's names. A watch is always dark, on black. */
export const WEAR_COLOURS = {
  watch_card: "surface",
  watch_sky: "accent-fill",
  watch_blush: "hers-fill",
  watch_sun: "warn",
  watch_text: "text",
  watch_soft: "text-2",
} as const satisfies Record<string, ThemedTokenName>;

/** The names of the iPhone, iPad and Apple Watch apps. */
export const APPLE_COLOURS = {
  astraPage: "bg",
  astraCard: "surface",
  astraField: "field",
  astraEdge: "field-line",
  astraText: "text",
  astraSoft: "text-2",
  astraAccent: "accent",
  astraFill: "accent-fill",
  astraOnFill: "accent-ink",
  astraHers: "hers-fill",
  astraAsk: "warn",
  astraDanger: "danger",
  astraOK: "ok",
} as const satisfies Record<string, ThemedTokenName>;

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** Reads the two ways a colour is written here: `#rrggbb` and `rgb(r g b / a%)`. */
export function parseTokenColour(value: string): Rgba {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(value);
  if (hex) {
    const [r, g, b] = hex.slice(1).map((pair) => Number.parseInt(pair, 16));
    return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: 1 };
  }
  const rgb = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)%\)$/.exec(value);
  if (!rgb) throw new Error(`Not a colour of the design tokens: ${value}`);
  const [r, g, b, a] = rgb.slice(1).map(Number);
  return { r: r ?? 0, g: g ?? 0, b: b ?? 0, a: (a ?? 0) / 100 };
}

function hexBytes(...bytes: readonly number[]): string {
  return bytes
    .map((byte) => Math.round(byte).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

/** `#RRGGBB`, or `#AARRGGBB` for a see-through colour, as Android writes them. */
function androidColour(token: ThemedTokenName, theme: Theme): string {
  const { r, g, b, a } = parseTokenColour(THEMED_TOKENS[token][theme]);
  return `#${a === 1 ? hexBytes(r, g, b) : hexBytes(a * 255, r, g, b)}`;
}

function androidResources(rows: readonly (readonly [string, string])[]): string {
  const lines = rows.map(([name, value]) => `    <color name="${name}">${value}</color>`);
  return `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${lines.join("\n")}\n</resources>\n`;
}

/** `res/values/colors.xml` (light) and `res/values-night/colors.xml` (dark) of the phone app. */
export function androidColoursXml(theme: Theme): string {
  return androidResources(
    Object.entries(ANDROID_COLOURS).map(([name, token]) => [name, androidColour(token, theme)]),
  );
}

export function wearColoursXml(): string {
  return androidResources([
    ["watch_bg", "#000000"],
    ...Object.entries(WEAR_COLOURS).map(
      ([name, token]) => [name, androidColour(token, "dark")] as const,
    ),
  ]);
}

/** A Swift file with every colour in both schemes; watchOS, which has only dark, takes the second. */
export function appleColoursSwift(): string {
  const hex = (token: ThemedTokenName, theme: Theme): string => {
    const { r, g, b } = parseTokenColour(THEMED_TOKENS[token][theme]);
    return `0x${hexBytes(r, g, b)}`;
  };
  const width = Math.max(...Object.keys(APPLE_COLOURS).map((name) => name.length));
  const lines = Object.entries(APPLE_COLOURS).map(
    ([name, token]) =>
      `    static let ${name.padEnd(width)} = astra(${hex(token, "light")}, ${hex(token, "dark")})`,
  );
  return `import SwiftUI

extension Color {
    static func astra(_ light: UInt32, _ dark: UInt32) -> Color {
        #if os(watchOS)
        return Color(astraRGB: dark)
        #else
        return Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(astraRGB: dark) : UIColor(astraRGB: light) })
        #endif
    }

    init(astraRGB rgb: UInt32) {
        self.init(
            .sRGB,
            red: Double((rgb >> 16) & 0xFF) / 255,
            green: Double((rgb >> 8) & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255
        )
    }

${lines.join("\n")}
}

#if !os(watchOS)
private extension UIColor {
    convenience init(astraRGB rgb: UInt32) {
        self.init(
            red: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: 1
        )
    }
}
#endif
`;
}

const PRINTS: Readonly<Record<string, () => string>> = {
  "android-light": () => androidColoursXml("light"),
  "android-dark": () => androidColoursXml("dark"),
  wear: wearColoursXml,
  apple: appleColoursSwift,
  "phone-css": () => designTokensCss("phone"),
};

async function main(args: readonly string[]): Promise<number> {
  if (args[0] === "--print") {
    const print = PRINTS[args[1] ?? ""];
    if (!print) {
      console.error(`--print takes one of: ${Object.keys(PRINTS).join(", ")}`);
      return 1;
    }
    process.stdout.write(print());
    return 0;
  }
  if (args[0] === "--check") {
    const upToDate = (await readFile(DESKTOP_CSS, "utf8").catch(() => "")) === desktopTokensFile();
    if (!upToDate) console.error("tokens.css is out of date: run node scripts/design-tokens.ts");
    return upToDate ? 0 : 1;
  }
  await writeFile(DESKTOP_CSS, desktopTokensFile());
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
