import type { MorphTargetManager } from "@babylonjs/core/Morph/morphTargetManager";

/** What each moving face shape takes of the shader's uniform room: its weight, and where it is stored. */
const VECTORS_PER_SHAPE = 2;

/**
 * One shader for every number of moving face shapes. Without this Babylon builds new ones for each
 * material whenever another shape joins in, so she would hitch at her first blink, smile and word.
 * Called once all shapes are added, as the number must not be smaller than what can move at once.
 *
 * Only for shapes that are stored in a texture: the shader for the other kind draws exactly the
 * number it is given. And only as far as they fit in a quarter of the uniform room the graphics card
 * has (a card with the least WebGL 2 allows then takes 32); a model with more keeps Babylon's way.
 */
export function shareOneMorphShader(
  shapes: MorphTargetManager | null | undefined,
  uniformVectors: number,
): void {
  if (!shapes?.isUsingTextureForTargets) return;
  if (shapes.numTargets * VECTORS_PER_SHAPE > uniformVectors / 4) return;
  shapes.numMaxInfluencers = shapes.numTargets;
}
