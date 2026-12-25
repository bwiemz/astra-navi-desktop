import { brainToCome, type Config, type ConfigStore } from "../../core/config.ts";
import type { BrainWishKeeper } from "../../core/engine/shared.ts";
import type { BrainChoice } from "../../core/models.ts";

/**
 * Keeps the brain he asked for in his settings, over a restart of the app, and changes her over
 * to it once it is here.
 */
export function brainWishInSettings(deps: {
  config: ConfigStore;
  getBrain: () => { whenIdle(): Promise<void> } | null;
  getVisionSidecar: () => { dispose(): Promise<void> } | null;
  useBrain: (choice: BrainChoice) => Promise<void>;
  /** Attached apps read the settings again. */
  onSettingsChanged: () => void;
}): BrainWishKeeper {
  const { config } = deps;
  const save = async (
    change: Partial<Pick<Config, "brain" | "brainOnItsWay">>,
  ): Promise<void> => {
    await config.update(change);
    deps.onSettingsChanged();
  };
  return {
    read() {
      const asked = config.value.brainOnItsWay;
      return (
        asked && {
          tier: asked.tier,
          sooner: asked.sooner !== false,
          holds: brainToCome(config.value) !== null,
        }
      );
    },
    async write(wish) {
      if (wish === null && config.value.brainOnItsWay === null) return;
      await save({
        brainOnItsWay: wish && { ...wish, meanwhile: config.value.brain },
      });
    },
    async use(tier) {
      // Choosing a brain cuts off what she is saying: this one waits for the end of it.
      await deps.getBrain()?.whenIdle();
      const asked = config.value.brainOnItsWay;
      if (!asked) return;
      const isLast = asked.tier === tier;
      if (!brainToCome(config.value)) {
        if (isLast) await save({ brainOnItsWay: null });
        return;
      }
      await save({
        brain: tier,
        brainOnItsWay: isLast ? null : { ...asked, meanwhile: tier },
      });
      await deps.getVisionSidecar()?.dispose().catch(() => undefined);
      await deps.useBrain(tier);
    },
  };
}
