import React, { useState, useEffect, useMemo } from 'react';
import movementLogoAsset from '../assets/images/InShot_20260917_104142121.png';

export const HARDCODED_MOVEMENT_LOGO = movementLogoAsset;

const FALLBACK_LOGO_SOURCES = [
  movementLogoAsset,
  '/InShot_20260917_104142121.png',
  '/awareness-logo.png',
  '/awareness-logo.svg',
];

function normalizeLogoSrc(rawSrc?: string | null): string | null {
  if (!rawSrc || typeof rawSrc !== 'string') return null;
  const trimmed = rawSrc.trim();
  if (
    !trimmed ||
    trimmed === 'undefined' ||
    trimmed === 'null' ||
    trimmed.startsWith('blob:')
  ) {
    return null;
  }
  return trimmed;
}

interface AwarenessEmblemProps {
  className?: string;
  size?: number | string;
  src?: string;
}

/**
 * Hardcoded Awareness Global Movement Logo Asset
 * Preserves the exact emblem asset with proportional display,
 * true transparent background, and crisp rendering.
 */
export const AwarenessEmblem: React.FC<AwarenessEmblemProps> = ({
  className = 'w-10 h-10',
  src,
}) => {
  const candidateSources = useMemo(() => {
    const cleanSrc = normalizeLogoSrc(src);
    const list = cleanSrc ? [cleanSrc, ...FALLBACK_LOGO_SOURCES] : [...FALLBACK_LOGO_SOURCES];
    return Array.from(new Set(list));
  }, [src]);

  const [sourceIndex, setSourceIndex] = useState(0);

  useEffect(() => {
    setSourceIndex(0);
  }, [src]);

  const currentSource = candidateSources[sourceIndex] || movementLogoAsset;

  return (
    <img
      src={currentSource}
      alt="Awareness Global Logo"
      className={`${className} aspect-square object-contain select-none shrink-0`}
      draggable={false}
      onError={() => {
        setSourceIndex((prev) => (prev + 1 < candidateSources.length ? prev + 1 : prev));
      }}
    />
  );
};

interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg' | 'xl';
  showPillars?: boolean;
  className?: string;
  variant?: 'dark' | 'light';
  logoUrl?: string;
  orgName?: string;
  movementName?: string;
  slogan?: string;
}

export const BrandLogo: React.FC<BrandLogoProps> = ({
  size = 'md',
  showPillars = false,
  className = '',
  variant = 'dark',
  logoUrl,
  orgName = 'Awareness Global',
  movementName = 'Movement',
  slogan = 'Stay Aware',
}) => {
  const iconSizes = {
    sm: 'w-7 h-7',
    md: 'w-10 h-10',
    lg: 'w-13 h-13',
    xl: 'w-16 h-16',
  };

  const titleSizes = {
    sm: 'text-base font-bold',
    md: 'text-lg font-extrabold',
    lg: 'text-2xl font-black',
    xl: 'text-3xl font-black',
  };

  const isLight = variant === 'light';

  return (
    <div className={`flex items-center gap-3 select-none ${className}`}>
      {/* Official Awareness Logo Emblem */}
      <AwarenessEmblem src={logoUrl} className={iconSizes[size]} />

      <div className="flex flex-col min-w-0">
        <div className="flex items-center gap-1.5 leading-none">
          <span
            className={`tracking-tight ${titleSizes[size]} font-sans truncate ${
              isLight ? 'text-white' : 'text-[#2C1810]'
            }`}
          >
            {orgName}
          </span>
          <span className="text-[#D4AF37] text-[10px] sm:text-xs font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-[#2C1810] text-[#D4AF37] border border-[#D4AF37]/30 shrink-0">
            {movementName.replace(/awareness\s*global\s*/i, '').trim() || movementName}
          </span>
        </div>
        <div className="flex items-center gap-2 mt-0.5 min-w-0">
          <span
            className={`text-[10px] sm:text-[11px] font-medium tracking-wider uppercase truncate ${
              isLight ? 'text-[#D7CCC8]' : 'text-[#795548]'
            }`}
          >
            {slogan}
          </span>
          {showPillars && (
            <>
              <span className="text-[#D4AF37] text-xs hidden md:inline">•</span>
              <span
                className={`text-[11px] font-semibold hidden md:inline shrink-0 ${
                  isLight ? 'text-[#BCAAA4]' : 'text-[#8D6E63]'
                }`}
              >
                Educate • Unite • Act
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
