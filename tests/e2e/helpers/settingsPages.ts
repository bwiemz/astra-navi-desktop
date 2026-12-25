/** What these tests need of their connection to the Settings window. */
export interface SettingsWindowClient {
  eval<T>(expression: string): Promise<T>;
  waitFor<T>(expression: string, timeoutMs?: number, label?: string): Promise<T>;
}

/**
 * Turns Advanced on and opens pages of Settings by their tabs, as a user does. The controls of
 * a page exist from then on, so this comes before anything that looks for them. The last page
 * named stays in front.
 */
export async function openSettingsPages(
  settings: SettingsWindowClient,
  ...pages: readonly string[]
): Promise<void> {
  await settings.waitFor<boolean>(
    `/^Day \\d/.test(document.getElementById("days")?.textContent ?? "")`,
    20_000,
    "Settings window shows what is set",
  );
  await settings.eval<unknown>(`(() => {
    const advanced = document.getElementById("advancedSettings");
    if (!advanced.checked) advanced.click();
  })()`);
  for (const page of pages) {
    const opened = await settings.eval<boolean>(`(() => {
      const tab = document.getElementById(${JSON.stringify(`cc-tab-${page}`)});
      tab?.click();
      return tab?.getAttribute("aria-selected") === "true";
    })()`);
    if (!opened) throw new Error(`Settings has no page "${page}" that could be opened.`);
  }
}
