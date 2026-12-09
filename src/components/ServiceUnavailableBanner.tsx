import React, { useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { FirestoreServiceErrorState } from '../utils/firestoreErrors';

interface ServiceUnavailableBannerProps {
  errorState: FirestoreServiceErrorState;
  onRetry: () => Promise<void> | void;
}

export const ServiceUnavailableBanner: React.FC<ServiceUnavailableBannerProps> = ({
  errorState,
  onRetry,
}) => {
  const [retrying, setRetrying] = useState(false);

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="alert"
      className="mb-4 rounded-2xl border border-[#e2a72e]/50 bg-white px-4 py-3.5 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-[#e2a72e]/15 border border-[#e2a72e]/30 flex items-center justify-center shrink-0 mt-0.5">
          <AlertTriangle className="w-4 h-4 text-[#40281d]" />
        </div>
        <div className="space-y-0.5">
          <h3 className="text-sm font-extrabold text-[#40281d]">
            Service Temporarily Unavailable
          </h3>
          <p className="text-xs text-[#40281d]/80 leading-relaxed">
            {errorState.isQuota
              ? 'Database capacity limit was temporarily reached. Your saved registration, membership, and verified points are safe and were not reset.'
              : errorState.message}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={handleRetry}
        disabled={retrying}
        className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-[#40281d] text-[#e2a72e] text-xs font-extrabold hover:bg-[#2C1810] transition-colors cursor-pointer disabled:opacity-60 shrink-0"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} />
        <span>{retrying ? 'Retrying...' : 'Retry Connection'}</span>
      </button>
    </div>
  );
};
