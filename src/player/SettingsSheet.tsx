import React, { useRef, useState } from 'react';
import {
  Download,
  Headphones,
  Minus,
  Plus,
  Sliders,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { exportBackupJson, importBackupJson, triggerDownload } from '../storage/backup';
import { useAppStore } from '../store/useAppStore';
import { PWAInstallButton } from '../pwa/PWAInstallButton';
import type {
  BookFontFamily,
  HighlightUnit,
  ScrollMode,
  ThemeId,
  TrailMode,
} from '../types/models';

type SettingsTab = 'display' | 'audio' | 'sync' | 'tools';

interface SettingsSheetProps {
  initialTab?: SettingsTab;
  onClose: () => void;
}

const THEMES: Array<{ id: ThemeId; label: string; swatch: string }> = [
  { id: 'cover-tint', label: 'Cover tint', swatch: '#4B4A4F' },
  { id: 'reader-green', label: 'Reader green', swatch: '#1F2622' },
  { id: 'sepia', label: 'Sepia', swatch: '#F4ECD8' },
  { id: 'light', label: 'Light', swatch: '#F7F7F5' },
  { id: 'oled', label: 'OLED black', swatch: '#000000' },
  { id: 'auto', label: 'Auto (time)', swatch: 'linear-gradient(135deg, #F7F7F5 50%, #1F2622 50%)' },
];

export const SettingsSheet: React.FC<SettingsSheetProps> = ({
  initialTab = 'display',
  onClose,
}) => {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const activeBook = useAppStore((s) => s.activeBook);
  const setBookCalibration = useAppStore((s) => s.setBookCalibration);
  const volume = useAppStore((s) => s.volume);
  const activeCorrections = useAppStore((s) => s.activeCorrections);
  const addNameCorrection = useAppStore((s) => s.addNameCorrection);
  const deleteNameCorrection = useAppStore((s) => s.deleteNameCorrection);
  const activeCharacterNotes = useAppStore((s) => s.activeCharacterNotes);
  const saveCharacterNote = useAppStore((s) => s.saveCharacterNote);
  const deleteCharacterNote = useAppStore((s) => s.deleteCharacterNote);
  const refreshLibrary = useAppStore((s) => s.refreshLibrary);
  const showToast = useAppStore((s) => s.showToast);

  // Two-point drift calibration (PDF p.7: t' = a*t + b)
  const [point1, setPoint1] = useState<{ rawMs: number; offsetMs: number } | null>(null);
  const [point2, setPoint2] = useState<{ rawMs: number; offsetMs: number } | null>(null);

  // Name correction form
  const [fromName, setFromName] = useState('');
  const [toName, setToName] = useState('');

  // Character note form
  const [charName, setCharName] = useState('');
  const [charText, setCharText] = useState('');

  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const nudgeOffset = (delta: number) => {
    if (!activeBook) return;
    void setBookCalibration((activeBook.offsetMs || 0) + delta, activeBook.driftSlope ?? 1);
  };

  const applyTwoPointDrift = () => {
    if (!activeBook || !point1 || !point2) return;
    const dt = point2.rawMs - point1.rawMs;
    if (Math.abs(dt) < 10_000) {
      showToast('Pick two points at least 10 seconds apart');
      return;
    }
    const y1 = point1.rawMs + point1.offsetMs;
    const y2 = point2.rawMs + point2.offsetMs;
    const slope = (y2 - y1) / dt;
    const intercept = Math.round(y1 - slope * point1.rawMs);
    void setBookCalibration(intercept, Number(slope.toFixed(6)));
    showToast(`Applied linear drift: a=${slope.toFixed(5)}, b=${intercept}ms`);
  };

  const handleExportBackup = async () => {
    const json = await exportBackupJson();
    triggerDownload(
      `folio-backup-${new Date().toISOString().slice(0, 10)}.json`,
      json,
      'application/json'
    );
    showToast('Backup exported as JSON');
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = await importBackupJson(text);
      await refreshLibrary();
      showToast(
        `Restored ${res.progressCount} progress records and ${res.bookmarkCount} bookmarks`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to restore backup');
    }
    e.target.value = '';
  };

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: 'display', label: 'Appearance' },
    { id: 'audio', label: 'Audio' },
    { id: 'sync', label: 'Sync' },
    { id: 'tools', label: 'Tools' },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Reader and audio settings"
        className="w-full sm:max-w-lg max-h-[90vh] flex flex-col rounded-t-3xl sm:rounded-2xl shadow-2xl overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 pt-4 pb-3 border-b shrink-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2">
            {tab === 'audio' ? (
              <Headphones className="w-5 h-5" />
            ) : (
              <Sliders className="w-5 h-5" />
            )}
            <h3 className="text-base font-semibold">
              {tab === 'audio' ? 'Audio settings' : 'Reader settings'}
            </h3>
          </div>
          <button
            type="button"
            aria-label="Close settings"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab strip */}
        <div className="px-5 pt-3 pb-2 shrink-0">
          <div
            className="grid grid-cols-4 gap-1 p-1 rounded-xl"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className="min-h-[38px] rounded-lg text-xs font-medium transition-colors cursor-pointer"
                style={{
                  backgroundColor: tab === t.id ? 'var(--accent)' : 'transparent',
                  color: tab === t.id ? 'var(--accent-fg)' : 'var(--text-muted)',
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto folio-scroll px-5 py-4 space-y-5">
          {/* APPEARANCE & READING TAB */}
          {tab === 'display' && (
            <>
              <div className="space-y-2.5">
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Theme
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {THEMES.map((th) => {
                    const active = settings.theme === th.id;
                    return (
                      <button
                        key={th.id}
                        type="button"
                        onClick={() => updateSettings({ theme: th.id })}
                        className="min-h-[48px] px-2.5 py-2 rounded-xl flex items-center gap-2 text-xs font-medium text-left transition-colors cursor-pointer"
                        style={{
                          backgroundColor: 'var(--surface-elevated)',
                          border: active
                            ? '2px solid var(--text-primary)'
                            : '1px solid var(--border-subtle)',
                        }}
                      >
                        <span
                          className="w-4 h-4 rounded-full shrink-0 border border-white/25"
                          style={{ background: th.swatch }}
                        />
                        <span className="truncate">{th.label}</span>
                      </button>
                    );
                  })}
                </div>
                <label className="flex items-center justify-between pt-2 text-sm cursor-pointer">
                  <div>
                    <div>Dynamic color from cover</div>
                    <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      Material tonal palette from active book art
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.dynamicColorEnabled}
                    onChange={(e) => updateSettings({ dynamicColorEnabled: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <div className="pt-1 space-y-1.5">
                  <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Material contrast
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(['standard', 'medium', 'high'] as const).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => updateSettings({ contrastLevel: lvl })}
                        className="min-h-[38px] rounded-xl text-xs font-medium capitalize cursor-pointer"
                        style={{
                          backgroundColor:
                            settings.contrastLevel === lvl
                              ? 'var(--accent)'
                              : 'var(--surface-elevated)',
                          color:
                            settings.contrastLevel === lvl
                              ? 'var(--accent-fg)'
                              : 'var(--text-primary)',
                        }}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-center justify-between pt-1 text-sm cursor-pointer">
                  <span>Higher contrast dim text</span>
                  <input
                    type="checkbox"
                    checked={settings.highContrast}
                    onChange={(e) => updateSettings({ highContrast: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between pt-1 text-sm cursor-pointer">
                  <span>Clean chapter titles (Ch 12 · Title)</span>
                  <input
                    type="checkbox"
                    checked={settings.displayCleanChapterTitles}
                    onChange={(e) => updateSettings({ displayCleanChapterTitles: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>
              </div>

              {/* Lyrics Mode Settings */}
              <div className="pt-4 border-t space-y-3" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Lyrics mode
                </div>
                <div className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span>Type size</span>
                    <span className="tabular-nums">{settings.lyricsFontSize} px</span>
                  </div>
                  <input
                    type="range"
                    min={32}
                    max={64}
                    step={2}
                    value={settings.lyricsFontSize}
                    onChange={(e) => updateSettings({ lyricsFontSize: Number(e.target.value) })}
                    className="folio-slider w-full"
                  />
                </div>
                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Regroup cues by sentence</span>
                  <input
                    type="checkbox"
                    checked={settings.lyricsRegroupSentences}
                    onChange={(e) => updateSettings({ lyricsRegroupSentences: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="flex items-center justify-between text-sm cursor-pointer">
                    <span>Word pop</span>
                    <input
                      type="checkbox"
                      checked={settings.lyricsWordPop}
                      onChange={(e) => updateSettings({ lyricsWordPop: e.target.checked })}
                      className="w-5 h-5 accent-current cursor-pointer"
                    />
                  </label>
                  <label className="flex items-center justify-between text-sm cursor-pointer">
                    <span>Word glow</span>
                    <input
                      type="checkbox"
                      checked={settings.lyricsWordGlow}
                      onChange={(e) => updateSettings({ lyricsWordGlow: e.target.checked })}
                      className="w-5 h-5 accent-current cursor-pointer"
                    />
                  </label>
                </div>
              </div>

              {/* Book Mode Settings */}
              <div className="pt-4 border-t space-y-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Book mode
                </div>

                {/* Font family */}
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'system', label: 'System Sans' },
                      { id: 'serif', label: 'EB Garamond' },
                      { id: 'dyslexia', label: 'Dyslexia-friendly' },
                    ] as Array<{ id: BookFontFamily; label: string }>
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => updateSettings({ bookFontFamily: f.id })}
                      className="min-h-[42px] px-2 rounded-xl text-xs font-medium cursor-pointer"
                      style={{
                        backgroundColor:
                          settings.bookFontFamily === f.id
                            ? 'var(--accent)'
                            : 'var(--surface-elevated)',
                        color:
                          settings.bookFontFamily === f.id
                            ? 'var(--accent-fg)'
                            : 'var(--text-primary)',
                      }}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                {/* Type size, line spacing, column width */}
                <div className="space-y-2.5">
                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span>Font size</span>
                      <span className="tabular-nums">{settings.bookFontSize} px</span>
                    </div>
                    <input
                      type="range"
                      min={15}
                      max={28}
                      step={1}
                      value={settings.bookFontSize}
                      onChange={(e) => updateSettings({ bookFontSize: Number(e.target.value) })}
                      className="folio-slider w-full"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span>Line spacing</span>
                      <span className="tabular-nums">{settings.bookLineHeight.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={1.4}
                      max={2.15}
                      step={0.05}
                      value={settings.bookLineHeight}
                      onChange={(e) => updateSettings({ bookLineHeight: Number(e.target.value) })}
                      className="folio-slider w-full"
                    />
                  </div>
                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span>Column width</span>
                      <span className="tabular-nums">{settings.bookColumnWidth} ch</span>
                    </div>
                    <input
                      type="range"
                      min={55}
                      max={78}
                      step={1}
                      value={settings.bookColumnWidth}
                      onChange={(e) => updateSettings({ bookColumnWidth: Number(e.target.value) })}
                      className="folio-slider w-full"
                    />
                  </div>
                </div>

                {/* Highlight unit */}
                <div>
                  <div className="text-xs mb-1.5" style={{ color: 'var(--text-muted)' }}>
                    Highlight unit
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {(['line', 'sentence', 'paragraph', 'none'] as HighlightUnit[]).map((u) => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => updateSettings({ bookHighlightUnit: u })}
                        className="min-h-[38px] rounded-xl text-xs font-medium capitalize cursor-pointer"
                        style={{
                          backgroundColor:
                            settings.bookHighlightUnit === u
                              ? 'var(--accent)'
                              : 'var(--surface-elevated)',
                          color:
                            settings.bookHighlightUnit === u
                              ? 'var(--accent-fg)'
                              : 'var(--text-primary)',
                        }}
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Trail & Scroll modes */}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="text-xs mb-1.5" style={{ color: 'var(--text-muted)' }}>
                      Reading trail
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: 'sentence-start', label: 'Sentence' },
                          { id: 'word', label: 'Word only' },
                        ] as Array<{ id: TrailMode; label: string }>
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => updateSettings({ bookTrailMode: m.id })}
                          className="min-h-[38px] rounded-lg text-xs font-medium cursor-pointer"
                          style={{
                            backgroundColor:
                              settings.bookTrailMode === m.id
                                ? 'var(--accent)'
                                : 'var(--surface-elevated)',
                            color:
                              settings.bookTrailMode === m.id
                                ? 'var(--accent-fg)'
                                : 'var(--text-primary)',
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs mb-1.5" style={{ color: 'var(--text-muted)' }}>
                      Scrolling
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {(
                        [
                          { id: 'follow', label: 'Follow' },
                          { id: 'page-turn', label: 'Page-turn' },
                        ] as Array<{ id: ScrollMode; label: string }>
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => updateSettings({ bookScrollMode: m.id })}
                          className="min-h-[38px] rounded-lg text-xs font-medium cursor-pointer"
                          style={{
                            backgroundColor:
                              settings.bookScrollMode === m.id
                                ? 'var(--accent)'
                                : 'var(--surface-elevated)',
                            color:
                              settings.bookScrollMode === m.id
                                ? 'var(--accent-fg)'
                                : 'var(--text-primary)',
                          }}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Two-column spread in landscape</span>
                  <input
                    type="checkbox"
                    checked={settings.bookTwoColumn}
                    onChange={(e) => updateSettings({ bookTwoColumn: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Auto-resume following after 8 s idle</span>
                  <input
                    type="checkbox"
                    checked={settings.bookAutoResumeIdle}
                    onChange={(e) => updateSettings({ bookAutoResumeIdle: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Focus ruler guide</span>
                  <input
                    type="checkbox"
                    checked={settings.bookFocusRuler}
                    onChange={(e) => updateSettings({ bookFocusRuler: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>
              </div>
            </>
          )}

          {/* AUDIO SETTINGS TAB (Headphones button) */}
          {tab === 'audio' && (
            <div className="space-y-4">
              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span>Player volume</span>
                  <span className="tabular-nums">{Math.round(volume * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={volume}
                  onChange={(e) => audioEngine.setVolume(Number(e.target.value))}
                  className="folio-slider w-full"
                />
              </div>

              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span>Audio boost (Web Audio gain)</span>
                  <span className="tabular-nums">+{settings.boostDb} dB</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={12}
                  step={1}
                  value={settings.boostDb}
                  onChange={(e) => updateSettings({ boostDb: Number(e.target.value) })}
                  className="folio-slider w-full"
                />
              </div>

              <div className="grid grid-cols-2 gap-3 pt-2 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                <label className="text-xs space-y-1">
                  <span style={{ color: 'var(--text-muted)' }}>Skip back (sec)</span>
                  <select
                    value={settings.skipBackSec}
                    onChange={(e) => updateSettings({ skipBackSec: Number(e.target.value) })}
                    className="w-full h-10 rounded-xl px-3 bg-black/25 border text-sm"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  >
                    {[5, 10, 15, 30, 45, 60].map((s) => (
                      <option key={s} value={s} className="bg-zinc-900">
                        {s} s
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs space-y-1">
                  <span style={{ color: 'var(--text-muted)' }}>Skip forward (sec)</span>
                  <select
                    value={settings.skipForwardSec}
                    onChange={(e) => updateSettings({ skipForwardSec: Number(e.target.value) })}
                    className="w-full h-10 rounded-xl px-3 bg-black/25 border text-sm"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  >
                    {[5, 10, 15, 30, 45, 60].map((s) => (
                      <option key={s} value={s} className="bg-zinc-900">
                        {s} s
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="space-y-3 pt-2 border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <div>
                    <div>Smart rewind on resume</div>
                    <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      0 s after short pause, up to {settings.smartRewindMaxSec} s after a day
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.smartRewindEnabled}
                    onChange={(e) => updateSettings({ smartRewindEnabled: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                {settings.smartRewindEnabled && (
                  <input
                    type="range"
                    aria-label="Maximum smart rewind seconds"
                    min={3}
                    max={30}
                    step={1}
                    value={settings.smartRewindMaxSec}
                    onChange={(e) => updateSettings({ smartRewindMaxSec: Number(e.target.value) })}
                    className="folio-slider w-full"
                  />
                )}

                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Keep screen on while reading</span>
                  <input
                    type="checkbox"
                    checked={settings.keepScreenOn}
                    onChange={(e) => updateSettings({ keepScreenOn: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <label className="flex items-center justify-between text-sm cursor-pointer">
                  <span>Pause automatically at chapter end</span>
                  <input
                    type="checkbox"
                    checked={settings.pauseAtChapterEnd}
                    onChange={(e) => updateSettings({ pauseAtChapterEnd: e.target.checked })}
                    className="w-5 h-5 accent-current cursor-pointer"
                  />
                </label>

                <div>
                  <div className="text-xs mb-1.5" style={{ color: 'var(--text-muted)' }}>
                    Headset / lock-screen next &amp; previous buttons
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { id: 'skip', label: `Skip ${settings.skipBackSec}/${settings.skipForwardSec} s` },
                        { id: 'chapter', label: 'Prev / Next chapter' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => updateSettings({ headsetButtonsMode: opt.id })}
                        className="min-h-[42px] rounded-xl text-xs font-medium cursor-pointer"
                        style={{
                          backgroundColor:
                            settings.headsetButtonsMode === opt.id
                              ? 'var(--accent)'
                              : 'var(--surface-elevated)',
                          color:
                            settings.headsetButtonsMode === opt.id
                              ? 'var(--accent-fg)'
                              : 'var(--text-primary)',
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SYNC & DRIFT CALIBRATION TAB (PDF p.7) */}
          {tab === 'sync' && (
            <div className="space-y-5">
              <div className="space-y-2.5">
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Transcript offset nudge
                </div>
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Positive offset makes highlights appear earlier; negative makes them appear later.
                </p>
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => nudgeOffset(-250)}
                    className="min-h-[44px] px-3 rounded-xl text-xs font-medium tabular-nums cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    -250
                  </button>
                  <button
                    type="button"
                    onClick={() => nudgeOffset(-50)}
                    aria-label="Nudge offset -50 milliseconds"
                    className="min-h-[44px] px-3 inline-flex items-center gap-1 rounded-xl text-xs font-medium tabular-nums cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    <Minus className="w-3.5 h-3.5" />
                    50 ms
                  </button>
                  <div className="text-base font-semibold tabular-nums min-w-[76px] text-center">
                    {(activeBook?.offsetMs ?? 0) >= 0 ? '+' : ''}
                    {activeBook?.offsetMs ?? 0} ms
                  </div>
                  <button
                    type="button"
                    onClick={() => nudgeOffset(50)}
                    aria-label="Nudge offset +50 milliseconds"
                    className="min-h-[44px] px-3 inline-flex items-center gap-1 rounded-xl text-xs font-medium tabular-nums cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    50 ms
                  </button>
                  <button
                    type="button"
                    onClick={() => nudgeOffset(250)}
                    className="min-h-[44px] px-3 rounded-xl text-xs font-medium tabular-nums cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    +250
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void setBookCalibration(0, 1)}
                  className="text-xs underline cursor-pointer"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Reset offset &amp; drift to zero
                </button>
              </div>

              {/* Two-point linear drift calibration: t' = a*t + b (PDF p.7) */}
              <div className="pt-4 border-t space-y-3" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Two-point drift correction (t&apos; = a·t + b)
                </div>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  If transcript drift grows across a long audiobook, nudge to match near the start and capture Point 1, then seek near the end, nudge again, capture Point 2, and apply.
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setPoint1({
                        rawMs: audioEngine.getCurrentMs(),
                        offsetMs: activeBook?.offsetMs ?? 0,
                      })
                    }
                    className="min-h-[44px] px-3 rounded-xl text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    {point1 ? `Pt 1: ${point1.offsetMs} ms` : 'Capture Point 1'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setPoint2({
                        rawMs: audioEngine.getCurrentMs(),
                        offsetMs: activeBook?.offsetMs ?? 0,
                      })
                    }
                    className="min-h-[44px] px-3 rounded-xl text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    {point2 ? `Pt 2: ${point2.offsetMs} ms` : 'Capture Point 2'}
                  </button>
                </div>
                <div className="flex items-center justify-between text-xs" style={{ color: 'var(--text-dim)' }}>
                  <span className="tabular-nums">
                    Active slope a = {(activeBook?.driftSlope ?? 1).toFixed(5)}
                  </span>
                  <button
                    type="button"
                    disabled={!point1 || !point2}
                    onClick={applyTwoPointDrift}
                    className="min-h-[38px] px-3.5 rounded-xl font-medium disabled:opacity-40 cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    Compute drift
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* TOOLS TAB: Name Corrections, Character Notes, Backup/Restore, Install PWA */}
          {tab === 'tools' && (
            <div className="space-y-5">
              {/* Name corrections without editing source (PDF p.9) */}
              <div className="space-y-2.5">
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Name corrections (applied live, source unchanged)
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!fromName.trim() || !toName.trim()) return;
                    void addNameCorrection(fromName, toName);
                    setFromName('');
                    setToName('');
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={fromName}
                    onChange={(e) => setFromName(e.target.value)}
                    placeholder="e.g. Sonny"
                    className="flex-1 min-w-0 h-10 rounded-xl px-3 text-xs bg-black/25 border"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                  <span className="text-xs opacity-60">→</span>
                  <input
                    type="text"
                    value={toName}
                    onChange={(e) => setToName(e.target.value)}
                    placeholder="e.g. Sunny"
                    className="flex-1 min-w-0 h-10 rounded-xl px-3 text-xs bg-black/25 border"
                    style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                  />
                  <button
                    type="submit"
                    className="min-h-[40px] px-3.5 rounded-xl text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    Add
                  </button>
                </form>

                {activeCorrections.length > 0 && (
                  <div className="space-y-1.5">
                    {activeCorrections.map((nc) => (
                      <div
                        key={nc.id}
                        className="flex items-center justify-between px-3 py-2 rounded-xl text-xs"
                        style={{ backgroundColor: 'var(--surface-elevated)' }}
                      >
                        <span>
                          {nc.from} → <strong>{nc.to}</strong>
                        </span>
                        <button
                          type="button"
                          aria-label={`Remove correction ${nc.from}`}
                          onClick={() => void deleteNameCorrection(nc.id)}
                          className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Character notes (PDF p.9) */}
              <div className="pt-4 border-t space-y-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Character notes (dotted underline in Book mode)
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!charName.trim() || !charText.trim()) return;
                    void saveCharacterNote(charName, charText);
                    setCharName('');
                    setCharText('');
                  }}
                  className="space-y-2"
                >
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={charName}
                      onChange={(e) => setCharName(e.target.value)}
                      placeholder="Character name"
                      className="w-36 h-10 rounded-xl px-3 text-xs bg-black/25 border"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                    />
                    <input
                      type="text"
                      value={charText}
                      onChange={(e) => setCharText(e.target.value)}
                      placeholder="Your note..."
                      className="flex-1 min-w-0 h-10 rounded-xl px-3 text-xs bg-black/25 border"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
                    />
                    <button
                      type="submit"
                      className="min-h-[40px] px-3.5 rounded-xl text-xs font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      Save
                    </button>
                  </div>
                </form>

                {activeCharacterNotes.map((cn) => (
                  <div
                    key={cn.id}
                    className="flex items-start justify-between gap-2 px-3 py-2 rounded-xl text-xs"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    <div>
                      <div className="font-semibold">{cn.name}</div>
                      <div style={{ color: 'var(--text-muted)' }}>{cn.note}</div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Delete note for ${cn.name}`}
                      onClick={() => void deleteCharacterNote(cn.id)}
                      className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/10 shrink-0 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {/* JSON Backup & Restore (PDF p.9) */}
              <div className="pt-4 border-t space-y-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                  Backup &amp; restore (progress, notes, settings)
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => void handleExportBackup()}
                    className="min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-2 text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    <Download className="w-4 h-4" />
                    <span>Export JSON</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => restoreInputRef.current?.click()}
                    className="min-h-[44px] px-3 rounded-xl inline-flex items-center justify-center gap-2 text-xs font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--surface-elevated)' }}
                  >
                    <Upload className="w-4 h-4" />
                    <span>Restore JSON</span>
                  </button>
                  <input
                    ref={restoreInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={(e) => void handleRestoreFile(e)}
                    className="hidden"
                  />
                </div>

                <div className="pt-2">
                  <PWAInstallButton />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
