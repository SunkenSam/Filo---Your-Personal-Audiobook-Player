/**
 * Screen Wake Lock controller ("Keep screen on while reading", PDF p.8).
 * Automatically re-requests wake lock on visibilitychange when returning to the tab.
 */
class WakeLockController {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
  }

  public isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  public async setWanted(wanted: boolean) {
    this.wanted = wanted;
    if (wanted) {
      await this.acquire();
    } else {
      await this.release();
    }
  }

  private async acquire() {
    if (!this.wanted || !this.isSupported()) return;
    if (document.hidden) return;
    if (this.sentinel && !this.sentinel.released) return;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.sentinel = null;
      });
    } catch {
      // Ignore user-gesture or battery-saver denials
    }
  }

  private async release() {
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // ignore
      }
      this.sentinel = null;
    }
  }

  private handleVisibility = () => {
    if (!document.hidden && this.wanted) {
      void this.acquire();
    }
  };
}

export const wakeLockController = new WakeLockController();
