import React, { useEffect, useMemo } from 'react';
import { registerSW } from 'virtual:pwa-register';
import { useAppStore } from './store/useAppStore';
import { buildMaterialCssVars, DEFAULT_FOLIO_SEED } from './theme/dynamicColor';
import { NavRail } from './library/NavRail';
import { LibraryScreen } from './library/LibraryScreen';
import { BookDetail } from './library/BookDetail';
import { MiniPlayer } from './library/MiniPlayer';
import { PlayerScreen } from './player/PlayerScreen';
import { OfflineIndicator } from './pwa/PWAInstallButton';

export default function App() {
  const initialized = useAppStore((s) => s.initialized);
  const init = useAppStore((s) => s.init);
  const screen = useAppStore((s) => s.screen);
  const detailBookId = useAppStore((s) => s.detailBookId);
  const settings = useAppStore((s) => s.settings);
  const activeBook = useAppStore((s) => s.activeBook);
  const books = useAppStore((s) => s.books);
  const toastMessage = useAppStore((s) => s.toastMessage);

  // Register Workbox PWA app-shell service worker once
  useEffect(() => {
    try {
      registerSW({ immediate: true });
    } catch {
      // ignore if SW blocked in sandbox
    }
  }, []);

  useEffect(() => {
    void init();
  }, [init]);

  // Android back gesture closes open sheet -> focus mode -> detail/player -> home
  useEffect(() => {
    const onPopState = () => {
      const state = useAppStore.getState();
      if (state.openSheet) {
        useAppStore.setState({ openSheet: null });
      } else if (state.focusMode) {
        useAppStore.setState({ focusMode: false });
      } else if (state.screen === 'player' || state.screen === 'detail') {
        state.goToLibrary();
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Resolve reading theme (keeps Reader green, Sepia, Light, OLED available cleanly)
  const resolvedTheme = useMemo(() => {
    if (settings.theme === 'auto') {
      const hour = new Date().getHours();
      if (hour >= 7 && hour < 18) return 'light';
      if (hour >= 18 && hour < 21) return 'sepia';
      return 'reader-green';
    }
    return settings.theme;
  }, [settings.theme]);

  // Pick the seed color for Material Dynamic Color:
  // On Book Detail use that book's cover seed; otherwise use the active book's cover seed.
  const activeSeedColor = useMemo(() => {
    if (screen === 'detail' && detailBookId) {
      const detailBook = books.find((b) => b.id === detailBookId);
      if (detailBook?.coverSeed) return detailBook.coverSeed;
    }
    if (activeBook?.coverSeed) return activeBook.coverSeed;
    return DEFAULT_FOLIO_SEED;
  }, [activeBook?.coverSeed, books, detailBookId, screen]);

  // Apply Material 3 tonal dynamic color CSS variables when enabled and not overridden
  // by an explicit fixed reading theme (Reader green, Sepia, OLED) in Book mode (Plan §5).
  const rootStyle = useMemo<React.CSSProperties>(() => {
    const isFixedReadingTheme =
      resolvedTheme === 'reader-green' ||
      resolvedTheme === 'sepia' ||
      resolvedTheme === 'oled';

    if (settings.dynamicColorEnabled && !isFixedReadingTheme) {
      const isDark = resolvedTheme !== 'light';
      const vars = buildMaterialCssVars(
        activeSeedColor,
        isDark,
        settings.contrastLevel || 'standard'
      );
      return {
        ...(vars as React.CSSProperties),
        backgroundColor: vars['--md-surface'],
        color: vars['--md-on-surface'],
      };
    }

    return {
      backgroundColor: 'var(--md-surface, var(--bg-primary))',
      color: 'var(--md-on-surface, var(--text-primary))',
    };
  }, [activeSeedColor, resolvedTheme, settings.contrastLevel, settings.dynamicColorEnabled]);

  // Sync theme-color meta tag for standalone Android status bar
  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    const bg = (rootStyle as Record<string, string>)['--md-surface'];
    if (bg) {
      meta.setAttribute('content', bg);
      return;
    }
    const colorMap: Record<string, string> = {
      'cover-tint': '#141513',
      'reader-green': '#1F2622',
      sepia: '#F4ECD8',
      light: '#F8F9F6',
      oled: '#000000',
    };
    meta.setAttribute('content', colorMap[resolvedTheme] ?? '#141513');
  }, [resolvedTheme, rootStyle]);

  return (
    <div
      data-theme={resolvedTheme}
      data-high-contrast={settings.highContrast ? 'true' : 'false'}
      style={rootStyle}
      className="folio-theme-root h-full w-full overflow-hidden"
    >
      {!initialized ? (
        <div className="h-full w-full flex flex-col items-center justify-center gap-3">
          <div
            className="text-3xl font-semibold tracking-tight"
            style={{ fontFamily: 'var(--font-lyrics)' }}
          >
            Folio
          </div>
          <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
            Opening library...
          </div>
        </div>
      ) : screen === 'player' ? (
        <PlayerScreen />
      ) : (
        <div className="h-full w-full flex overflow-hidden">
          <NavRail />
          <div className="flex-1 min-w-0 h-full overflow-hidden relative">
            {screen === 'detail' && detailBookId ? (
              <BookDetail bookId={detailBookId} />
            ) : (
              <LibraryScreen />
            )}
          </div>
          <MiniPlayer />
        </div>
      )}

      {/* Flat Material snackbar toast */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed top-5 left-1/2 -translate-x-1/2 z-[60] rounded-2xl px-4 py-2.5 text-xs font-semibold"
          style={{
            backgroundColor: 'var(--md-on-surface)',
            color: 'var(--md-surface)',
          }}
        >
          {toastMessage}
        </div>
      )}

      <OfflineIndicator />
    </div>
  );
}
