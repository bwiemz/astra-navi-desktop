import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture";
import { Texture } from "@babylonjs/core/Materials/Textures/texture";
import type { ISize } from "@babylonjs/core/Maths/math.size";

/** The largest side of a picture on the model in the low-power mode. */
export const LOW_POWER_TEXTURE_SIDE = 1024;

/** How large the pictures that were made smaller are in their files. */
const sizesInFile = new WeakMap<Texture, ISize>();

/**
 * Gives a model's pictures the size the mode asks for: no side over `LOW_POWER_TEXTURE_SIDE` in the
 * low-power mode (at half the side a picture takes a quarter of the graphics memory), and the size
 * of the file in every other. The files stay as they are; each is read again from where the model
 * came from, and one that cannot be read or decoded here keeps the size it has. Until a picture is
 * there in its new size, the one before is shown.
 */
export async function sizeTextures(
  textures: readonly BaseTexture[],
  isLowPower: () => boolean,
): Promise<void> {
  await Promise.all(
    textures.map((texture) =>
      texture instanceof Texture ? sizeTexture(texture, isLowPower) : null,
    ),
  );
}

async function sizeTexture(texture: Texture, isLowPower: () => boolean): Promise<void> {
  // A copy: a texture always gives out the same object, and changes what it says.
  const inFile = sizesInFile.get(texture) ?? { ...texture.getSize() };
  const wanted = (): ISize => {
    const scale = LOW_POWER_TEXTURE_SIDE / Math.max(inFile.width, inFile.height);
    if (scale >= 1 || !isLowPower()) return inFile;
    return {
      width: Math.max(1, Math.round(inFile.width * scale)),
      height: Math.max(1, Math.round(inFile.height * scale)),
    };
  };
  const has = (size: ISize): boolean => {
    const { width, height } = texture.getSize();
    return width === size.width && height === size.height;
  };
  for (let size = wanted(); !has(size); size = wanted()) {
    const picture = await readPicture(texture, size, inFile);
    // It cannot be read, or the model was replaced by another one meanwhile.
    if (picture === null || texture.getInternalTexture() === null) {
      picture?.close();
      return;
    }
    // When the mode changed while the picture was read, it is not the one to show.
    if (wanted().width === size.width) {
      sizesInFile.set(texture, inFile);
      if (!has(size)) await showPicture(texture, picture);
      picture.close();
      return;
    }
    picture.close();
  }
}

async function readPicture(
  texture: Texture,
  size: ISize,
  inFile: ISize,
): Promise<ImageBitmap | null> {
  const engine = texture.getScene()?.getEngine();
  if (!engine) return null;
  try {
    const file = await fetch(texture.name);
    if (!file.ok) return null;
    return await createImageBitmap(await file.blob(), {
      ...(size === inFile
        ? {}
        : { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: "high" }),
      premultiplyAlpha: "none",
      // WebGL cannot turn a bitmap over while it takes it in, as it does with an image.
      imageOrientation:
        texture.invertY && engine._features.needsInvertingBitmap ? "flipY" : "from-image",
    });
  } catch {
    return null;
  }
}

async function showPicture(texture: Texture, picture: ImageBitmap): Promise<void> {
  // Named as a picture, whatever the file is called: the bitmap needs no decoder of its own.
  await new Promise<void>((resolve) => texture.updateURL(texture.name, picture, resolve, ".png"));
  // Babylon would keep the bitmap in case the graphics card is lost. It reads the file then.
  const taken = texture.getInternalTexture();
  if (taken) taken._buffer = null;
}
