import type {
  WorkspaceControl,
  WorkspaceFrame,
  WorkspaceInputEvent,
  WorkspaceState,
  WorkspaceStatus,
} from "../../../core/isolatedWorkspace.ts";

export interface WorkspaceViewItem {
  id: string;
  name: string;
  backend: string;
  status: WorkspaceStatus;
  state: WorkspaceState;
  control: WorkspaceControl;
  display?: string;
  waylandDisplay?: string;
  width: number;
  height: number;
  updatedAt: string;
}

export interface WorkspacesPanelHandlers {
  onCreate?(name: string): Promise<void>;
  onWatch(id: string): Promise<void>;
  onTakeover(id: string): Promise<void>;
  onHandback(id: string): Promise<void>;
  onStop(id: string): Promise<void>;
  onCaptureFrame?(id: string): Promise<WorkspaceFrame | null>;
  onSendInput?(id: string, event: WorkspaceInputEvent): Promise<void>;
  onError?(message: string): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderWorkspacesPanel(
  container: HTMLElement,
  workspaces: readonly WorkspaceViewItem[],
  handlers: WorkspacesPanelHandlers,
  framesByWorkspaceId: Readonly<Record<string, WorkspaceFrame>> = {},
): void {
  container.replaceChildren();
  const card = el("section", "card");
  card.dataset.panel = "isolated-workspaces";

  const header = el("div", "card-header");
  const info = el("div");
  info.appendChild(el("h2", "card-title", "Isolated Virtual Workspaces"));
  info.appendChild(
    el(
      "p",
      "muted",
      `${workspaces.length} active virtual display(s) · watch live, take over input, or hand back cleanly`,
    ),
  );
  header.appendChild(info);

  if (handlers.onCreate) {
    const onCreate = handlers.onCreate;
    const createBtn = el("button", "btn-primary", "New Virtual Workspace");
    createBtn.type = "button";
    createBtn.addEventListener("click", () => {
      createBtn.disabled = true;
      void onCreate(`Agent Workspace ${workspaces.length + 1}`).finally(() => {
        createBtn.disabled = false;
      });
    });
    header.appendChild(createBtn);
  }
  card.appendChild(header);

  if (workspaces.length === 0) {
    card.appendChild(el("p", "muted", "No isolated virtual workspaces running."));
    container.appendChild(card);
    return;
  }

  const list = el("div", "step-list");
  for (const ws of workspaces) {
    const item = el("article", "step-item");
    item.dataset.workspaceId = ws.id;

    const top = el("div", "list-row-top");
    top.appendChild(
      el(
        "strong",
        "",
        `${ws.name} (${ws.backend}${ws.display ? ` · ${ws.display}` : ""}${ws.waylandDisplay ? ` · ${ws.waylandDisplay}` : ""})`,
      ),
    );
    top.appendChild(el("span", `badge ${ws.control}`, `${ws.state} · ${ws.control}`));
    item.appendChild(top);

    const runWsAction = (btn: HTMLButtonElement, fn: () => Promise<void>): void => {
      btn.disabled = true;
      void Promise.resolve(fn())
        .catch((err: unknown) => {
          handlers.onError?.(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          btn.disabled = false;
        });
    };

    const actions = el("div", "btn-row");
    const watchBtn = el("button", "", "Watch");
    watchBtn.type = "button";
    watchBtn.disabled = ws.state === "user_takeover";
    watchBtn.addEventListener("click", () => {
      runWsAction(watchBtn, () => handlers.onWatch(ws.id));
    });
    actions.appendChild(watchBtn);

    if (ws.control !== "user_control") {
      const takeoverBtn = el("button", "btn-primary", "Take Over");
      takeoverBtn.type = "button";
      takeoverBtn.addEventListener("click", () => {
        runWsAction(takeoverBtn, () => handlers.onTakeover(ws.id));
      });
      actions.appendChild(takeoverBtn);
    } else {
      const handbackBtn = el("button", "btn-ok", "Hand Back to Agent");
      handbackBtn.type = "button";
      handbackBtn.addEventListener("click", () => {
        runWsAction(handbackBtn, () => handlers.onHandback(ws.id));
      });
      actions.appendChild(handbackBtn);
    }

    const stopBtn = el("button", "btn-danger", "Stop");
    stopBtn.type = "button";
    stopBtn.addEventListener("click", () => {
      runWsAction(stopBtn, () => handlers.onStop(ws.id));
    });
    actions.appendChild(stopBtn);
    item.appendChild(actions);

    const shouldShowPreview =
      ws.state === "user_watching" ||
      ws.state === "user_takeover" ||
      framesByWorkspaceId[ws.id] !== undefined;
    if (shouldShowPreview) {
      const previewWrap = el("div", "workspace-preview");
      const img = document.createElement("img");
      img.alt = `Live virtual display for ${ws.name}`;
      img.width = Math.min(640, ws.width);
      const initialFrame = framesByWorkspaceId[ws.id];
      if (initialFrame) {
        img.src = `data:${initialFrame.mimeType};base64,${initialFrame.base64}`;
      }
      if (ws.control === "user_control" && handlers.onSendInput) {
        const sendInput = handlers.onSendInput;
        img.tabIndex = 0;
        img.style.cursor = "crosshair";
        img.addEventListener("click", (ev) => {
          const rect = img.getBoundingClientRect();
          const relX = rect.width > 0 ? Math.round(((ev.clientX - rect.left) / rect.width) * ws.width) : 0;
          const relY = rect.height > 0 ? Math.round(((ev.clientY - rect.top) / rect.height) * ws.height) : 0;
          void sendInput(ws.id, {
            kind: "pointer_click",
            x: relX,
            y: relY,
            button: "left",
            clicks: 1,
            source: "user",
          }).catch((err: unknown) => {
            handlers.onError?.(err instanceof Error ? err.message : String(err));
          });
        });
        img.addEventListener("keydown", (ev) => {
          ev.preventDefault();
          void sendInput(ws.id, {
            kind: "key",
            key: ev.key,
            source: "user",
          }).catch((err: unknown) => {
            handlers.onError?.(err instanceof Error ? err.message : String(err));
          });
        });
      }
      if (handlers.onCaptureFrame && !initialFrame) {
        void handlers
          .onCaptureFrame(ws.id)
          .then((frame) => {
            if (frame) {
              img.src = `data:${frame.mimeType};base64,${frame.base64}`;
            }
          })
          .catch((err: unknown) => {
            handlers.onError?.(err instanceof Error ? err.message : String(err));
          });
      }
      previewWrap.appendChild(img);
      item.appendChild(previewWrap);
    }

    list.appendChild(item);
  }

  card.appendChild(list);
  container.appendChild(card);
}
