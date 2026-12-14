import React from 'react';
import { Minus, Plus, X } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { useAppStore } from '../store/useAppStore';

const SPEED_PRESETS = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

export const SpeedSheet: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const rate = useAppStore((s) => s.rate);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const nudge = (delta: number) => {
    audioEngine.setRate(rate + delta);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Playback speed settings"
        className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-6 shadow-2xl space-y-5"
        style={{
          backgroundColor: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold">Playback speed</h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              Saved per book · pitch preservation active
            </p>
          </div>
          <button
            type="button"
            aria-label="Close speed settings"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Large numeric readout + 0.05 step buttons */}
        <div className="flex items-center justify-between gap-4">
          <button
            type="button"
            aria-label="Decrease speed by 0.05"
            onClick={() => nudge(-0.05)}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            <Minus className="w-5 h-5" />
          </button>

          <div className="text-3xl font-semibold tabular-nums tracking-tight">
            {rate.toFixed(2)}×
          </div>

          <button
            type="button"
            aria-label="Increase speed by 0.05"
            onClick={() => nudge(0.05)}
            className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            <Plus className="w-5 h-5" />
          </button>
        </div>

        <input
          type="range"
          aria-label="Playback speed slider"
          min={0.5}
          max={3.5}
          step={0.05}
          value={rate}
          onChange={(e) => audioEngine.setRate(Number(e.target.value))}
          className="folio-slider w-full"
        />

        {/* Quick presets */}
        <div className="grid grid-cols-4 gap-2">
          {SPEED_PRESETS.map((p) => {
            const active = Math.abs(rate - p) < 0.01;
            return (
              <button
                key={p}
                type="button"
                onClick={() => audioEngine.setRate(p)}
                className="min-h-[44px] rounded-xl text-sm font-medium tabular-nums transition-colors cursor-pointer"
                style={{
                  backgroundColor: active ? 'var(--accent)' : 'var(--surface-elevated)',
                  color: active ? 'var(--accent-fg)' : 'var(--text-primary)',
                }}
              >
                {p.toFixed(2).replace(/\.?0+$/, '')}×
              </button>
            );
          })}
        </div>

        {/* Silence skipping from transcript gaps (PDF p.9) */}
        <div className="pt-4 border-t space-y-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium">Skip transcript silences</div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Jumps across long pauses detected in transcript gaps only
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.silenceSkipEnabled}
              onChange={(e) => updateSettings({ silenceSkipEnabled: e.target.checked })}
              className="w-5 h-5 accent-current cursor-pointer"
            />
          </label>

          {settings.silenceSkipEnabled && (
            <div className="space-y-1">
              <div className="flex justify-between text-xs" style={{ color: 'var(--text-muted)' }}>
                <span>Minimum pause threshold</span>
                <span className="tabular-nums">
                  {(settings.silenceSkipThresholdMs / 1000).toFixed(1)} s
                </span>
              </div>
              <input
                type="range"
                min={600}
                max={4000}
                step={200}
                value={settings.silenceSkipThresholdMs}
                onChange={(e) =>
                  updateSettings({ silenceSkipThresholdMs: Number(e.target.value) })
                }
                className="folio-slider w-full"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
