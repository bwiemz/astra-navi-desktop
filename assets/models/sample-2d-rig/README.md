# Nova Sample 2D Layered-Sprite Rig (MIT Open-Core Template)

This folder is a **100% original, MIT-licensed** starter template for Astra Navi Desktop's
Open 2D Layered-Sprite Avatar protocol (`src/shared/avatar2d.ts` + `src/renderer/src/canvas2dStage.ts`).

## Included Layers (`512x512` SVG)
- `layers/base.svg` — Luminous starlight halo backdrop (`role: "base"`)
- `layers/body.svg` — Stylized original navigator head, hair, and outfit silhouette (`role: "body"`)
- `layers/blush.svg` — Rosy cheek blush accent (`role: "overlay"`)
- `layers/brows.svg` — Expressive eyebrows driven by speech emphasis (`role: "brows"`)
- `layers/eyes_open.svg` / `layers/eyes_blink.svg` — Gaze-tracking open eyes & natural blink frame (`role: "eyes"`)
- `layers/mouth_closed.svg` + `layers/mouth_{a,i,u,e,o}.svg` — Full 5-vowel lip-sync visemes (`role: "mouth"`)
- `layers/expr_{neutral,happy,thinking,worried,excited,smug,surprised,sad}.svg` — Mood overlays (`id: "mood-overlay"`)

## Importing or Customizing
1. Copy this folder and replace any `.svg` with your own `.png`, `.webp`, or `.svg` artwork.
2. Open **Workbench -> Avatar Studio** to preview live lip-sync, expressions, framing, and run **Avatar Compatibility Diagnostics** (`analyzeAvatarCompatibility`).
3. Import `rig.json` directly into Astra Navi Desktop (or drop `rig.json` onto the stage window) — 100% free MIT open-core, zero proprietary Live2D SDK binaries required.
