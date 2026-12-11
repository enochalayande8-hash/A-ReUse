import React from 'react';
import { StartupStatusSnapshot } from '../services/localFirst';

interface StartupSplashProps {
  status: StartupStatusSnapshot;
}

export const StartupSplash: React.FC<StartupSplashProps> = ({ status }) => {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#fbf7ed] text-[#40281d] px-6 select-none"
    >
      <div className="w-full max-w-xs flex flex-col items-center text-center space-y-5 animate-fadeIn">
        <div className="relative w-20 h-20 rounded-3xl bg-white border-2 border-[#e2a72e]/70 shadow-md flex items-center justify-center p-2">
          <img
            src="/InShot_20260917_104142121.png"
            alt="A-ReUse by Awareness Global"
            className="w-full h-full object-contain rounded-2xl"
          />
        </div>

        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#f4df9e]/60 border border-[#e8ce82] text-[10px] font-bold uppercase tracking-wider text-[#5c463b]">
            <span>Awareness Global</span>
          </div>
          <h1 className="font-serif-heading text-2xl font-bold tracking-tight text-[#40281d]">
            A-ReUse
          </h1>
          <p className="text-xs font-medium text-[#78675e] min-h-[18px]">
            {status.statusMessage || 'Starting A-ReUse...'}
          </p>
        </div>

        {/* Real-state indeterminate indicator (no fake percentage progress) */}
        <div className="w-40 h-1.5 rounded-full bg-[#eadfce] overflow-hidden">
          <div className="h-full w-1/2 rounded-full bg-[#e2a72e] animate-pulse" />
        </div>

        {status.isOfflineOrLimited && (
          <p className="text-[11px] text-[#8b6508] bg-[#f4df9e]/40 border border-[#e8ce82] rounded-xl px-3 py-1.5">
            Loading saved local data so you can continue right away.
          </p>
        )}
      </div>
    </div>
  );
};
