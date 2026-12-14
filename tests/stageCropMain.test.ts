/**
 * Linux builds her stage as a fixed page the window crops. The window and the view must change in
 * the same synchronous task, so these pins read src/main/index.ts as text and isolate each
 * function's body, as the RB67 pin does.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const main = readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");

/** The text of the top-level `function <name>(` up to its closing brace in column 0. */
function bodyOf(source: string, name: string): string {
  const start = source.search(new RegExp(`\\nfunction ${name}\\(`));
  expect(start, `function ${name}`).toBeGreaterThan(-1);
  const end = source.indexOf("\n}\n", start);
  expect(end, `end of ${name}`).toBeGreaterThan(start);
  return source.slice(start, end + 3);
}

describe("the stage mode", () => {
  it("createWindow picks crop or fill from the platform and the solid-docked mode", async () => {
    const body = bodyOf(await main, "createWindow");
    expect(body).toContain("mode: stageModeFor(process.platform, solidDocked)");
    expect(body).not.toContain('mode: "fill"');
  });

  it("hands resizeWindow itself to the desktop IPC, so the drawn side reaches it", async () => {
    expect(await main).toMatch(/\n {4}resizeWindow,\n/);
  });
});

describe("resizeWindow keeps the crop in step with the window", () => {
  it("keeps its early return first", async () => {
    const body = bodyOf(await main, "resizeWindow");
    expect(body.indexOf("if (!mainWindow || !canResize) return;")).toBeGreaterThan(-1);
    expect(body).toContain('drawn: StageDrawnSide = "bottom"');
    expect(body.indexOf("if (!mainWindow || !canResize) return;")).toBeLessThan(
      body.indexOf("getBounds()"),
    );
  });

  it("shows the crop right after each of the three window calls, inside the try", async () => {
    const body = bodyOf(await main, "resizeWindow");
    const tryAt = body.indexOf("  try {");
    const finallyAt = body.indexOf("  } finally {");
    expect(tryAt).toBeGreaterThan(-1);
    expect(finallyAt).toBeGreaterThan(tryAt);
    const calls = [
      "mainWindow.setSize(size.width, size.height);",
      "mainWindow.setBounds(resizeAboutTopRight(bounds, size, display.workArea));",
      "mainWindow.setBounds(next.bounds);",
    ];
    for (const call of calls) {
      const at = body.indexOf(call);
      expect(at, call).toBeGreaterThan(tryAt);
      expect(at, call).toBeLessThan(finallyAt);
      const after = body.slice(at + call.length).replace(/^\s+/, "");
      expect(after.startsWith("stage?.showCrop(size, drawn);"), `${call} then showCrop`).toBe(true);
    }
    const inTry = body.slice(tryAt, finallyAt);
    expect(inTry).not.toMatch(/\bawait\b|setTimeout|Promise|\.then\(/);
    expect(inTry.match(/showCrop\(/g)).toHaveLength(3);
  });

  it("keeps beforeStageResize first in the KWin branch", async () => {
    const body = bodyOf(await main, "resizeWindow");
    const before = body.indexOf("windowPerchController?.beforeStageResize(anchor);");
    expect(before).toBeGreaterThan(-1);
    expect(before).toBeLessThan(body.indexOf("mainWindow.setSize("));
  });

  it("tells the page after the finally, never inside the try", async () => {
    const body = bodyOf(await main, "resizeWindow");
    const tryAt = body.indexOf("  try {");
    const finallyAt = body.indexOf("  } finally {");
    expect(body.slice(tryAt, finallyAt)).not.toContain("sendStageCrop");
    expect(body.lastIndexOf("sendStageCrop();")).toBeGreaterThan(finallyAt);
  });

  it("an unchanged size with a new drawn side shows the crop without a window call", async () => {
    const body = bodyOf(await main, "resizeWindow");
    const same = body.indexOf(
      "if (bounds.width === size.width && bounds.height === size.height) {",
    );
    expect(same).toBeGreaterThan(-1);
    const branch = body.slice(same, body.indexOf("\n  }\n", same));
    expect(branch).toContain("if (drawn === stage?.cropState().drawn) return;");
    expect(branch).toContain("stage?.showCrop(size, drawn);");
    expect(branch).toContain("sendStageCrop();");
    expect(branch).not.toMatch(/setBounds|setSize|setResizable/);
    expect(branch.indexOf("return;")).toBeLessThan(branch.indexOf("showCrop("));
  });
});

describe("the rest of the crop wiring", () => {
  it("resetWindowToPrimary shows the crop for its size right after setBounds", async () => {
    const body = bodyOf(await main, "resetWindowToPrimary");
    const call = "mainWindow.setBounds(nextRect);";
    const at = body.indexOf(call);
    expect(at).toBeGreaterThan(-1);
    const after = body.slice(at + call.length).replace(/^\s+/, "");
    expect(after.startsWith("stage?.showCrop(size, stage.cropState().drawn);")).toBe(true);
    expect(body.indexOf("sendStageCrop();")).toBeGreaterThan(at);
  });

  it("appState carries the crop", async () => {
    expect(bodyOf(await main, "appState")).toContain("stageCrop: stage?.cropState() ?? null,");
  });

  it("sendStageCrop sends the stage's own crop state to the page", async () => {
    expect(bodyOf(await main, "sendStageCrop")).toContain(
      'if (stage) sendToWindow("stage:crop", stage.cropState());',
    );
  });

  it("tells the page its crop whenever it finishes loading", async () => {
    const body = bodyOf(await main, "createWindow");
    expect(body).toContain('created.contents.on("did-finish-load", sendStageCrop);');
  });

  it("a perch restore rect that changes her size moves the crop in the same task", async () => {
    const source = await main;
    const at = source.indexOf("setStageBounds: (rect) => {");
    expect(at).toBeGreaterThan(-1);
    const body = source.slice(at, source.indexOf("\n      },\n", at));
    const set = body.indexOf("mainWindow.setBounds(rect, false);");
    const show = body.indexOf(
      "stage.showCrop({ width: rect.width, height: rect.height }, crop.drawn);",
    );
    expect(set).toBeGreaterThan(-1);
    expect(show).toBeGreaterThan(set);
    expect(body).toContain("rect.width !== crop.width || rect.height !== crop.height");
    expect(body.indexOf("sendStageCrop();")).toBeGreaterThan(show);
    expect(body).not.toMatch(/\bawait\b|setTimeout|Promise/);
  });

  it("dockWindowToEdge moves the crop in the same task when the dock changes her size", async () => {
    const source = await main;
    const at = source.indexOf("export function dockWindowToEdge(");
    expect(at).toBeGreaterThan(-1);
    const body = source.slice(at, source.indexOf("\n}\n", at));
    const set = body.indexOf("mainWindow.setBounds({");
    const show = body.indexOf(
      "stage.showCrop({ width: placement.width, height: placement.height }, crop.drawn);",
    );
    expect(set).toBeGreaterThan(-1);
    expect(show).toBeGreaterThan(set);
    expect(body).toContain("placement.width !== crop.width || placement.height !== crop.height");
    expect(body.indexOf("sendStageCrop();")).toBeGreaterThan(show);
    expect(body).not.toMatch(/\bawait\b|setTimeout|Promise/);
  });

  it("the settle path tells the page through sendStageCrop", async () => {
    expect(bodyOf(await main, "createWindow")).toContain("onCropChange: () => sendStageCrop(),");
  });
});
