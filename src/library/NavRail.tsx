import React from 'react';
import { Home, Library, Plus, Search, Settings } from 'lucide-react';
import { useAppStore, type ActiveScreen } from '../store/useAppStore';

interface NavItem {
  id: 'home' | 'library' | 'search' | 'settings';
  label: string;
  icon: React.FC<{ className?: string; strokeWidth?: number }>;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'library', label: 'Library', icon: Library },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'settings', label: 'Settings', icon: Settings },
];

/**
 * Material 3 Navigation Rail on tablets/desktop (>= 600px) and
 * compact flat bottom navigation bar on phones (< 600px) (Plan §7).
 */
export const NavRail: React.FC = () => {
  const screen = useAppStore((s) => s.screen);
  const previousBrowseScreen = useAppStore((s) => s.previousBrowseScreen);
  const setScreen = useAppStore((s) => s.setScreen);
  const setOpenSheet = useAppStore((s) => s.setOpenSheet);

  const activeNav: ActiveScreen = screen === 'detail' ? previousBrowseScreen : screen;

  return (
    <>
      {/* Desktop / Tablet Left Navigation Rail (>= 600px) */}
      <nav
        aria-label="Primary navigation"
        className="hidden min-[600px]:flex flex-col items-center w-[84px] shrink-0 py-5 gap-2 border-r select-none"
        style={{
          backgroundColor: 'var(--md-surface-container-low)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div
          className="text-lg font-semibold tracking-tight mb-3"
          style={{ fontFamily: 'var(--font-lyrics)', color: 'var(--md-on-surface)' }}
        >
          Folio
        </div>

        <button
          type="button"
          onClick={() => setOpenSheet('import')}
          aria-label="Add audiobooks"
          title="Scan folder or add book"
          className="w-14 h-14 rounded-2xl flex items-center justify-center mb-4 transition-colors cursor-pointer"
          style={{
            backgroundColor: 'var(--md-primary-container)',
            color: 'var(--md-on-primary-container)',
          }}
        >
          <Plus className="w-6 h-6" strokeWidth={2} />
        </button>

        <div className="flex flex-col items-center gap-3 w-full px-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setScreen(item.id)}
                aria-current={active ? 'page' : undefined}
                className="w-full min-h-[56px] flex flex-col items-center justify-center gap-1 cursor-pointer group"
              >
                <span
                  className="w-14 h-8 rounded-2xl flex items-center justify-center transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--md-secondary-container)' : 'transparent',
                    color: active
                      ? 'var(--md-on-secondary-container)'
                      : 'var(--md-on-surface-variant)',
                  }}
                >
                  <Icon className="w-5 h-5" strokeWidth={active ? 2.1 : 1.75} />
                </span>
                <span
                  className="text-[11px] font-medium"
                  style={{
                    color: active ? 'var(--md-on-surface)' : 'var(--md-on-surface-variant)',
                  }}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Phone Compact Bottom Navigation Bar (< 600px) */}
      <nav
        aria-label="Primary navigation"
        className="min-[600px]:hidden fixed bottom-0 inset-x-0 z-30 h-16 border-t flex items-center justify-around px-2 select-none"
        style={{
          backgroundColor: 'var(--md-surface-container)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setScreen(item.id)}
              aria-current={active ? 'page' : undefined}
              className="flex-1 min-h-[48px] flex flex-col items-center justify-center gap-0.5 cursor-pointer"
            >
              <span
                className="w-14 h-7 rounded-2xl flex items-center justify-center transition-colors"
                style={{
                  backgroundColor: active ? 'var(--md-secondary-container)' : 'transparent',
                  color: active
                    ? 'var(--md-on-secondary-container)'
                    : 'var(--md-on-surface-variant)',
                }}
              >
                <Icon className="w-5 h-5" strokeWidth={active ? 2.1 : 1.75} />
              </span>
              <span
                className="text-[11px] font-medium"
                style={{
                  color: active ? 'var(--md-on-surface)' : 'var(--md-on-surface-variant)',
                }}
              >
                {item.label}
              </span>
            </button>
          );
        })}
      </nav>
    </>
  );
};
