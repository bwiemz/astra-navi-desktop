import { showBackup, wireBackup } from "./backup.ts";
import { wireOpeners, type BuildPage } from "./pageContext.ts";

/** "Updates & backup": new versions, a backup, the recovery key, and a report for support. */

export const buildUpdates: BuildPage = (page) => {
  wireBackup(page.show);
  wireOpeners("sec-support");
  return showBackup;
};
