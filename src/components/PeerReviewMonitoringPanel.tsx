import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Lock,
  Scale,
  Users,
} from 'lucide-react';
import {
  AdminPeerReviewMonitoringSummary,
  SIX_HOUR_NO_REVIEW_LABEL,
  TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL,
} from '../utils/peerReviewUtils';
import { ProofSubmission } from '../types';

export type MonitoringFilterAction =
  | '6H_NO_REVIEW'
  | '12H_INSUFFICIENT'
  | 'ESCALATION'
  | 'AWAITING_RELEASE';

interface PeerReviewMonitoringPanelProps {
  summary: AdminPeerReviewMonitoringSummary;
  activeFilter?: string;
  onSelectFilter: (filterId: MonitoringFilterAction) => void;
  onInspectSubmission?: (sub: ProofSubmission) => void;
}

function formatShortTimestamp(iso?: string | number | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const PeerReviewMonitoringPanel: React.FC<PeerReviewMonitoringPanelProps> = ({
  summary,
  activeFilter,
  onSelectFilter,
  onInspectSubmission,
}) => {
  const [showReviewerRows, setShowReviewerRows] = useState(
    summary.reviewers.counts.reachedSixHourDeadline > 0 ||
      summary.reviewers.counts.awaitingAdditionalWork > 0
  );
  const [showUrgentSubmitterRows, setShowUrgentSubmitterRows] = useState(
    summary.submitters.counts.sixHourNoReview > 0 ||
      summary.submitters.counts.twelveHourInsufficient > 0
  );

  const hasAnySubmitterItems =
    summary.submitters.counts.sixHourNoReview > 0 ||
    summary.submitters.counts.twelveHourInsufficient > 0 ||
    summary.submitters.counts.awaitingIntervention > 0 ||
    summary.submitters.counts.pointsAwaitingRelease > 0 ||
    summary.submitters.counts.pointsAwarded > 0;

  const hasAnyReviewerItems = summary.reviewers.items.length > 0;

  if (!hasAnySubmitterItems && !hasAnyReviewerItems) {
    return null;
  }

  return (
    <div className="space-y-4">
      {/* SECTION A: SUBMITTER 6H / 12H DEADLINES & POINTS STATUS (Separate Workflow) */}
      <div className="p-4 sm:p-5 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/15 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2C1810]/10 pb-2.5">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 flex items-center justify-center shrink-0">
              <Clock className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-xs sm:text-sm font-extrabold text-[#2C1810]">
                Submitter Review Deadlines &amp; Points Status
              </h3>
              <p className="text-[11px] text-[#795548]">
                Tracks submitted proof timers (6h zero-review &amp; 12h &lt;2-review alerts). Separate from reviewer queues; never auto-awards points.
              </p>
            </div>
          </div>

          {summary.submitters.awaitingIntervention.length > 0 && (
            <button
              type="button"
              onClick={() => setShowUrgentSubmitterRows((prev) => !prev)}
              className="px-2.5 py-1 rounded-lg bg-white border border-[#2C1810]/15 text-[11px] font-bold text-[#2C1810] flex items-center gap-1 cursor-pointer hover:border-[#D4AF37]"
            >
              <span>
                {showUrgentSubmitterRows ? 'Hide Escalated List' : `View Escalated (${summary.submitters.awaitingIntervention.length})`}
              </span>
              {showUrgentSubmitterRows ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <button
            type="button"
            onClick={() => onSelectFilter('6H_NO_REVIEW')}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeFilter === '6H_NO_REVIEW'
                ? 'bg-amber-900 text-amber-50 border-amber-600'
                : summary.submitters.counts.sixHourNoReview > 0
                ? 'bg-amber-50 text-amber-950 border-amber-300 hover:border-amber-500'
                : 'bg-white text-[#5D4037] border-[#2C1810]/10'
            }`}
          >
            <span className="text-[10px] font-extrabold uppercase tracking-wider block leading-tight">
              {SIX_HOUR_NO_REVIEW_LABEL}
            </span>
            <span className="text-xl font-black mt-1 block">
              {summary.submitters.counts.sixHourNoReview}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectFilter('12H_INSUFFICIENT')}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeFilter === '12H_INSUFFICIENT'
                ? 'bg-rose-900 text-rose-50 border-rose-600'
                : summary.submitters.counts.twelveHourInsufficient > 0
                ? 'bg-rose-50 text-rose-950 border-rose-300 hover:border-rose-500'
                : 'bg-white text-[#5D4037] border-[#2C1810]/10'
            }`}
          >
            <span className="text-[10px] font-extrabold uppercase tracking-wider block leading-tight">
              {TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL}
            </span>
            <span className="text-xl font-black mt-1 block">
              {summary.submitters.counts.twelveHourInsufficient}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectFilter('ESCALATION')}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeFilter === 'ESCALATION'
                ? 'bg-[#2C1810] text-[#D4AF37] border-[#D4AF37]'
                : 'bg-white text-[#2C1810] border-[#2C1810]/15 hover:border-[#D4AF37]'
            }`}
          >
            <span className="text-[10px] font-extrabold uppercase tracking-wider block leading-tight">
              Awaiting Admin Intervention
            </span>
            <span className="text-xl font-black mt-1 block">
              {summary.submitters.counts.awaitingIntervention}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onSelectFilter('AWAITING_RELEASE')}
            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
              activeFilter === 'AWAITING_RELEASE'
                ? 'bg-sky-900 text-sky-50 border-sky-500'
                : 'bg-sky-50/70 text-sky-950 border-sky-200 hover:border-sky-400'
            }`}
          >
            <span className="text-[10px] font-extrabold uppercase tracking-wider block leading-tight">
              Points Awaiting Release
            </span>
            <span className="text-xl font-black mt-1 block">
              {summary.submitters.counts.pointsAwaitingRelease}
            </span>
          </button>

          <div className="p-3 rounded-xl border bg-emerald-50/60 text-emerald-950 border-emerald-200 text-left">
            <span className="text-[10px] font-extrabold uppercase tracking-wider block leading-tight">
              Points Awarded (Peer)
            </span>
            <span className="text-xl font-black mt-1 block">
              {summary.submitters.counts.pointsAwarded}
            </span>
          </div>
        </div>

        {showUrgentSubmitterRows && summary.submitters.awaitingIntervention.length > 0 && (
          <div className="space-y-2 pt-1">
            {summary.submitters.awaitingIntervention.slice(0, 8).map(({ submission, monitoring, challengeTitle }) => (
              <div
                key={submission.id}
                className="p-3 rounded-xl bg-white border border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-extrabold text-[#2C1810]">
                      {submission.userName || submission.userEmail || 'Member'}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-stone-100 text-stone-700 font-semibold">
                      {challengeTitle}
                    </span>
                    {monitoring.isTwelveHourInsufficientReviews && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-900 border border-rose-300">
                        <AlertCircle className="w-2.5 h-2.5" />
                        <span>{TWELVE_HOUR_INSUFFICIENT_REVIEWS_LABEL}</span>
                      </span>
                    )}
                    {monitoring.isSixHourNoReview && (
                      <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                        <Clock className="w-2.5 h-2.5" />
                        <span>{SIX_HOUR_NO_REVIEW_LABEL}</span>
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[#795548]">
                    <span>Reviews: <strong>{monitoring.completedReviews}</strong> ({monitoring.approvalCount}✓ / {monitoring.rejectionCount}✕)</span>
                    <span>Submitted: {formatShortTimestamp(monitoring.submittedAtMs)}</span>
                    <span>6h Deadline: {formatShortTimestamp(monitoring.sixHourDeadlineAt)}</span>
                    <span>12h Deadline: {formatShortTimestamp(monitoring.twelveHourDeadlineAt)}</span>
                    <span className="font-semibold text-rose-800">Points Unawarded</span>
                  </div>
                </div>
                {onInspectSubmission && (
                  <button
                    type="button"
                    onClick={() => onInspectSubmission(submission)}
                    className="px-3 py-1.5 rounded-lg bg-[#2C1810] text-[#D4AF37] text-[11px] font-bold flex items-center gap-1 self-start sm:self-center cursor-pointer hover:bg-[#3E2723] shrink-0"
                  >
                    <Scale className="w-3 h-3" />
                    <span>Inspect / Override</span>
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* SECTION B: REVIEWER 5-REVIEW REQUIREMENT & 6-HOUR AVAILABILITY WAIT (Separate Workflow) */}
      {hasAnyReviewerItems && (
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-[#2C1810]/15 shadow-2xs space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#2C1810]/10 pb-2.5">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-[#f4df9e]/60 text-[#694c03] border border-[#e8ce82] flex items-center justify-center shrink-0">
                <Users className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-xs sm:text-sm font-extrabold text-[#2C1810]">
                  Reviewer Participation &amp; 6-Hour Availability Wait
                </h3>
                <p className="text-[11px] text-[#795548]">
                  Tracks the 5-review reviewer obligation and 6-hour wait window when fewer than 5 peer submissions are available.
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowReviewerRows((prev) => !prev)}
              className="px-2.5 py-1 rounded-lg bg-[#FDFBF7] border border-[#2C1810]/15 text-[11px] font-bold text-[#2C1810] flex items-center gap-1 cursor-pointer hover:border-[#D4AF37]"
            >
              <span>
                {showReviewerRows
                  ? 'Hide Reviewer Tracker'
                  : `Show Reviewers (${summary.reviewers.items.length})`}
              </span>
              {showReviewerRows ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 rounded-xl border bg-amber-50/70 border-amber-200 text-amber-950">
              <span className="text-[10px] font-extrabold uppercase tracking-wider block">
                Awaiting Additional Work
              </span>
              <span className="text-xl font-black mt-1 block">
                {summary.reviewers.counts.awaitingAdditionalWork}
              </span>
            </div>

            <div className="p-3 rounded-xl border bg-sky-50 border-sky-200 text-sky-950">
              <span className="text-[10px] font-extrabold uppercase tracking-wider block">
                Reached 6h Wait Deadline
              </span>
              <span className="text-xl font-black mt-1 block">
                {summary.reviewers.counts.reachedSixHourDeadline}
              </span>
            </div>

            <div className="p-3 rounded-xl border bg-teal-50 border-teal-200 text-teal-950">
              <span className="text-[10px] font-extrabold uppercase tracking-wider block">
                Released After 6h Wait
              </span>
              <span className="text-xl font-black mt-1 block">
                {summary.reviewers.counts.releasedAfterWait}
              </span>
            </div>

            <div className="p-3 rounded-xl border bg-emerald-50 border-emerald-200 text-emerald-950">
              <span className="text-[10px] font-extrabold uppercase tracking-wider block">
                Completed Required (5/5)
              </span>
              <span className="text-xl font-black mt-1 block">
                {summary.reviewers.counts.completedRequired}
              </span>
            </div>
          </div>

          {showReviewerRows && (
            <div className="space-y-2 pt-1 max-h-80 overflow-y-auto pr-1">
              {summary.reviewers.items.map((r) => {
                const { waitInfo } = r;
                const badgeConfig =
                  waitInfo.statusCode === 'COMPLETED_REQUIRED'
                    ? {
                        text: 'Completed Required Reviews (5/5)',
                        cls: 'bg-emerald-100 text-emerald-900 border-emerald-300',
                        icon: CheckCircle2,
                      }
                    : waitInfo.statusCode === 'RELEASED_AFTER_WAIT'
                    ? {
                        text: 'Released After 6h Wait',
                        cls: 'bg-teal-100 text-teal-900 border-teal-300',
                        icon: CheckCircle2,
                      }
                    : waitInfo.statusCode === 'WAIT_DEADLINE_REACHED'
                    ? {
                        text: '6h Wait Deadline Reached — Eligible for Release',
                        cls: 'bg-sky-100 text-sky-900 border-sky-300',
                        icon: Clock,
                      }
                    : waitInfo.statusCode === 'COMPLETE_AVAILABLE_FIRST'
                    ? {
                        text: `Must Review ${waitInfo.availableDuringWindowCount} Available Submission(s) First`,
                        cls: 'bg-amber-100 text-amber-900 border-amber-300',
                        icon: Lock,
                      }
                    : waitInfo.statusCode === 'AWAITING_ADDITIONAL_WORK'
                    ? {
                        text: 'Awaiting Additional Eligible Work (6h Window)',
                        cls: 'bg-amber-50 text-amber-900 border-amber-300',
                        icon: Clock,
                      }
                    : {
                        text: 'Reviewing Queue In Progress',
                        cls: 'bg-stone-100 text-stone-800 border-stone-200',
                        icon: Scale,
                      };
                const BadgeIcon = badgeConfig.icon;

                return (
                  <div
                    key={`${r.userId}_${r.challengeId}`}
                    className="p-3 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-extrabold text-[#2C1810]">{r.userName}</span>
                        {r.userEmail && (
                          <span className="text-[11px] text-[#8D6E63]">({r.userEmail})</span>
                        )}
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-white border border-[#2C1810]/10 text-[#5D4037]">
                          {r.challengeTitle}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${badgeConfig.cls}`}
                        >
                          <BadgeIcon className="w-2.5 h-2.5" />
                          <span>{badgeConfig.text}</span>
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[#5D4037]">
                        <span>
                          Reviews Done: <strong>{r.completedReviews}/{r.requiredReviews}</strong>
                        </span>
                        <span>
                          Eligible Available: <strong>{r.availableEligibleCount}</strong>
                        </span>
                        {waitInfo.waitStartedAt && (
                          <span>Wait Started: {formatShortTimestamp(waitInfo.waitStartedAt)}</span>
                        )}
                        {waitInfo.waitDeadlineAt && (
                          <span>6h Wait Deadline: {formatShortTimestamp(waitInfo.waitDeadlineAt)}</span>
                        )}
                        {waitInfo.releasedAt && (
                          <span>Released: {formatShortTimestamp(waitInfo.releasedAt)}</span>
                        )}
                        {r.pointsAwaitingRelease > 0 && (
                          <span className="font-bold text-sky-800">
                            Points Awaiting Release: {r.pointsAwaitingRelease} pts
                          </span>
                        )}
                        {r.pointsAlreadyAwarded > 0 && (
                          <span className="font-bold text-emerald-800">
                            Points Awarded: +{r.pointsAlreadyAwarded} pts
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
