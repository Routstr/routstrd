/**
 * The image count to render, or `0` when there is nothing to show.
 *
 * Zero is not an image count worth drawing: an image endpoint that returned
 * nothing reports `0`, and rendering that as `0 img` beside `0` tokens is the
 * same "did this do anything?" misreading the image columns exist to fix.
 * Malformed counts (negative, fractional, `NaN`, `Infinity`) are dropped
 * rather than rendered, and an absent field means the SDK in use does not
 * record images at all.
 */
export function imageCount(outputImages: number | undefined): number {
  if (outputImages === undefined) return 0;
  if (!Number.isSafeInteger(outputImages) || outputImages < 0) return 0;
  return outputImages;
}

/**
 * CLI suffix for an image count, or `""` when there is none.
 *
 * Images are their own unit, so they are appended beside the token triple
 * rather than folded into it.
 */
export function formatImageUsage(outputImages: number | undefined): string {
  const images = imageCount(outputImages);
  return images > 0 ? ` | images: ${images}` : "";
}
