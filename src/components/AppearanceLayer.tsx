import React, { useEffect, useMemo, useState } from 'react';
import { AppearanceConfig } from '../types';
import {
  getEffectiveSnowParticleCount,
  isAppearanceEffectivelyActive,
} from '../utils/appearancePresets';
import { X, Eye, ArrowRight, Check, RotateCcw } from 'lucide-react';

interface SnowFlakeSpec {
  id: number;
  leftPct: number;
  sizePx: number;
  durationSec: number;
  delaySec: number;
  driftPx: number;
  opacity: number;
  isGoldTint: boolean;
}

function buildSnowParticles(count: number): SnowFlakeSpec[] {
  const list: SnowFlakeSpec[] = [];
  for (let i = 0; i < count; i++) {
    const seed = (i + 1) * 37;
    list.push({
      id: i,
      leftPct: ((seed * 13) % 96) + 2,
      sizePx: 4 + (seed % 5),
      durationSec: 11 + (seed % 9),
      delaySec: -((seed * 1.7) % 14),
      driftPx: ((seed % 2 === 0 ? 1 : -1) * (12 + (seed % 20))),
      opacity: 0.35 + ((seed % 5) * 0.09),
      isGoldTint: i % 4 === 0,
    });
  }
  return list;
}

export const AppearanceBackdrop: React.FC<{ config: AppearanceConfig }> = ({ config }) => {
  const active = isAppearanceEffectivelyActive(config);
  const [bgLoadError, setBgLoadError] = useState(false);
  const [cornerLoadError, setCornerLoadError] = useState(false);

  const bgImageUrl = config.artwork?.backgroundImageUrl?.trim() || '';
  const cornerAccentUrl = config.artwork?.cornerAccentUrl?.trim() || '';

  useEffect(() => {
    setBgLoadError(false);
  }, [bgImageUrl]);

  useEffect(() => {
    setCornerLoadError(false);
  }, [cornerAccentUrl]);

  if (!active) return null;

  const isChristmas = config.themeId === 'christmas';
  const primary = config.accentPrimary || '#D4AF37';
  const secondary = config.accentSecondary || '#2F5B46';

  return (
    <div
      className="fixed inset-0 pointer-events-none z-0 overflow-hidden select-none"
      aria-hidden="true"
    >
      {/* Optional soft theme atmospheric gradient */}
      {config.decorations.backgroundPattern && (
        <div
          className="absolute inset-0 transition-opacity duration-500"
          style={{
            background: isChristmas
              ? `radial-gradient(circle at 12% 8%, ${primary}22 0%, transparent 40%), radial-gradient(circle at 88% 12%, ${secondary}1f 0%, transparent 38%), radial-gradient(circle at 82% 88%, ${primary}1a 0%, transparent 36%)`
              : `radial-gradient(circle at 15% 10%, ${primary}1f 0%, transparent 42%), radial-gradient(circle at 85% 88%, ${secondary}1c 0%, transparent 40%)`,
          }}
        />
      )}

      {/* Optional uploaded background artwork with protective cream readability veil */}
      {bgImageUrl && !bgLoadError && (
        <>
          <img
            src={bgImageUrl}
            alt=""
            referrerPolicy="no-referrer"
            onError={() => setBgLoadError(true)}
            className="absolute inset-0 w-full h-full object-cover object-center transition-opacity duration-500"
            style={{ opacity: config.artwork?.backgroundOpacity ?? 0.14 }}
          />
          <div className="absolute inset-0 bg-[#fbf7ed]/68" />
        </>
      )}

      {/* Optional corner ornaments & top header trim are rendered in dedicated non-blocking layer above base cards */}
    </div>
  );
};

export const AppearanceCornerLayer: React.FC<{ config: AppearanceConfig }> = ({ config }) => {
  const active = isAppearanceEffectivelyActive(config);
  const [cornerLoadError, setCornerLoadError] = useState(false);

  const cornerAccentUrl = config.artwork?.cornerAccentUrl?.trim() || '';

  useEffect(() => {
    setCornerLoadError(false);
  }, [cornerAccentUrl]);

  if (!active) return null;

  const isChristmas = config.themeId === 'christmas';
  const primary = config.accentPrimary || '#D4AF37';
  const secondary = config.accentSecondary || '#2F5B46';

  return (
    <>
      {/* Top edge header accent trim visible above sticky Navbar */}
      {config.decorations.headerAccents && (
        <div
          className="fixed top-0 left-0 right-0 h-[3px] pointer-events-none z-50"
          aria-hidden="true"
          style={{
            background: `linear-gradient(90deg, ${secondary} 0%, ${primary} 50%, ${secondary} 100%)`,
          }}
        />
      )}

      {/* Corner ornaments (visible on mobile & desktop, strictly non-blocking) */}
      {config.decorations.cornerOrnaments && (
        <div
          className="fixed inset-0 pointer-events-none z-20 overflow-hidden select-none"
          aria-hidden="true"
        >
          {cornerAccentUrl && !cornerLoadError ? (
            <>
              <img
                src={cornerAccentUrl}
                alt=""
                referrerPolicy="no-referrer"
                onError={() => setCornerLoadError(true)}
                className="absolute top-16 md:top-20 left-1 w-16 h-16 sm:w-24 sm:h-24 lg:w-28 lg:h-28 object-contain opacity-65"
              />
              <img
                src={cornerAccentUrl}
                alt=""
                referrerPolicy="no-referrer"
                onError={() => setCornerLoadError(true)}
                className="absolute top-16 md:top-20 right-1 w-16 h-16 sm:w-24 sm:h-24 lg:w-28 lg:h-28 object-contain opacity-65 scale-x-[-1]"
              />
            </>
          ) : (
            <>
              {/* Top-left evergreen & star/berry corner ornament */}
              <svg
                className="absolute top-16 md:top-20 left-0 w-20 h-20 sm:w-28 sm:h-28 lg:w-32 lg:h-32 opacity-70"
                viewBox="0 0 128 128"
                fill="none"
              >
                <path
                  d="M4 96 C12 48, 42 18, 96 8"
                  stroke={secondary}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                />
                <path
                  d="M14 70 C28 60, 40 50, 46 34 M34 44 C48 36, 60 26, 68 14 M10 88 C22 78, 30 70, 34 58 M52 24 C66 20, 76 14, 84 6"
                  stroke={secondary}
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M22 46 C26 32, 34 24, 46 20 C36 28, 30 36, 22 46 Z"
                  fill={secondary}
                  fillOpacity="0.4"
                />
                <circle cx="48" cy="36" r="4.5" fill={primary} />
                <circle cx="66" cy="20" r="4" fill={isChristmas ? '#8b2635' : secondary} />
                <circle cx="28" cy="60" r="4" fill={isChristmas ? '#8b2635' : primary} />
                <circle cx="80" cy="14" r="3" fill={primary} />
                <path
                  d="M104 14 L106.5 21 L114 21 L108 25.5 L110.5 32.5 L104 28 L97.5 32.5 L100 25.5 L94 21 L101.5 21 Z"
                  fill={primary}
                />
              </svg>

              {/* Top-right evergreen & star/berry corner ornament */}
              <svg
                className="absolute top-16 md:top-20 right-0 w-20 h-20 sm:w-28 sm:h-28 lg:w-32 lg:h-32 opacity-70 scale-x-[-1]"
                viewBox="0 0 128 128"
                fill="none"
              >
                <path
                  d="M4 96 C12 48, 42 18, 96 8"
                  stroke={secondary}
                  strokeWidth="3.5"
                  strokeLinecap="round"
                />
                <path
                  d="M14 70 C28 60, 40 50, 46 34 M34 44 C48 36, 60 26, 68 14 M10 88 C22 78, 30 70, 34 58 M52 24 C66 20, 76 14, 84 6"
                  stroke={secondary}
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
                <path
                  d="M22 46 C26 32, 34 24, 46 20 C36 28, 30 36, 22 46 Z"
                  fill={secondary}
                  fillOpacity="0.4"
                />
                <circle cx="48" cy="36" r="4.5" fill={primary} />
                <circle cx="66" cy="20" r="4" fill={isChristmas ? '#8b2635' : secondary} />
                <circle cx="28" cy="60" r="4" fill={isChristmas ? '#8b2635' : primary} />
                <circle cx="80" cy="14" r="3" fill={primary} />
                <path
                  d="M104 14 L106.5 21 L114 21 L108 25.5 L110.5 32.5 L104 28 L97.5 32.5 L100 25.5 L94 21 L101.5 21 Z"
                  fill={primary}
                />
              </svg>

              {/* Bottom-left subtle accent */}
              <svg
                className="hidden sm:block absolute bottom-2 left-0 w-24 h-24 opacity-50 scale-y-[-1]"
                viewBox="0 0 128 128"
                fill="none"
              >
                <path
                  d="M4 96 C12 48, 42 18, 96 8"
                  stroke={secondary}
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <circle cx="48" cy="36" r="4" fill={primary} />
                <circle cx="28" cy="60" r="3.5" fill={isChristmas ? '#8b2635' : primary} />
              </svg>

              {/* Bottom-right subtle accent */}
              <svg
                className="hidden sm:block absolute bottom-2 right-0 w-24 h-24 opacity-50 scale-[-1]"
                viewBox="0 0 128 128"
                fill="none"
              >
                <path
                  d="M4 96 C12 48, 42 18, 96 8"
                  stroke={secondary}
                  strokeWidth="3"
                  strokeLinecap="round"
                />
                <circle cx="48" cy="36" r="4" fill={primary} />
                <circle cx="28" cy="60" r="3.5" fill={isChristmas ? '#8b2635' : primary} />
              </svg>
            </>
          )}
        </div>
      )}
    </>
  );
};

export const AppearanceSnowfall: React.FC<{ config: AppearanceConfig }> = ({ config }) => {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [isTabHidden, setIsTabHidden] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (mq) {
      setPrefersReducedMotion(mq.matches);
      const handler = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
      mq.addEventListener?.('change', handler);
      return () => mq.removeEventListener?.('change', handler);
    }
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibility = () => setIsTabHidden(document.hidden);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  const count = getEffectiveSnowParticleCount(config, prefersReducedMotion || isTabHidden);
  const flakes = useMemo(() => buildSnowParticles(count), [count]);

  if (count <= 0) return null;

  return (
    <div
      className="fixed inset-0 pointer-events-none z-30 overflow-hidden select-none"
      aria-hidden="true"
    >
      {flakes.map((flake) => (
        <span
          key={flake.id}
          className="areuse-snow-particle absolute top-0 rounded-full"
          style={
            {
              left: `${flake.leftPct}%`,
              width: `${flake.sizePx}px`,
              height: `${flake.sizePx}px`,
              background: flake.isGoldTint
                ? 'radial-gradient(circle, rgba(212,175,55,0.85) 0%, rgba(212,175,55,0.15) 75%)'
                : 'radial-gradient(circle, rgba(255,255,255,0.92) 0%, rgba(235,226,208,0.28) 80%)',
              boxShadow: flake.isGoldTint
                ? '0 0 6px rgba(212,175,55,0.35)'
                : '0 0 5px rgba(64,40,29,0.12)',
              animationDuration: `${flake.durationSec}s`,
              animationDelay: `${flake.delaySec}s`,
              '--flake-drift': `${flake.driftPx}px`,
              '--flake-opacity': String(flake.opacity),
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
};

interface AppearanceBannerProps {
  config: AppearanceConfig;
  onNavigateTab?: (tab: string) => void;
}

export const AppearanceBanner: React.FC<AppearanceBannerProps> = ({ config, onNavigateTab }) => {
  const active = isAppearanceEffectivelyActive(config);
  const bannerVersionKey = `${config.themeId}:${config.updatedAt}:${config.banner.title}`;
  const [dismissedKey, setDismissedKey] = useState<string>('');

  if (!active || !config.decorations.bannerVisible) return null;
  if (!config.banner.title?.trim() && !config.banner.message?.trim()) return null;
  if (dismissedKey === bannerVersionKey) return null;

  const isChristmas = config.themeId === 'christmas';
  const secondary = config.accentSecondary || '#2F5B46';
  const primary = config.accentPrimary || '#D4AF37';

  return (
    <div className="relative z-10 w-full px-3 sm:px-6 pt-3">
      <div
        className="max-w-5xl mx-auto rounded-2xl border px-4 py-3 shadow-xs transition-all"
        style={{
          background: isChristmas
            ? 'linear-gradient(135deg, #2C1810 0%, #243b2f 100%)'
            : 'linear-gradient(135deg, #2C1810 0%, #3d2c20 100%)',
          borderColor: `${primary}55`,
          color: '#fffdf8',
        }}
      >
        <div className="flex items-start sm:items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
              {config.banner.badgeLabel && (
                <span
                  className="text-[11px] font-semibold tracking-wide uppercase"
                  style={{ color: primary }}
                >
                  {config.banner.badgeLabel}
                </span>
              )}
              {config.banner.badgeLabel && config.campaignTag && (
                <span className="text-[#fffdf8]/40" aria-hidden="true">
                  ·
                </span>
              )}
              {config.campaignTag && (
                <span className="text-[11px] text-[#fffdf8]/75">{config.campaignTag}</span>
              )}
            </div>
            {config.banner.title && (
              <p className="text-sm sm:text-[15px] font-bold text-[#fffdf8] leading-snug">
                {config.banner.title}
              </p>
            )}
            {config.banner.message && (
              <p className="text-xs text-[#fffdf8]/85 leading-relaxed max-w-2xl">
                {config.banner.message}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {config.banner.ctaLabel && config.banner.ctaTab && onNavigateTab && (
              <button
                type="button"
                onClick={() => onNavigateTab(config.banner.ctaTab!)}
                className="min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                style={{
                  backgroundColor: primary,
                  color: '#2C1810',
                }}
              >
                <span>{config.banner.ctaLabel}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setDismissedKey(bannerVersionKey)}
              aria-label="Dismiss appearance announcement"
              className="min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center text-[#fffdf8]/70 hover:text-[#fffdf8] hover:bg-white/10 transition-colors cursor-pointer"
              style={{ borderColor: `${secondary}33` }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

interface AppearancePreviewBarProps {
  previewConfig: AppearanceConfig;
  isSaving: boolean;
  onCancelPreview: () => void;
  onPublishPreview: () => void;
}

export const AppearancePreviewBar: React.FC<AppearancePreviewBarProps> = ({
  previewConfig,
  isSaving,
  onCancelPreview,
  onPublishPreview,
}) => {
  return (
    <div className="fixed bottom-20 lg:bottom-5 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-1.5rem)] max-w-xl">
      <div className="rounded-2xl bg-[#2C1810] text-[#fffdf8] border border-[#D4AF37]/60 px-4 py-3 shadow-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#D4AF37]/20 text-[#D4AF37] flex items-center justify-center shrink-0">
            <Eye className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-bold text-[#D4AF37] truncate">
              Preview Mode: {previewConfig.displayName}
            </p>
            <p className="text-[11px] text-[#fffdf8]/80 truncate">
              Visible only to you until activated for all users.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onCancelPreview}
            disabled={isSaving}
            className="min-h-[40px] px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-[#fffdf8] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Cancel Preview</span>
          </button>
          <button
            type="button"
            onClick={onPublishPreview}
            disabled={isSaving}
            className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#D4AF37] hover:bg-[#e5c14f] text-[#2C1810] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{isSaving ? 'Publishing...' : 'Activate Now'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
