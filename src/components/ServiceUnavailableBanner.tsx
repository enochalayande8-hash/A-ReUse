import React, { useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { FirestoreServiceErrorState } from '../utils/firestoreErrors';

interface ServiceUnavailableBannerProps {
  errorState: FirestoreServiceErrorState;
  onRetry: () => Promise<boolean | void> | boolean | void;
}

function getBannerHeading(errorState: FirestoreServiceErrorState): string {
  switch (errorState.category) {
    case 'QUOTA_EXCEEDED':
      return 'Service Temporarily Unavailable';
    case 'UNAVAILABLE':
      return 'Database Connection Interrupted';
    case 'PERMISSION_DENIED':
      return 'Database Access Restricted';
    case 'AUTH':
      return 'Session Refresh Required';
    default:
      return 'Service Temporarily Unavailable';
  }
}

export const ServiceUnavailableBanner: React.FC<ServiceUnavailableBannerProps> = ({
  errorState,
  onRetry,
}) => {
  const [retrying, setRetrying] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<string | null>(null);
  const lastRetryAtRef = React.useRef<number>(0);

  const handleRetry = async () => {
    if (retrying) return;
    const now = Date.now();
    if (now - lastRetryAtRef.current < 3000) {
      setRetryFeedback('Please wait a few seconds before retrying again.');
      return;
    }
    lastRetryAtRef.current = now;
    setRetryFeedback(null);
    setRetrying(true);
    try {
      const ok = await onRetry();
      if (ok === false) {
        setRetryFeedback(
          errorState.isQuota
            ? 'Database capacity is still temporarily limited. Your saved progress remains safe.'
            : 'Still unable to reach the database. Please check your connection and try again shortly.'
        );
      }
    } catch {
      setRetryFeedback('Connection check did not complete. Please try again in a moment.');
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
            {getBannerHeading(errorState)}
          </h3>
          <p className="text-xs text-[#40281d]/80 leading-relaxed">
            {errorState.isQuota
              ? 'Database daily capacity limit was temporarily reached (resets daily at midnight Pacific Time). Your saved registration, bio, membership, and verified points are safe locally and queued edits will auto-sync.'
              : errorState.message}
          </p>
          {(errorState.context || errorState.code) && (
            <p className="text-[10px] font-medium text-[#78675e]">
              Source: {[errorState.context, errorState.code].filter(Boolean).join(' • ')}
            </p>
          )}
          {retryFeedback && (
            <p className="text-[11px] font-semibold text-[#8b6508] pt-0.5">{retryFeedback}</p>
          )}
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
