import { computeMaterialPalette, extractSeedColorFromImage } from '../theme/dynamicColor';

/**
 * Extract a Material tonal pair and seed color from cover artwork.
 * Kept backwards-compatible for single-file imports while aligning with Material 3 Dynamic Color.
 */
export async function extractCoverGradient(blob: Blob): Promise<[string, string]> {
  const fallback: [string, string] = ['#2C2F33', '#3E4248'];
  try {
    const seed = await extractSeedColorFromImage(blob);
    const dark = computeMaterialPalette(seed, true, 'standard');
    return [dark.surfaceContainerLow, dark.surfaceContainerHigh];
  } catch {
    return fallback;
  }
}

export { extractSeedColorFromImage };
