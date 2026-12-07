import React from 'react';
import { Challenge } from '../types';
import { Scale, Award, ArrowRight, X, CheckCircle2 } from 'lucide-react';

interface StartChallengeNoticeModalProps {
  challenge: Challenge | null;
  onConfirm: (challenge: Challenge) => void;
  onCancel: () => void;
}

export const StartChallengeNoticeModal: React.FC<StartChallengeNoticeModalProps> = ({
  challenge,
  onConfirm,
  onCancel,
}) => {
  if (!challenge || challenge.peerReviewEnabled !== true) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-fadeIn"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md rounded-3xl bg-[#fffdf8] border-2 border-[#e2a72e]/60 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-5 sm:p-6 bg-gradient-to-br from-[#fbf7ed] to-[#f4df9e]/30 border-b border-[#eadfce] flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-[#40281d] text-[#e2a72e] flex items-center justify-center shrink-0 shadow-xs">
              <Scale className="w-5 h-5" />
            </div>
            <div>
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#8b6508]">
                Challenge Participation Directive
              </span>
              <h3 className="font-serif-heading text-lg font-bold text-[#40281d] leading-snug">
                Review Requirement Notice
              </h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1.5 rounded-xl text-[#78675e] hover:text-[#40281d] hover:bg-[#40281d]/5 cursor-pointer"
            aria-label="Close notice"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 sm:p-6 space-y-4">
          <div className="p-3.5 rounded-2xl bg-[#f4df9e]/45 border border-[#e8ce82] space-y-1.5">
            <div className="flex items-center gap-1.5 text-xs font-extrabold text-[#40281d]">
              <Award className="w-4 h-4 text-[#8b6508] shrink-0" />
              <span className="truncate">{challenge.title}</span>
              <span className="ml-auto text-[#8b6508] shrink-0">+{challenge.pointsReward} pts</span>
            </div>
            <p className="text-xs sm:text-sm font-semibold text-[#40281d] leading-relaxed">
              For points to be awarded after your submission, you must review at least{' '}
              <span className="underline decoration-[#e2a72e] decoration-2 font-extrabold">
                five (5) other members&apos; submissions
              </span>
              .
            </p>
          </div>

          <ul className="space-y-2 text-xs text-[#5c463b]">
            <li className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#46705b] shrink-0 mt-0.5" />
              <span>
                Submit your verified photo or video evidence for this challenge first.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#46705b] shrink-0 mt-0.5" />
              <span>
                Open the <strong>Review</strong> section to review at least 5 fellow participants&apos; submissions fairly so your earned challenge points can be released.
              </span>
            </li>
          </ul>

          <div className="pt-2 flex flex-col sm:flex-row gap-2.5 sm:justify-end">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2.5 rounded-xl border border-[#eadfce] bg-white text-xs font-bold text-[#5c463b] hover:bg-[#fbf7ed] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => onConfirm(challenge)}
              className="px-5 py-2.5 rounded-xl bg-[#40281d] text-[#fffdf8] text-xs font-bold hover:bg-[#523325] transition-all flex items-center justify-center gap-2 shadow-xs cursor-pointer active:scale-98"
            >
              <span>I Understand — Continue</span>
              <ArrowRight className="w-3.5 h-3.5 text-[#e2a72e]" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
