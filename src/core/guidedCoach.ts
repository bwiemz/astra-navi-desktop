import { GuidedCoach as GuidedCoachImpl } from "./guidedCoachCore.ts";

export * from "./guidedCoachCore.ts";
export const GuidedCoach = GuidedCoachImpl;
export type GuidedCoach = GuidedCoachImpl;
export {
  registerContinuityAndUxSubsystem,
  type ContinuityAndUxSubsystemDeps,
} from "./crossDevice.ts";
