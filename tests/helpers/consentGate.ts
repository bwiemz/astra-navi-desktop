import { CostAuditLog } from "../../src/core/costAudit.ts";
import { createModelCallGate, type ModelCallGate } from "../../src/core/modelCallGate.ts";

/**
 * A consent gate (`src/core/modelCallGate.ts`) for tests that drive a `ModelRouter`, a
 * `LocalEngine` or a `QuarantinedReader` on their own, without the daemon: it answers as if
 * the user had allowed every model for the session, and records each call in `audit` (an
 * in-memory log unless one is given). Without a gate those components send nothing off this
 * computer, so a test whose point is a call that does leave hands one in to say the user
 * agreed to it.
 */
export function consentGivenGate(audit: CostAuditLog = new CostAuditLog()): ModelCallGate {
  return createModelCallGate({
    consent: () => Promise.resolve("this session"),
    routingContext: () => ({}),
    audit: () => audit,
  });
}
