import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";

/** The largest side of a picture on the model in the low-power mode. */
export const LOW_POWER_TEXTURE_SIDE = 1024;

/**
 * Puts smaller copies in place of the pictures larger than `side`: at half the side a picture takes
 * a quarter of the graphics memory. The files stay as they are; each is read again from where the
 * model came from, and one that cannot be read or decoded here keeps its full size.
 */
export async function shrinkTextures(
  textures: readonly BaseTexture[],
  side = LOW_POWER_TEXTURE_SIDE,
): Promise<void> {
  await Promise.all(
    textures.map(async (texture) => {
      if (!(texture instanceof Texture)) return;
      const { width, height } = texture.getSize();
      const scale = side / Math.max(width, height);
      const engine = texture.getScene()?.getEngine();
      if (scale >= 1 || !engine) return;
      let small: ImageBitmap;
      try {
        const file = await fetch(texture.name);
        if (!file.ok) return;
        small = await createImageBitmap(await file.blob(), {
          resizeWidth: Math.max(1, Math.round(width * scale)),
          resizeHeight: Math.max(1, Math.round(height * scale)),
          resizeQuality: "high",
          premultiplyAlpha: "none",
          // WebGL cannot turn a bitmap over while it takes it in, as it does with an image.
          imageOrientation:
            texture.invertY && engine._features.needsInvertingBitmap ? "flipY" : "from-image",
        });
      } catch {
        return;
      }
      // The model was replaced by another one meanwhile.
      if (texture.getInternalTexture() !== null) {
        // Named as a picture, whatever the file is called: the bitmap needs no decoder of its own.
        await new Promise<void>((resolve) =>
          texture.updateURL(texture.name, small, resolve, ".png"),
        );
        // Babylon would keep the bitmap in case the graphics card is lost. It reads the file then.
        const taken = texture.getInternalTexture();
        if (taken) taken._buffer = null;
      }
      small.close();
    }),
  );
}
