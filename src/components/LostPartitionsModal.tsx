import React, { useState } from 'react';
import { Search, Wrench, X } from 'lucide-react';
import { formatBytes } from '../engine/crc32';
import { PartitionEntry } from '../engine/partitions';
import { LostPartitionScanMode } from '../engine/explorerTypes';

interface LostPartitionsModalProps {
  lostPartitions: PartitionEntry[];
  lostScanMode?: LostPartitionScanMode;
  canRestoreMbr?: boolean;
  restoreDisabledReason?: string;
  onInspectLostPartition: (partition: PartitionEntry) => void;
  onRestoreToMbr: (partition: PartitionEntry) => void;
  onRunFullPartitionSearch?: () => void;
  onClose: () => void;
}

export const LostPartitionsModal: React.FC<LostPartitionsModalProps> = ({
  lostPartitions,
  lostScanMode = 'adaptive',
  canRestoreMbr = true,
  restoreDisabledReason,
  onInspectLostPartition,
  onRestoreToMbr,
  onRunFullPartitionSearch,
  onClose,
}) => {
  const [selectedIdx, setSelectedIdx] = useState(0);
  if (lostPartitions.length === 0) return null;
  const safeIdx = selectedIdx >= 0 && selectedIdx < lostPartitions.length ? selectedIdx : 0;
  const selectedLost = lostPartitions[safeIdx];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4 animate-backdrop-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lost-partitions-title"
    >
      <div className="w-full max-w-[460px] rounded-lg bg-[#222630] border border-[#343A48] shadow-2xl overflow-hidden animate-modal-in relative">
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 text-slate-400 hover:text-white p-1 rounded transition-colors"
          aria-label="Close lost partitions dialog"
        >
          <X className="w-4 h-4" />
        </button>

        <div className="px-6 pt-7 pb-6 text-center space-y-4">
          <div className="space-y-1.5">
            <h3 id="lost-partitions-title" className="text-base font-semibold text-slate-100">
              Lost partitions found...
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              Detected {lostPartitions.length} unmapped filesystem
              {lostPartitions.length > 1 ? 's' : ''} (
              {lostPartitions.map((p) => p.detectedFs?.filesystem ?? p.typeName).join(', ')}) via{' '}
              {lostScanMode === 'full' ? 'Full Sequential Surface Scan' : 'Adaptive Sweep + Backup GPT'}.
            </p>
          </div>

          {lostPartitions.length > 1 ? (
            <div className="text-left space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {lostPartitions.map((part, idx) => {
                const isSelected = idx === safeIdx;
                const fsLabel = part.detectedFs?.filesystem ?? part.typeName;
                const volLabel = part.detectedFs?.label ? ` · ${part.detectedFs.label}` : '';
                return (
                  <button
                    key={part.id}
                    type="button"
                    onClick={() => setSelectedIdx(idx)}
                    className={`w-full text-left px-3 py-2 rounded-md border text-xs transition-colors flex items-center justify-between gap-2 ${
                      isSelected
                        ? 'bg-[#232D42] border-[#3A7AFE] text-slate-100'
                        : 'bg-[#181B22] border-[#2D3342] text-slate-300 hover:border-[#3D465C]'
                    }`}
                  >
                    <span className="truncate font-medium">
                      {fsLabel}
                      {volLabel}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-400">
                      {formatBytes(part.sizeBytes)} · LBA {part.startLba}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="mx-auto w-60 rounded-lg bg-[#181B22] border border-[#2D3342] p-4 shadow-inner">
              <div className="space-y-2.5">
                <div className="flex items-center gap-2">
                  <span className="w-3.5 h-3.5 rounded-sm bg-[#3A7AFE] inline-flex items-center justify-center text-[9px] text-white font-bold">
                    ✓
                  </span>
                  <span className="w-4 h-3 rounded-xs bg-sky-400/80 inline-block" />
                  <span className="h-2.5 flex-1 rounded bg-[#2D3342]" />
                </div>
                <div className="pl-4 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-3.5 h-3.5 rounded-sm bg-[#3A7AFE] inline-flex items-center justify-center text-[9px] text-white font-bold">
                      ✓
                    </span>
                    <span className="w-4 h-3 rounded-xs bg-[#4C8DFF] inline-block" />
                    <span className="h-2 w-24 rounded bg-[#2A303E]" />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="w-3.5 h-3.5 rounded-sm bg-[#3A7AFE] inline-flex items-center justify-center text-[9px] text-white font-bold">
                      ✓
                    </span>
                    <span className="w-4 h-3 rounded-xs bg-amber-400/90 inline-block" />
                    <span className="h-2 w-20 rounded bg-[#2A303E]" />
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="pt-1 flex flex-col items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-8 py-2 rounded-md text-xs font-medium bg-[#3A7AFE] hover:bg-[#2F6EEB] text-white transition-colors"
            >
              Got it
            </button>
            <div className="flex flex-wrap items-center justify-center gap-3 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  onInspectLostPartition(selectedLost);
                  onClose();
                }}
                className="text-slate-300 hover:text-white hover:underline whitespace-nowrap"
              >
                Inspect in Path View
              </button>
              {canRestoreMbr ? (
                <>
                  <span className="text-slate-600">·</span>
                  <button
                    type="button"
                    onClick={() => {
                      onRestoreToMbr(selectedLost);
                      onClose();
                    }}
                    className="inline-flex items-center gap-1 text-[#60A5FA] hover:underline whitespace-nowrap"
                  >
                    <Wrench className="w-3 h-3" />
                    Restore Partition to MBR
                  </button>
                </>
              ) : restoreDisabledReason ? (
                <span className="text-slate-500" title={restoreDisabledReason}>
                  · {restoreDisabledReason}
                </span>
              ) : null}
              {onRunFullPartitionSearch && lostScanMode !== 'full' && (
                <>
                  <span className="text-slate-600">·</span>
                  <button
                    type="button"
                    onClick={() => {
                      onRunFullPartitionSearch();
                      onClose();
                    }}
                    className="inline-flex items-center gap-1 text-amber-300 hover:underline whitespace-nowrap"
                  >
                    <Search className="w-3 h-3" />
                    Run Full Sequential Surface Scan
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
