import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { electronBus } from "./helpers/electronStandIn.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const { confirmAndForgetConversations } =
  await import("../src/main/bootstrap/desktopLifecycleHelpers.ts");

/** "Forget all past conversations": what he is told before and after, here and on another daemon. */

const FORGET = 0;
const CANCEL = 1;

async function forget(attachedMode: boolean, answer: number, damagedNotes = 0) {
  const { dialog } = electronBus();
  dialog.calls.length = 0;
  dialog.message = [{ response: answer }];
  const work = vi.fn(() => Promise.resolve({ ok: true, damagedNotes }));
  const sent: string[] = [];
  await confirmAndForgetConversations({
    attachedMode,
    attachedClient: { forgetConversations: work } as unknown as AttachedDaemonClient,
    daemon: {
      getArchive: () => ({ count: 3 }),
      forgetPastExchanges: work,
    } as unknown as AstraDaemon,
    sendToWindow: (channel) => sent.push(channel),
  });
  return { asked: dialog.calls.map(({ options }) => String(options["detail"])), work, sent };
}

describe.each([
  ["here", false],
  ["on another daemon", true],
])("'Forget all past conversations' %s", (_where, attached) => {
  beforeEach(() => electronBus().dialog.message.splice(0));

  it("names what stays before he decides, and does nothing when he does not want it", async () => {
    const { asked, work, sent } = await forget(attached, CANCEL);
    expect(asked).toHaveLength(1);
    for (const stays of ["her notes", "reminders", "what she did and what you allowed"]) {
      expect(asked[0]).toContain(stays);
    }
    expect(work).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("says nothing more when all of it is gone", async () => {
    const { asked, work, sent } = await forget(attached, FORGET);
    expect(asked).toHaveLength(1);
    expect(work).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(["chat:forgotten"]);
  });

  it("says where lines of his talks may be left: in a damaged copy of her notes", async () => {
    const { asked } = await forget(attached, FORGET, 1);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("memory.enc.unopened-");
  });
});
