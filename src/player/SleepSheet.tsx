import React, { useEffect, useMemo, useState } from 'react';
import { Moon, Plus, X } from 'lucide-react';
import { audioEngine } from '../audio/AudioEngine';
import { sleepTimer, type SleepTimerSnapshot } from '../audio/sleepTimer';
import { syncClock } from '../sync/SyncClock';
import { wordIndex } from '../sync/wordIndex';
import { useAppStore } from '../store/useAppStore';
import { formatTimecode } from '../utils/format';

const MINUTE_PRESETS = [5, 10, 15, 30, 45, 60];

export const SleepSheet: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const activeChapters = useAppStore((s) => s.activeChapters);
  const activeChapterIndex = useAppStore((s) => s.activeChapterIndex);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const showToast = useAppStore((s) => s.showToast);

  const [snap, setSnap] = useState<SleepTimerSnapshot>(() =>
    sleepTimer.getSnapshot(audioEngine.getCurrentMs(), audioEngine.getRate())
  );

  useEffect(() => {
    return sleepTimer.subscribe(setSnap);
  }, []);

  // "What did I miss" sentences around where the sleep timer stopped (PDF p.9)
  const missedSentences = useMemo(() => {
    if (snap.lastStoppedAtAudioMs === null) return [];
    const synced = syncClock.getSyncedTimeMs(snap.lastStoppedAtAudioMs);
    return wordIndex.getSentencesAround(synced, 5);
  }, [snap.lastStoppedAtAudioMs]);

  const handleEndOfChapter = () => {
    const chap = activeChapters[activeChapterIndex];
    if (!chap) return;
    sleepTimer.startEndOfChapter(chap.endMs);
    showToast('Sleep timer set for end of chapter');
  };

  const handleEndOfSentence = () => {
    const wIdx = wordIndex.locate(syncClock.getSyncedTimeMs());
    const sent = wIdx >= 0 ? wordIndex.getSentenceBounds(wIdx) : null;
    if (!sent) {
      showToast('No active sentence detected');
      return;
    }
    sleepTimer.startEndOfSentence(sent.endMs);
    showToast('Sleep timer set for end of sentence');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label="Sleep timer"
        className="w-full sm:max-w-md max-h-[88vh] overflow-y-auto folio-scroll rounded-t-3xl sm:rounded-2xl p-6 shadow-2xl space-y-5"
        style={{
          backgroundColor: 'var(--bg-primary)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <Moon className="w-5 h-5" />
            <h3 className="text-base font-semibold">Sleep timer</h3>
          </div>
          <button
            type="button"
            aria-label="Close sleep timer"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Active countdown panel */}
        {snap.mode !== 'off' && (
          <div
            className="rounded-2xl p-4 flex items-center justify-between gap-3"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            <div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {snap.mode === 'minutes'
                  ? 'Fading out in'
                  : snap.mode === 'end-of-chapter'
                  ? 'Stopping at end of chapter'
                  : 'Stopping at end of sentence'}
              </div>
              <div className="text-2xl font-semibold tabular-nums mt-0.5">
                {formatTimecode(snap.remainingMs)}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => sleepTimer.addFiveMinutes()}
                className="min-h-[44px] px-3.5 inline-flex items-center gap-1 rounded-xl text-xs font-medium cursor-pointer"
                style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>5 min</span>
              </button>
              <button
                type="button"
                onClick={() => sleepTimer.cancel()}
                className="min-h-[44px] px-3 rounded-xl text-xs font-medium hover:bg-white/10 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Minute presets */}
        <div className="grid grid-cols-3 gap-2">
          {MINUTE_PRESETS.map((min) => (
            <button
              key={min}
              type="button"
              onClick={() => {
                sleepTimer.startMinutes(min);
                showToast(`Sleep timer set for ${min} min`);
              }}
              className="min-h-[48px] rounded-xl text-sm font-medium tabular-nums hover:bg-white/15 transition-colors cursor-pointer"
              style={{ backgroundColor: 'var(--surface-elevated)' }}
            >
              {min} min
            </button>
          ))}
        </div>

        {/* End of chapter / End of sentence */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleEndOfChapter}
            className="min-h-[48px] px-3 rounded-xl text-sm font-medium hover:bg-white/15 transition-colors cursor-pointer"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            End of chapter
          </button>
          <button
            type="button"
            onClick={handleEndOfSentence}
            className="min-h-[48px] px-3 rounded-xl text-sm font-medium hover:bg-white/15 transition-colors cursor-pointer"
            style={{ backgroundColor: 'var(--surface-elevated)' }}
          >
            End of sentence
          </button>
        </div>

        {/* Dim screen during sleep timer toggle (PDF p.9) */}
        <label
          className="flex items-center justify-between gap-3 pt-3 border-t cursor-pointer"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div>
            <div className="text-sm font-medium">Dim screen while timer runs</div>
            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Gently softens screen brightness and rewinds slightly on resume
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.dimDuringSleep}
            onChange={(e) => updateSettings({ dimDuringSleep: e.target.checked })}
            className="w-5 h-5 accent-current cursor-pointer"
          />
        </label>

        {/* "What did I miss" list after sleep stop (PDF p.9) */}
        {missedSentences.length > 0 && (
          <div className="pt-3 border-t space-y-2" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
              What did I miss? (around last sleep stop)
            </div>
            <div className="space-y-1.5">
              {missedSentences.map((s) => (
                <button
                  key={s.startMs}
                  type="button"
                  onClick={() => {
                    audioEngine.seekMs(s.startMs, false);
                    void audioEngine.play();
                    onClose();
                  }}
                  className="w-full text-left rounded-xl p-2.5 text-xs leading-relaxed hover:bg-white/10 transition-colors cursor-pointer"
                  style={{ backgroundColor: 'var(--surface-elevated)' }}
                >
                  <span className="tabular-nums mr-2 font-medium" style={{ color: 'var(--text-dim)' }}>
                    {formatTimecode(s.startMs, true)}
                  </span>
                  <span>{s.text}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
