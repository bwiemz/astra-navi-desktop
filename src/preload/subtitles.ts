import { contextBridge, ipcRenderer } from "electron";
import type { LiveSubtitlesOverlayPayload } from "../shared/liveSubtitles.ts";

export interface SubtitlesOverlayBridge {
  ready(): Promise<LiveSubtitlesOverlayPayload>;
  onUpdate(listener: (payload: LiveSubtitlesOverlayPayload) => void): void;
}

const bridge: SubtitlesOverlayBridge = {
  ready: () => ipcRenderer.invoke("subtitles:ready") as Promise<LiveSubtitlesOverlayPayload>,
  onUpdate: (listener) => {
    ipcRenderer.on("subtitles:update", (_event, payload: LiveSubtitlesOverlayPayload) => {
      listener(payload);
    });
  },
};

contextBridge.exposeInMainWorld("aichanSubtitles", bridge);
