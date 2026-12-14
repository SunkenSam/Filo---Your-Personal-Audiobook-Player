import {
  argbFromRgb,
  Hct,
  hexFromArgb,
  MaterialDynamicColors,
  QuantizerCelebi,
  SchemeTonalSpot,
  Score,
} from '@material/material-color-utilities';
import type { ContrastLevel } from '../types/models';

const mdColors = new MaterialDynamicColors();

// Default Folio forest-sage seed when no book cover is active
export const DEFAULT_FOLIO_SEED = 0xff4c662b;

/**
 * Deterministic pleasing Material seed ARGB derived from a book title
 * when no cover art is embedded or present in the folder.
 */
export function seedColorFromTitle(title: string): number {
  let hash = 2166136261;
  const s = title.trim().toLowerCase() || 'folio';
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hue = (hash >>> 0) % 360;
  const chroma = 42 + ((hash >>> 8) % 22);
  const tone = 44;
  return Hct.from(hue, chroma, tone).toInt();
}

/**
 * Quantize & score an image Blob using Material Color Utilities (Plan §5).
 * Draws down to 128x128 for fast, consistent extraction.
 */
export async function extractSeedColorFromImage(blob: Blob): Promise<number> {
  if (typeof document === 'undefined') return DEFAULT_FOLIO_SEED;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });

    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return DEFAULT_FOLIO_SEED;

    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    const pixels: number[] = [];

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 200) continue;
      pixels.push(argbFromRgb(data[i], data[i + 1], data[i + 2]));
    }

    if (pixels.length === 0) return DEFAULT_FOLIO_SEED;

    const quantized = QuantizerCelebi.quantize(pixels, 128);
    const ranked = Score.score(quantized, {
      desired: 4,
      fallbackColorARGB: DEFAULT_FOLIO_SEED,
      filter: true,
    });
    return ranked[0] ?? DEFAULT_FOLIO_SEED;
  } catch {
    return DEFAULT_FOLIO_SEED;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function contrastNumber(level: ContrastLevel): number {
  if (level === 'high') return 1.0;
  if (level === 'medium') return 0.5;
  return 0.0;
}

function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export interface MaterialPalette {
  surface: string;
  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;
  onSurface: string;
  onSurfaceVariant: string;
  primary: string;
  onPrimary: string;
  primaryContainer: string;
  onPrimaryContainer: string;
  secondaryContainer: string;
  onSecondaryContainer: string;
  outline: string;
  outlineVariant: string;
}

export function computeMaterialPalette(
  seedArgb: number,
  isDark: boolean,
  contrast: ContrastLevel = 'standard'
): MaterialPalette {
  const scheme = new SchemeTonalSpot(
    Hct.fromInt(seedArgb || DEFAULT_FOLIO_SEED),
    isDark,
    contrastNumber(contrast)
  );

  const pick = (dc: { getArgb: (s: SchemeTonalSpot) => number }) =>
    hexFromArgb(dc.getArgb(scheme));

  return {
    surface: pick(mdColors.surface()),
    surfaceContainerLowest: pick(mdColors.surfaceContainerLowest()),
    surfaceContainerLow: pick(mdColors.surfaceContainerLow()),
    surfaceContainer: pick(mdColors.surfaceContainer()),
    surfaceContainerHigh: pick(mdColors.surfaceContainerHigh()),
    surfaceContainerHighest: pick(mdColors.surfaceContainerHighest()),
    onSurface: pick(mdColors.onSurface()),
    onSurfaceVariant: pick(mdColors.onSurfaceVariant()),
    primary: pick(mdColors.primary()),
    onPrimary: pick(mdColors.onPrimary()),
    primaryContainer: pick(mdColors.primaryContainer()),
    onPrimaryContainer: pick(mdColors.onPrimaryContainer()),
    secondaryContainer: pick(mdColors.secondaryContainer()),
    onSecondaryContainer: pick(mdColors.onSecondaryContainer()),
    outline: pick(mdColors.outline()),
    outlineVariant: pick(mdColors.outlineVariant()),
  };
}

/**
 * Produce CSS custom properties covering both Material 3 tonal surface tokens
 * and Folio's existing semantic tokens so every screen updates harmoniously.
 */
export function buildMaterialCssVars(
  seedArgb: number,
  isDark: boolean,
  contrast: ContrastLevel = 'standard'
): Record<string, string> {
  const p = computeMaterialPalette(seedArgb, isDark, contrast);

  return {
    '--md-surface': p.surface,
    '--md-surface-container-lowest': p.surfaceContainerLowest,
    '--md-surface-container-low': p.surfaceContainerLow,
    '--md-surface-container': p.surfaceContainer,
    '--md-surface-container-high': p.surfaceContainerHigh,
    '--md-surface-container-highest': p.surfaceContainerHighest,
    '--md-on-surface': p.onSurface,
    '--md-on-surface-variant': p.onSurfaceVariant,
    '--md-primary': p.primary,
    '--md-on-primary': p.onPrimary,
    '--md-primary-container': p.primaryContainer,
    '--md-on-primary-container': p.onPrimaryContainer,
    '--md-secondary-container': p.secondaryContainer,
    '--md-on-secondary-container': p.onSecondaryContainer,
    '--md-outline': p.outline,
    '--md-outline-variant': p.outlineVariant,

    // Map into Folio core semantic variables
    '--bg-primary': p.surface,
    '--bg-secondary': p.surfaceContainerLow,
    '--surface-panel': p.surfaceContainer,
    '--surface-elevated': p.surfaceContainerHigh,
    '--text-primary': p.onSurface,
    '--text-muted': p.onSurfaceVariant,
    '--text-dim': hexWithAlpha(p.onSurfaceVariant, 0.72),
    '--text-future': hexWithAlpha(p.onSurface, isDark ? 0.44 : 0.42),
    '--text-past': hexWithAlpha(p.onSurface, isDark ? 0.78 : 0.72),
    '--accent': p.primary,
    '--accent-fg': p.onPrimary,
    '--line-highlight': hexWithAlpha(p.primaryContainer, isDark ? 0.42 : 0.55),
    '--border-subtle': hexWithAlpha(p.outlineVariant, isDark ? 0.55 : 0.7),
    '--player-bg-start': p.surfaceContainerLow,
    '--player-bg-end': p.surface,
  };
}
