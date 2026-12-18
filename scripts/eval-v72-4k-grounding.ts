#!/usr/bin/env npx tsx
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import sharp from "sharp";
import {
  buildLlamaServerEnv,
  buildLlamaVisionServerArgs,
  MAX_IMAGE_EDGE_PX,
  NATIVE_DPI_CROP_EDGE_PX,
  normalizeImageForVision,
} from "../src/core/visionSidecar.ts";
import {
  HybridVisualGrounder,
  transformLogicalToPhysicalCoordinate,
  transformPhysicalToLogicalCoordinate,
  type MonitorGeometry,
} from "../src/core/visualGrounder.ts";

/**
 * Phase v7.2 Track 1 Live RTX PRO 4500 4K Native-DPI Grounding Proof (`BENCHMARKS.md §42`).
 *
 * Head-to-head real CUDA `llama-server` vision benchmark on 16 realistic 4K (`3840x2160`)
 * high-density desktop screenshots with `22x22 px` small toolbar icons across:
 *   - IDE (VS Code-style editor + debug/git/terminal toolbars)
 *   - Browser DevTools (address bar, tabs, inspector/network/console micro-icons)
 *   - Blender 3D Viewport / Outliner (viewport overlays, render/camera/modifier micro-icons)
 *   - Linux OS Desktop Panel & System Tray (workspace/audio/network/battery/lock micro-icons)
 *
 * Compares:
 *   1. Single-pass `<= 1280px` downscaled grounding (`twoPassNativeDpi: false`)
 *   2. 2-pass coarse-to-fine 1:1 native-DPI crop (`twoPassNativeDpi: true`, `512x512` crop)
 * Plus verifies `0` HiDPI coordinate-drift errors across `1.0x / 1.25x / 1.5x / 1.75x / 2.0x`.
 */

const WIDTH_4K = 3840;
const HEIGHT_4K = 2160;
const ICON_SIZE = 24;
const ICON_GAP = 6;
const OUT_DIR = "/tmp/v7-2-gpu-eval";
const OUT_JSON = join(OUT_DIR, "v72-grounding-proof.json");

interface SmallIconItem {
  readonly code: string;
  readonly label: string;
  readonly fill: string;
  readonly accent: string;
  readonly glyph: "square" | "circle" | "triangle" | "diamond" | "plus" | "bars" | "ring";
}

interface BenchmarkSceneCase {
  readonly id: string;
  readonly domain: "ide" | "browser" | "blender" | "os_toolbar";
  readonly windowTitle: string;
  readonly panelHeading: string;
  readonly toolbarX: number;
  readonly toolbarY: number;
  readonly icons: readonly SmallIconItem[];
  readonly targetIndex: number;
  readonly targetPrompt: string;
  readonly targetBbox: readonly [number, number, number, number]; // [x0, y0, x1, y1]
  readonly targetCenter: readonly [number, number];
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderMicroGlyph(
  x: number,
  y: number,
  size: number,
  glyph: SmallIconItem["glyph"],
  accent: string,
  code: string,
): string {
  const cx = x + size / 2;
  const cy = y + size / 2;
  const shape = (() => {
    switch (glyph) {
      case "circle":
        return `<circle cx="${cx}" cy="${y + 7}" r="3.5" fill="${accent}"/>`;
      case "triangle":
        return `<polygon points="${cx},${y + 3} ${cx + 4},${y + 10} ${cx - 4},${y + 10}" fill="${accent}"/>`;
      case "diamond":
        return `<polygon points="${cx},${y + 3} ${cx + 4},${y + 7} ${cx},${y + 11} ${cx - 4},${y + 7}" fill="${accent}"/>`;
      case "plus":
        return `<path d="M${cx - 3.5} ${y + 7}H${cx + 3.5}M${cx} ${y + 3.5}V${y + 10.5}" stroke="${accent}" stroke-width="1.8"/>`;
      case "bars":
        return `<path d="M${cx - 4} ${y + 4.5}H${cx + 4}M${cx - 4} ${y + 7}H${cx + 4}M${cx - 4} ${y + 9.5}H${cx + 4}" stroke="${accent}" stroke-width="1.4"/>`;
      case "ring":
        return `<circle cx="${cx}" cy="${y + 7}" r="3.5" fill="none" stroke="${accent}" stroke-width="1.6"/>`;
      case "square":
      default:
        return `<rect x="${cx - 3.5}" y="${y + 3.5}" width="7" height="7" fill="${accent}"/>`;
    }
  })();

  return [
    shape,
    `<text x="${cx}" y="${cy + 9}" text-anchor="middle" font-family="DejaVu Sans, sans-serif" font-size="9" font-weight="700" fill="#f8fafc">${escapeXml(code)}</text>`,
  ].join("");
}

function buildSceneCases(): BenchmarkSceneCase[] {
  const palette: readonly SmallIconItem[] = [
    { code: "RN", label: "Run", fill: "#1e293b", accent: "#22c55e", glyph: "triangle" },
    { code: "DB", label: "Debug", fill: "#1e293b", accent: "#f97316", glyph: "circle" },
    { code: "BP", label: "Breakpoint", fill: "#1e293b", accent: "#ef4444", glyph: "diamond" },
    { code: "ST", label: "Step", fill: "#1e293b", accent: "#38bdf8", glyph: "plus" },
    { code: "RF", label: "Refactor", fill: "#1e293b", accent: "#a855f7", glyph: "bars" },
    { code: "GT", label: "Git Sync", fill: "#1e293b", accent: "#eab308", glyph: "ring" },
    { code: "TM", label: "Terminal", fill: "#1e293b", accent: "#14b8a6", glyph: "square" },
  ];

  const specs: {
    id: string;
    domain: BenchmarkSceneCase["domain"];
    windowTitle: string;
    panelHeading: string;
    toolbarX: number;
    toolbarY: number;
    targetIndex: number;
    icons: readonly SmallIconItem[];
  }[] = [
    // 4 IDE cases
    {
      id: "ide-debug-bp",
      domain: "ide",
      windowTitle: "VS Code — actionTransaction.ts",
      panelHeading: "DEBUG TOOLBAR",
      toolbarX: 2940,
      toolbarY: 164,
      targetIndex: 2,
      icons: palette,
    },
    {
      id: "ide-git-sync",
      domain: "ide",
      windowTitle: "VS Code — visualGrounder.ts",
      panelHeading: "SOURCE CONTROL",
      toolbarX: 410,
      toolbarY: 1420,
      targetIndex: 5,
      icons: palette,
    },
    {
      id: "ide-terminal-split",
      domain: "ide",
      windowTitle: "VS Code — linux-hands-native",
      panelHeading: "TERMINAL TOOLS",
      toolbarX: 3260,
      toolbarY: 1710,
      targetIndex: 6,
      icons: palette,
    },
    {
      id: "ide-refactor-icon",
      domain: "ide",
      windowTitle: "VS Code — coactRouter.ts",
      panelHeading: "EDITOR ACTIONS",
      toolbarX: 1840,
      toolbarY: 220,
      targetIndex: 4,
      icons: palette,
    },
    // 4 Browser DevTools cases
    {
      id: "browser-network-cap",
      domain: "browser",
      windowTitle: "Chromium — DevTools Inspector",
      panelHeading: "DEVTOOLS BAR",
      toolbarX: 2620,
      toolbarY: 1210,
      targetIndex: 1,
      icons: [
        { code: "EL", label: "Elements", fill: "#1e293b", accent: "#38bdf8", glyph: "square" },
        { code: "NW", label: "Network", fill: "#1e293b", accent: "#f97316", glyph: "circle" },
        { code: "CS", label: "Console", fill: "#1e293b", accent: "#22c55e", glyph: "triangle" },
        { code: "PF", label: "Profiler", fill: "#1e293b", accent: "#a855f7", glyph: "diamond" },
        { code: "MM", label: "Memory", fill: "#1e293b", accent: "#eab308", glyph: "plus" },
        { code: "AU", label: "Audit", fill: "#1e293b", accent: "#ef4444", glyph: "ring" },
        { code: "ST", label: "Storage", fill: "#1e293b", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "browser-profiler-btn",
      domain: "browser",
      windowTitle: "Chromium — Performance Trace",
      panelHeading: "TRACE CONTROLS",
      toolbarX: 780,
      toolbarY: 320,
      targetIndex: 3,
      icons: [
        { code: "EL", label: "Elements", fill: "#1e293b", accent: "#38bdf8", glyph: "square" },
        { code: "NW", label: "Network", fill: "#1e293b", accent: "#f97316", glyph: "circle" },
        { code: "CS", label: "Console", fill: "#1e293b", accent: "#22c55e", glyph: "triangle" },
        { code: "PF", label: "Profiler", fill: "#1e293b", accent: "#a855f7", glyph: "diamond" },
        { code: "MM", label: "Memory", fill: "#1e293b", accent: "#eab308", glyph: "plus" },
        { code: "AU", label: "Audit", fill: "#1e293b", accent: "#ef4444", glyph: "ring" },
        { code: "ST", label: "Storage", fill: "#1e293b", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "browser-storage-clear",
      domain: "browser",
      windowTitle: "Chromium — Application Panel",
      panelHeading: "APPLICATION BAR",
      toolbarX: 3180,
      toolbarY: 640,
      targetIndex: 6,
      icons: [
        { code: "EL", label: "Elements", fill: "#1e293b", accent: "#38bdf8", glyph: "square" },
        { code: "NW", label: "Network", fill: "#1e293b", accent: "#f97316", glyph: "circle" },
        { code: "CS", label: "Console", fill: "#1e293b", accent: "#22c55e", glyph: "triangle" },
        { code: "PF", label: "Profiler", fill: "#1e293b", accent: "#a855f7", glyph: "diamond" },
        { code: "MM", label: "Memory", fill: "#1e293b", accent: "#eab308", glyph: "plus" },
        { code: "AU", label: "Audit", fill: "#1e293b", accent: "#ef4444", glyph: "ring" },
        { code: "ST", label: "Storage", fill: "#1e293b", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "browser-audit-check",
      domain: "browser",
      windowTitle: "Chromium — Lighthouse Panel",
      panelHeading: "AUDIT TOOLS",
      toolbarX: 1320,
      toolbarY: 1680,
      targetIndex: 5,
      icons: [
        { code: "EL", label: "Elements", fill: "#1e293b", accent: "#38bdf8", glyph: "square" },
        { code: "NW", label: "Network", fill: "#1e293b", accent: "#f97316", glyph: "circle" },
        { code: "CS", label: "Console", fill: "#1e293b", accent: "#22c55e", glyph: "triangle" },
        { code: "PF", label: "Profiler", fill: "#1e293b", accent: "#a855f7", glyph: "diamond" },
        { code: "MM", label: "Memory", fill: "#1e293b", accent: "#eab308", glyph: "plus" },
        { code: "AU", label: "Audit", fill: "#1e293b", accent: "#ef4444", glyph: "ring" },
        { code: "ST", label: "Storage", fill: "#1e293b", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    // 4 Blender 3D Viewport / Outliner cases
    {
      id: "blender-wireframe-btn",
      domain: "blender",
      windowTitle: "Blender 5.3 — Scene Viewport",
      panelHeading: "VIEWPORT SHADING",
      toolbarX: 3060,
      toolbarY: 190,
      targetIndex: 2,
      icons: [
        { code: "SL", label: "Solid", fill: "#27272a", accent: "#38bdf8", glyph: "circle" },
        { code: "MT", label: "Material", fill: "#27272a", accent: "#22c55e", glyph: "square" },
        { code: "WF", label: "Wireframe", fill: "#27272a", accent: "#f97316", glyph: "diamond" },
        { code: "RD", label: "Render", fill: "#27272a", accent: "#ef4444", glyph: "ring" },
        { code: "CM", label: "Camera", fill: "#27272a", accent: "#eab308", glyph: "triangle" },
        { code: "LT", label: "Lights", fill: "#27272a", accent: "#a855f7", glyph: "plus" },
        { code: "OV", label: "Overlays", fill: "#27272a", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "blender-camera-lock",
      domain: "blender",
      windowTitle: "Blender 5.3 — Camera Rig",
      panelHeading: "RIG OVERLAYS",
      toolbarX: 520,
      toolbarY: 880,
      targetIndex: 4,
      icons: [
        { code: "SL", label: "Solid", fill: "#27272a", accent: "#38bdf8", glyph: "circle" },
        { code: "MT", label: "Material", fill: "#27272a", accent: "#22c55e", glyph: "square" },
        { code: "WF", label: "Wireframe", fill: "#27272a", accent: "#f97316", glyph: "diamond" },
        { code: "RD", label: "Render", fill: "#27272a", accent: "#ef4444", glyph: "ring" },
        { code: "CM", label: "Camera", fill: "#27272a", accent: "#eab308", glyph: "triangle" },
        { code: "LT", label: "Lights", fill: "#27272a", accent: "#a855f7", glyph: "plus" },
        { code: "OV", label: "Overlays", fill: "#27272a", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "blender-lights-toggle",
      domain: "blender",
      windowTitle: "Blender 5.3 — Outliner",
      panelHeading: "OUTLINER FILTER",
      toolbarX: 3320,
      toolbarY: 1120,
      targetIndex: 5,
      icons: [
        { code: "SL", label: "Solid", fill: "#27272a", accent: "#38bdf8", glyph: "circle" },
        { code: "MT", label: "Material", fill: "#27272a", accent: "#22c55e", glyph: "square" },
        { code: "WF", label: "Wireframe", fill: "#27272a", accent: "#f97316", glyph: "diamond" },
        { code: "RD", label: "Render", fill: "#27272a", accent: "#ef4444", glyph: "ring" },
        { code: "CM", label: "Camera", fill: "#27272a", accent: "#eab308", glyph: "triangle" },
        { code: "LT", label: "Lights", fill: "#27272a", accent: "#a855f7", glyph: "plus" },
        { code: "OV", label: "Overlays", fill: "#27272a", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    {
      id: "blender-render-pass",
      domain: "blender",
      windowTitle: "Blender 5.3 — Compositor",
      panelHeading: "COMPOSITOR BAR",
      toolbarX: 1620,
      toolbarY: 1840,
      targetIndex: 3,
      icons: [
        { code: "SL", label: "Solid", fill: "#27272a", accent: "#38bdf8", glyph: "circle" },
        { code: "MT", label: "Material", fill: "#27272a", accent: "#22c55e", glyph: "square" },
        { code: "WF", label: "Wireframe", fill: "#27272a", accent: "#f97316", glyph: "diamond" },
        { code: "RD", label: "Render", fill: "#27272a", accent: "#ef4444", glyph: "ring" },
        { code: "CM", label: "Camera", fill: "#27272a", accent: "#eab308", glyph: "triangle" },
        { code: "LT", label: "Lights", fill: "#27272a", accent: "#a855f7", glyph: "plus" },
        { code: "OV", label: "Overlays", fill: "#27272a", accent: "#14b8a6", glyph: "bars" },
      ],
    },
    // 4 OS Toolbar / System Tray cases
    {
      id: "os-tray-audio",
      domain: "os_toolbar",
      windowTitle: "KDE Plasma — System Panel",
      panelHeading: "SYSTEM TRAY",
      toolbarX: 3340,
      toolbarY: 2058,
      targetIndex: 1,
      icons: [
        { code: "WF", label: "Wi-Fi", fill: "#0f172a", accent: "#38bdf8", glyph: "ring" },
        { code: "AU", label: "Audio", fill: "#0f172a", accent: "#22c55e", glyph: "triangle" },
        { code: "BT", label: "Bluetooth", fill: "#0f172a", accent: "#60a5fa", glyph: "diamond" },
        { code: "PW", label: "Power", fill: "#0f172a", accent: "#eab308", glyph: "circle" },
        { code: "NT", label: "Notify", fill: "#0f172a", accent: "#f97316", glyph: "bars" },
        { code: "CB", label: "Clipboard", fill: "#0f172a", accent: "#a855f7", glyph: "square" },
        { code: "LK", label: "Lock", fill: "#0f172a", accent: "#ef4444", glyph: "plus" },
      ],
    },
    {
      id: "os-tray-notify",
      domain: "os_toolbar",
      windowTitle: "KDE Plasma — Top Dock",
      panelHeading: "STATUS TRAY",
      toolbarX: 2980,
      toolbarY: 42,
      targetIndex: 4,
      icons: [
        { code: "WF", label: "Wi-Fi", fill: "#0f172a", accent: "#38bdf8", glyph: "ring" },
        { code: "AU", label: "Audio", fill: "#0f172a", accent: "#22c55e", glyph: "triangle" },
        { code: "BT", label: "Bluetooth", fill: "#0f172a", accent: "#60a5fa", glyph: "diamond" },
        { code: "PW", label: "Power", fill: "#0f172a", accent: "#eab308", glyph: "circle" },
        { code: "NT", label: "Notify", fill: "#0f172a", accent: "#f97316", glyph: "bars" },
        { code: "CB", label: "Clipboard", fill: "#0f172a", accent: "#a855f7", glyph: "square" },
        { code: "LK", label: "Lock", fill: "#0f172a", accent: "#ef4444", glyph: "plus" },
      ],
    },
    {
      id: "os-tray-clipboard",
      domain: "os_toolbar",
      windowTitle: "GNOME Shell — Quick Panel",
      panelHeading: "QUICK TRAY",
      toolbarX: 2240,
      toolbarY: 2058,
      targetIndex: 5,
      icons: [
        { code: "WF", label: "Wi-Fi", fill: "#0f172a", accent: "#38bdf8", glyph: "ring" },
        { code: "AU", label: "Audio", fill: "#0f172a", accent: "#22c55e", glyph: "triangle" },
        { code: "BT", label: "Bluetooth", fill: "#0f172a", accent: "#60a5fa", glyph: "diamond" },
        { code: "PW", label: "Power", fill: "#0f172a", accent: "#eab308", glyph: "circle" },
        { code: "NT", label: "Notify", fill: "#0f172a", accent: "#f97316", glyph: "bars" },
        { code: "CB", label: "Clipboard", fill: "#0f172a", accent: "#a855f7", glyph: "square" },
        { code: "LK", label: "Lock", fill: "#0f172a", accent: "#ef4444", glyph: "plus" },
      ],
    },
    {
      id: "os-tray-power",
      domain: "os_toolbar",
      windowTitle: "KDE Plasma — Control Strip",
      panelHeading: "POWER TRAY",
      toolbarX: 620,
      toolbarY: 2058,
      targetIndex: 3,
      icons: [
        { code: "WF", label: "Wi-Fi", fill: "#0f172a", accent: "#38bdf8", glyph: "ring" },
        { code: "AU", label: "Audio", fill: "#0f172a", accent: "#22c55e", glyph: "triangle" },
        { code: "BT", label: "Bluetooth", fill: "#0f172a", accent: "#60a5fa", glyph: "diamond" },
        { code: "PW", label: "Power", fill: "#0f172a", accent: "#eab308", glyph: "circle" },
        { code: "NT", label: "Notify", fill: "#0f172a", accent: "#f97316", glyph: "bars" },
        { code: "CB", label: "Clipboard", fill: "#0f172a", accent: "#a855f7", glyph: "square" },
        { code: "LK", label: "Lock", fill: "#0f172a", accent: "#ef4444", glyph: "plus" },
      ],
    },
  ];

  return specs.map((spec) => {
    const icon = spec.icons[spec.targetIndex];
    if (!icon) throw new Error(`Missing target icon at index ${spec.targetIndex} for ${spec.id}`);
    const iconX = spec.toolbarX + 16 + spec.targetIndex * (ICON_SIZE + ICON_GAP);
    const iconY = spec.toolbarY + 34;
    const x0 = iconX;
    const y0 = iconY;
    const x1 = iconX + ICON_SIZE;
    const y1 = iconY + ICON_SIZE;
    return {
      ...spec,
      targetPrompt: `the small "${icon.code}" (${icon.label}) icon button inside the "${spec.panelHeading}" strip`,
      targetBbox: [x0, y0, x1, y1] as const,
      targetCenter: [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)] as const,
    };
  });
}

async function render4kScenePng(scene: BenchmarkSceneCase): Promise<Buffer> {
  const stripWidth = 32 + scene.icons.length * (ICON_SIZE + ICON_GAP);
  const stripHeight = 72;

  // Domain-specific realistic high-density desktop chrome background
  const bgColor =
    scene.domain === "ide"
      ? "#0f172a"
      : scene.domain === "browser"
        ? "#111827"
        : scene.domain === "blender"
          ? "#18181b"
          : "#090d16";

  const distractorPanels = [
    `<rect x="0" y="0" width="${WIDTH_4K}" height="38" fill="#1e293b"/>`,
    `<text x="24" y="25" font-family="DejaVu Sans, sans-serif" font-size="16" fill="#cbd5e1">${escapeXml(scene.windowTitle)}</text>`,
    `<rect x="0" y="38" width="260" height="${HEIGHT_4K - 38}" fill="#131c31" stroke="#334155" stroke-width="1"/>`,
    `<rect x="260" y="38" width="${WIDTH_4K - 260}" height="1060" fill="${bgColor}" stroke="#1e293b" stroke-width="1"/>`,
    `<rect x="260" y="1098" width="${WIDTH_4K - 260}" height="${HEIGHT_4K - 1098}" fill="#0c1322" stroke="#334155" stroke-width="1"/>`,
    // Realistic dense text / grid lines in background
    ...Array.from({ length: 18 }, (_, i) => {
      const y = 90 + i * 52;
      return `<rect x="300" y="${y}" width="${680 + ((i * 197) % 900)}" height="12" rx="3" fill="#1e293b" opacity="0.7"/>`;
    }),
    ...Array.from({ length: 12 }, (_, i) => {
      const y = 1140 + i * 68;
      return `<rect x="300" y="${y}" width="${900 + ((i * 251) % 1400)}" height="10" rx="2" fill="#1e293b" opacity="0.55"/>`;
    }),
  ];

  const iconMarkup = scene.icons
    .map((item, idx) => {
      const ix = scene.toolbarX + 16 + idx * (ICON_SIZE + ICON_GAP);
      const iy = scene.toolbarY + 34;
      return [
        `<rect x="${ix}" y="${iy}" width="${ICON_SIZE}" height="${ICON_SIZE}" rx="4" fill="${item.fill}" stroke="#475569" stroke-width="1.2"/>`,
        renderMicroGlyph(ix, iy, ICON_SIZE, item.glyph, item.accent, item.code),
      ].join("");
    })
    .join("");

  const toolbarMarkup = [
    `<rect x="${scene.toolbarX}" y="${scene.toolbarY}" width="${stripWidth}" height="${stripHeight}" rx="8" fill="#0b1220" stroke="#64748b" stroke-width="2"/>`,
    `<text x="${scene.toolbarX + 16}" y="${scene.toolbarY + 22}" font-family="DejaVu Sans, sans-serif" font-size="14" font-weight="700" fill="#e2e8f0">${escapeXml(scene.panelHeading)}</text>`,
    iconMarkup,
  ].join("");

  const svg = `<svg width="${WIDTH_4K}" height="${HEIGHT_4K}" xmlns="http://www.w3.org/2000/svg">
    <rect width="${WIDTH_4K}" height="${HEIGHT_4K}" fill="${bgColor}"/>
    ${distractorPanels.join("\n")}
    ${toolbarMarkup}
  </svg>`;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForHealth(baseUrl: string, apiKey: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: "error",
      });
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for llama-server /health`);
}

function queryGpuInfo(): { name: string; totalMiB: number; freeMiB: number; pstate: string } {
  try {
    const out = execFileSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.free,pstate", "--format=csv,noheader,nounits"],
      { encoding: "utf8" },
    ).trim();
    const [name, total, free, pstate] = out.split(",").map((s) => s.trim());
    return {
      name: name ?? "Unknown GPU",
      totalMiB: Number(total ?? 0),
      freeMiB: Number(free ?? 0),
      pstate: pstate ?? "unknown",
    };
  } catch {
    return { name: "Unavailable", totalMiB: 0, freeMiB: 0, pstate: "unknown" };
  }
}

function pointInBbox(x: number, y: number, bbox: readonly [number, number, number, number]): boolean {
  return x >= bbox[0] && x <= bbox[2] && y >= bbox[1] && y <= bbox[3];
}

function euclidean(x1: number, y1: number, x2: number, y2: number): number {
  return Number(Math.hypot(x1 - x2, y1 - y2).toFixed(2));
}

async function main(): Promise<void> {
  const modelsRoot = join(homedir(), ".local", "share", "ai-chan", "models");
  const modelArgIdx = process.argv.indexOf("--model");
  const chosenPreset = modelArgIdx >= 0 ? process.argv[modelArgIdx + 1] : "qwen3.6-35b";

  const candidatePairs =
    chosenPreset === "qwen3.5-2b"
      ? [
          {
            label: "Qwen3.5-2B-Q4_K_M + mmproj-F16",
            modelPath: join(modelsRoot, "Qwen3.5-2B-Q4_K_M.gguf"),
            mmprojPath: join(modelsRoot, "Qwen3.5-2B-mmproj-F16.gguf"),
          },
        ]
      : [
          {
            label: "Qwen3.6-35B-A3B-MTP-UD-Q4_K_M + mmproj-F16",
            modelPath: join(modelsRoot, "Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf"),
            mmprojPath: join(modelsRoot, "Qwen3.6-35B-A3B-MTP-mmproj-F16.gguf"),
          },
          {
            label: "Qwen3.5-2B-Q4_K_M + mmproj-F16",
            modelPath: join(modelsRoot, "Qwen3.5-2B-Q4_K_M.gguf"),
            mmprojPath: join(modelsRoot, "Qwen3.5-2B-mmproj-F16.gguf"),
          },
        ];

  const pair = candidatePairs.find((p) => existsSync(p.modelPath) && existsSync(p.mmprojPath));
  if (!pair) {
    throw new Error(`No cached GGUF + mmproj vision pair found in ${modelsRoot}`);
  }

  const llamaBinary = "/usr/local/lib/ollama/llama-server";
  if (!existsSync(llamaBinary)) {
    throw new Error(`llama-server binary not found at ${llamaBinary}`);
  }

  const gpuBefore = queryGpuInfo();
  const port = await allocateLoopbackPort();
  const apiKey = randomBytes(20).toString("hex");
  const baseUrl = `http://127.0.0.1:${port}`;
  const serverArgs = buildLlamaVisionServerArgs({
    modelPath: pair.modelPath,
    mmprojPath: pair.mmprojPath,
    port,
    apiKey,
    gpuLayers: "99",
    ctxSize: 8192,
    enableMtp: false,
    cpuMoeLayers: null,
  });

  console.log(`[v7.2-gpu-eval] GPU: ${gpuBefore.name} (${gpuBefore.freeMiB}/${gpuBefore.totalMiB} MiB free, ${gpuBefore.pstate})`);
  console.log(`[v7.2-gpu-eval] Launching real CUDA llama-server: ${pair.label} on 127.0.0.1:${port}`);

  let stderrTail = "";
  const child: ChildProcess = spawn(llamaBinary, serverArgs, {
    stdio: ["ignore", "ignore", "pipe"],
    shell: false,
    env: buildLlamaServerEnv(llamaBinary, "99"),
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  try {
    await waitForHealth(baseUrl, apiKey, 120_000);
    const gpuLoaded = queryGpuInfo();
    console.log(
      `[v7.2-gpu-eval] llama-server READY (VRAM used ~${Math.max(0, gpuBefore.freeMiB - gpuLoaded.freeMiB)} MiB, pstate=${gpuLoaded.pstate})`,
    );

    const sidecarAdapter = {
      describeImage: async (
        imagePng: Buffer,
        opts?: { question?: string; prompt?: string; preserveNativeDpi?: boolean; maxEdgePx?: number },
      ): Promise<string | null> => {
        const prepared = await normalizeImageForVision(imagePng, {
          preserveNativeDpi: opts?.preserveNativeDpi === true,
          ...(opts?.maxEdgePx ? { maxEdgePx: opts.maxEdgePx } : {}),
        });
        const dataUrl = `data:image/png;base64,${prepared.toString("base64")}`;
        const promptText =
          opts?.question ?? opts?.prompt ?? 'Return strict JSON {"x": <0..1000>, "y": <0..1000>}.';
        const res = await fetch(`${baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: basename(pair.modelPath),
            messages: [
              {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: dataUrl } },
                  { type: "text", text: promptText },
                ],
              },
            ],
            temperature: 0,
            seed: 42,
            max_tokens: 256,
            stream: false,
            chat_template_kwargs: { enable_thinking: false },
          }),
          redirect: "error",
        });
        if (!res.ok) {
          throw new Error(`llama-server HTTP ${res.status}: ${await res.text()}`);
        }
        const json = (await res.json()) as {
          choices?: { message?: { content?: string } }[];
        };
        return json.choices?.[0]?.message?.content ?? null;
      },
      status: () => ({
        available: true,
        modelPath: pair.modelPath,
        mmprojPath: pair.mmprojPath,
        modelSource: "brain" as const,
      }),
    };

    const grounder = new HybridVisualGrounder({
      visionSidecar: sidecarAdapter,
      preferVisionSidecar: true,
    });

    const cases = buildSceneCases();
    const hidpiScales = [1.0, 1.25, 1.5, 1.75, 2.0] as const;
    let hidpiChecksTotal = 0;
    let hidpiDriftErrors = 0;

    const results: {
      id: string;
      domain: string;
      targetPrompt: string;
      targetBbox: readonly [number, number, number, number];
      targetCenter: readonly [number, number];
      singlePass1280: {
        grounded: boolean;
        x: number | null;
        y: number | null;
        hitBbox: boolean;
        pixelError: number | null;
        latencyMs: number;
      };
      twoPassNativeDpi: {
        grounded: boolean;
        passesUsed: number;
        x: number | null;
        y: number | null;
        pass1X: number | null;
        pass1Y: number | null;
        hitBbox: boolean;
        pixelError: number | null;
        latencyMs: number;
      };
    }[] = [];

    for (const scene of cases) {
      const png4k = await render4kScenePng(scene);
      const a11yMiss = {
        hasMatchingLabeledElement: false,
        labeledInteractiveCount: 0,
        opaqueCanvasDetected: true,
      };

      // 1. Baseline: 1280px single-pass
      const t1 = performance.now();
      const single = await grounder.groundElement({
        imagePng: png4k,
        imageSize: { width: WIDTH_4K, height: HEIGHT_4K },
        targetDescription: scene.targetPrompt,
        windowTitle: scene.windowTitle,
        accessibility: a11yMiss,
        twoPassNativeDpi: false,
      });
      const singleMs = Number((performance.now() - t1).toFixed(1));
      const singleHit =
        single.grounded &&
        single.coordinate !== null &&
        pointInBbox(single.coordinate.x, single.coordinate.y, scene.targetBbox);
      const singleErr =
        single.coordinate !== null
          ? euclidean(
              single.coordinate.x,
              single.coordinate.y,
              scene.targetCenter[0],
              scene.targetCenter[1],
            )
          : null;

      // 2. Treatment: 2-pass coarse-to-fine native-DPI crop (512x512 1:1 DPI)
      const t2 = performance.now();
      const twoPass = await grounder.groundElement({
        imagePng: png4k,
        imageSize: { width: WIDTH_4K, height: HEIGHT_4K },
        targetDescription: scene.targetPrompt,
        windowTitle: scene.windowTitle,
        accessibility: a11yMiss,
        twoPassNativeDpi: true,
        pass2CropEdgePx: NATIVE_DPI_CROP_EDGE_PX,
      });
      const twoPassMs = Number((performance.now() - t2).toFixed(1));
      const twoPassHit =
        twoPass.grounded &&
        twoPass.coordinate !== null &&
        pointInBbox(twoPass.coordinate.x, twoPass.coordinate.y, scene.targetBbox);
      const twoPassErr =
        twoPass.coordinate !== null
          ? euclidean(
              twoPass.coordinate.x,
              twoPass.coordinate.y,
              scene.targetCenter[0],
              scene.targetCenter[1],
            )
          : null;

      // 3. Fractional HiDPI coordinate drift check across all 5 scale factors
      if (twoPass.coordinate) {
        for (const scaleFactor of hidpiScales) {
          hidpiChecksTotal += 1;
          const monitor: MonitorGeometry = {
            logicalOriginX: scaleFactor === 1.25 ? -1920 : 0,
            logicalOriginY: 0,
            logicalWidth: Math.round(WIDTH_4K / scaleFactor),
            logicalHeight: Math.round(HEIGHT_4K / scaleFactor),
            physicalWidth: WIDTH_4K,
            physicalHeight: HEIGHT_4K,
            scaleFactor,
          };
          const logical = transformPhysicalToLogicalCoordinate(
            twoPass.coordinate.x,
            twoPass.coordinate.y,
            monitor,
          );
          const roundTrip = transformLogicalToPhysicalCoordinate(
            logical.logicalX,
            logical.logicalY,
            monitor,
          );
          if (
            Math.abs(roundTrip.physicalX - twoPass.coordinate.x) > 1 ||
            Math.abs(roundTrip.physicalY - twoPass.coordinate.y) > 1
          ) {
            hidpiDriftErrors += 1;
          }
        }
      }

      results.push({
        id: scene.id,
        domain: scene.domain,
        targetPrompt: scene.targetPrompt,
        targetBbox: scene.targetBbox,
        targetCenter: scene.targetCenter,
        singlePass1280: {
          grounded: single.grounded,
          x: single.coordinate?.x ?? null,
          y: single.coordinate?.y ?? null,
          hitBbox: singleHit,
          pixelError: singleErr,
          latencyMs: singleMs,
        },
        twoPassNativeDpi: {
          grounded: twoPass.grounded,
          passesUsed: twoPass.passesUsed ?? 1,
          x: twoPass.coordinate?.x ?? null,
          y: twoPass.coordinate?.y ?? null,
          pass1X: twoPass.pass1Coordinate?.x ?? null,
          pass1Y: twoPass.pass1Coordinate?.y ?? null,
          hitBbox: twoPassHit,
          pixelError: twoPassErr,
          latencyMs: twoPassMs,
        },
      });

      console.log(
        `  [${scene.id}] 1280px=${singleHit ? "HIT" : "MISS"} (err=${singleErr ?? "n/a"}px, ${singleMs}ms) | 2-Pass=${twoPassHit ? "HIT" : "MISS"} (err=${twoPassErr ?? "n/a"}px, ${twoPassMs}ms)`,
      );
    }

    const total = results.length;
    const singleHits = results.filter((r) => r.singlePass1280.hitBbox).length;
    const twoPassHits = results.filter((r) => r.twoPassNativeDpi.hitBbox).length;
    const singleAccPct = Number(((singleHits / total) * 100).toFixed(1));
    const twoPassAccPct = Number(((twoPassHits / total) * 100).toFixed(1));
    const accuracyGainPts = Number((twoPassAccPct - singleAccPct).toFixed(1));

    const validSingleErrs = results
      .map((r) => r.singlePass1280.pixelError)
      .filter((v): v is number => v !== null);
    const validTwoPassErrs = results
      .map((r) => r.twoPassNativeDpi.pixelError)
      .filter((v): v is number => v !== null);
    const meanSingleErrPx =
      validSingleErrs.length > 0
        ? Number((validSingleErrs.reduce((a, b) => a + b, 0) / validSingleErrs.length).toFixed(2))
        : null;
    const meanTwoPassErrPx =
      validTwoPassErrs.length > 0
        ? Number((validTwoPassErrs.reduce((a, b) => a + b, 0) / validTwoPassErrs.length).toFixed(2))
        : null;

    const meanSingleMs = Number(
      (results.reduce((a, r) => a + r.singlePass1280.latencyMs, 0) / total).toFixed(1),
    );
    const meanTwoPassMs = Number(
      (results.reduce((a, r) => a + r.twoPassNativeDpi.latencyMs, 0) / total).toFixed(1),
    );

    const summary = {
      timestampIso: new Date().toISOString(),
      gpu: gpuBefore.name,
      gpuVramUsedMiB: Math.max(0, gpuBefore.freeMiB - gpuLoaded.freeMiB),
      modelLabel: pair.label,
      modelFile: basename(pair.modelPath),
      mmprojFile: basename(pair.mmprojPath),
      resolution: `${WIDTH_4K}x${HEIGHT_4K}`,
      iconSizePx: `${ICON_SIZE}x${ICON_SIZE}`,
      pass1MaxEdgePx: MAX_IMAGE_EDGE_PX,
      pass2CropEdgePx: NATIVE_DPI_CROP_EDGE_PX,
      totalCases: total,
      singlePass1280Hits: singleHits,
      singlePass1280AccuracyPct: singleAccPct,
      twoPassNativeDpiHits: twoPassHits,
      twoPassNativeDpiAccuracyPct: twoPassAccPct,
      accuracyGainPts,
      meetsPlus12PtGate: accuracyGainPts >= 12,
      meanSinglePassErrorPx: meanSingleErrPx,
      meanTwoPassErrorPx: meanTwoPassErrPx,
      meanSinglePassLatencyMs: meanSingleMs,
      meanTwoPassLatencyMs: meanTwoPassMs,
      hidpiScalesChecked: [...hidpiScales],
      hidpiChecksTotal,
      hidpiDriftErrors,
      results,
    };

    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(OUT_JSON, JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log("\n=== Phase v7.2 Track 1 Live 4K Grounding Summary ===");
    console.log(
      `Single-Pass <=1280px: ${singleHits}/${total} (${singleAccPct}%), mean err=${meanSingleErrPx}px, mean latency=${meanSingleMs}ms`,
    );
    console.log(
      `2-Pass Native-DPI:    ${twoPassHits}/${total} (${twoPassAccPct}%), mean err=${meanTwoPassErrPx}px, mean latency=${meanTwoPassMs}ms`,
    );
    console.log(
      `Accuracy Gain:        +${accuracyGainPts} pt (gate >= +12 pt: ${summary.meetsPlus12PtGate ? "PASS" : "FAIL"})`,
    );
    console.log(`HiDPI Drift Errors:   ${hidpiDriftErrors}/${hidpiChecksTotal} across 1.0x..2.0x`);
    console.log(`Saved JSON proof:     ${OUT_JSON}`);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done();
        }, 4000);
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
    }
    if (stderrTail.includes("error")) {
      console.error("[v7.2-gpu-eval] llama-server stderr tail:\n", stderrTail.slice(-600));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
