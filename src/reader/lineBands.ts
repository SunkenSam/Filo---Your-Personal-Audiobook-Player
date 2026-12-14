export interface LineBandRect {
  top: number;
  height: number;
  left: number;
  width: number;
}

/**
 * Measures the active paragraph's visual lines using Range.getClientRects() (PDF p.7),
 * groups rectangles by vertical position, and returns the exact visual line band holding
 * the target word element relative to `containerEl`.
 */
export function measureVisualLineBand(
  paragraphEl: HTMLElement,
  wordEl: HTMLElement,
  containerEl: HTMLElement
): LineBandRect | null {
  try {
    const containerRect = containerEl.getBoundingClientRect();
    const wordRects = wordEl.getClientRects();
    if (wordRects.length === 0) return null;

    const targetRect = wordRects[0];
    const targetMidY = targetRect.top + targetRect.height / 2;

    const range = document.createRange();
    range.selectNodeContents(paragraphEl);
    const allRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0.5 && r.height > 0.5
    );

    if (allRects.length === 0) {
      return {
        top: targetRect.top - containerRect.top + containerEl.scrollTop - 2,
        height: targetRect.height + 4,
        left: paragraphEl.getBoundingClientRect().left - containerRect.left - 8,
        width: paragraphEl.getBoundingClientRect().width + 16,
      };
    }

    // Group rects belonging to the same visual line as the active word (within half line height)
    const tolerance = Math.max(6, targetRect.height * 0.55);
    let minTop = targetRect.top;
    let maxBottom = targetRect.bottom;
    let minLeft = targetRect.left;
    let maxRight = targetRect.right;

    // Also keep horizontal grouping separate for 2-column CSS multi-column spreads!
    const colGapThreshold = Math.max(80, targetRect.height * 4);
    const sameLineRects = allRects.filter((r) => {
      const midY = r.top + r.height / 2;
      return Math.abs(midY - targetMidY) <= tolerance;
    });

    // Sort horizontally and keep only contiguous rects in the same column cluster
    sameLineRects.sort((a, b) => a.left - b.left);
    const clusters: DOMRect[][] = [];
    for (const r of sameLineRects) {
      const lastCluster = clusters[clusters.length - 1];
      if (!lastCluster) {
        clusters.push([r]);
      } else {
        const prevRight = lastCluster[lastCluster.length - 1].right;
        if (r.left - prevRight > colGapThreshold) {
          clusters.push([r]);
        } else {
          lastCluster.push(r);
        }
      }
    }

    const matchingCluster =
      clusters.find((cluster) =>
        cluster.some(
          (r) =>
            r.left <= targetRect.right + 4 && r.right >= targetRect.left - 4
        )
      ) ?? [targetRect];

    for (const r of matchingCluster) {
      if (r.top < minTop) minTop = r.top;
      if (r.bottom > maxBottom) maxBottom = r.bottom;
      if (r.left < minLeft) minLeft = r.left;
      if (r.right > maxRight) maxRight = r.right;
    }

    const padX = 10;
    const padY = 3;
    return {
      top: minTop - containerRect.top + containerEl.scrollTop - padY,
      height: maxBottom - minTop + padY * 2,
      left: minLeft - containerRect.left + containerEl.scrollLeft - padX,
      width: maxRight - minLeft + padX * 2,
    };
  } catch {
    return null;
  }
}
