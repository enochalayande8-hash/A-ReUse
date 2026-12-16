import {
  AppearanceConfig,
  AppearanceDecorations,
  AppearanceSnowIntensity,
  AppearanceThemeId,
  DEFAULT_ORIGINAL_APPEARANCE,
} from '../types';

export interface AppearancePresetDefinition {
  id: AppearanceThemeId;
  name: string;
  category: 'default' | 'seasonal' | 'environmental' | 'custom';
  shortDescription: string;
  isPermanentDefault?: boolean;
  supportsSnowfall?: boolean;
  swatches: {
    primary: string;
    secondary: string;
    surface: string;
    ink: string;
  };
  defaultConfig: AppearanceConfig;
}

export function sanitizeAppearanceMediaUrl(url?: string | null): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || trimmed === 'undefined' || trimmed === 'null') return '';
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:video/')) return '';
  if (trimmed.startsWith('data:image/') && trimmed.length > 24 * 1024) return '';
  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('data:image/')
  ) {
    return trimmed;
  }
  return '';
}

function clampOpacity(value: unknown, fallback = 0.14): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(0.32, Math.max(0.04, Number(num.toFixed(2))));
}

function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  return fallback;
}

export const APPEARANCE_PRESETS: Record<AppearanceThemeId, AppearancePresetDefinition> = {
  original: {
    id: 'original',
    name: 'Original Appearance',
    category: 'default',
    shortDescription:
      'Permanent baseline brand design featuring warm cream, deep brown, and gold.',
    isPermanentDefault: true,
    supportsSnowfall: false,
    swatches: {
      primary: '#e2a72e',
      secondary: '#46705b',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: { ...DEFAULT_ORIGINAL_APPEARANCE },
  },
  christmas: {
    id: 'christmas',
    name: 'Christmas Appearance',
    category: 'seasonal',
    shortDescription:
      'Warm gold & evergreen holiday accents, optional gentle snowfall, and festive greeting banner.',
    supportsSnowfall: true,
    swatches: {
      primary: '#D4AF37',
      secondary: '#2F5B46',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'christmas',
      enabled: true,
      displayName: 'Christmas Appearance',
      subtitle: 'Tasteful gold, pine green, and warm holiday cheer across A-ReUse.',
      campaignTag: 'Season of mindful reuse',
      banner: {
        title: 'Warm Christmas Wishes from Awareness Global',
        message:
          'Keep reducing single-use plastic this festive season — log your reusable-bag actions and inspire our community.',
        badgeLabel: 'Holiday Season',
        ctaLabel: 'View Challenges',
        ctaTab: 'challenge',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: true,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: true,
        snowIntensity: 'gentle',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#D4AF37',
      accentSecondary: '#2F5B46',
      updatedAt: '2026-12-01T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
  easter: {
    id: 'easter',
    name: 'Easter & Spring Renewal',
    category: 'seasonal',
    shortDescription:
      'Fresh botanical leaf highlights and warm golden dawn accents for spring campaigns.',
    supportsSnowfall: false,
    swatches: {
      primary: '#e2a72e',
      secondary: '#4c7c59',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'easter',
      enabled: true,
      displayName: 'Easter & Spring Renewal',
      subtitle: 'Fresh renewal accents celebrating sustainable habits.',
      campaignTag: 'Spring renewal',
      banner: {
        title: 'Spring Renewal Reuse Drive',
        message: 'Refresh your daily carry routine and avoid disposable bags all season.',
        badgeLabel: 'Spring',
        ctaLabel: 'Submit Proof',
        ctaTab: 'proof',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: true,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: false,
        snowIntensity: 'off',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#e2a72e',
      accentSecondary: '#4c7c59',
      updatedAt: '2026-09-23T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
  world_environment_day: {
    id: 'world_environment_day',
    name: 'World Environment Day',
    category: 'environmental',
    shortDescription:
      'Deep forest emerald and heritage gold spotlighting global plastic-reduction goals.',
    supportsSnowfall: false,
    swatches: {
      primary: '#D4AF37',
      secondary: '#2f6b4f',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'world_environment_day',
      enabled: true,
      displayName: 'World Environment Day',
      subtitle: 'Unified action for cleaner ecosystems and zero single-use waste.',
      campaignTag: 'Beat plastic pollution',
      banner: {
        title: 'World Environment Day Challenge',
        message: 'Every reusable bag logged cuts plastic demand and protects shared ecosystems.',
        badgeLabel: 'Global Campaign',
        ctaLabel: 'Join Challenge',
        ctaTab: 'challenge',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: true,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: false,
        snowIntensity: 'off',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#D4AF37',
      accentSecondary: '#2f6b4f',
      updatedAt: '2026-09-23T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
  climate_campaign: {
    id: 'climate_campaign',
    name: 'Climate Action Campaign',
    category: 'environmental',
    shortDescription:
      'Focused amber and conservation moss styling for climate awareness sprints.',
    supportsSnowfall: false,
    swatches: {
      primary: '#c98a1c',
      secondary: '#3c5f4c',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'climate_campaign',
      enabled: true,
      displayName: 'Climate Action Campaign',
      subtitle: 'Practical everyday steps that lower plastic lifecycle emissions.',
      campaignTag: 'Climate awareness',
      banner: {
        title: 'Awareness Global Climate Drive',
        message: 'Track reusable bag actions and follow verified community progress.',
        badgeLabel: 'Climate Drive',
        ctaLabel: 'View Rankings',
        ctaTab: 'rank',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: false,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: false,
        snowIntensity: 'off',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#c98a1c',
      accentSecondary: '#3c5f4c',
      updatedAt: '2026-09-23T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
  reuse_campaign: {
    id: 'reuse_campaign',
    name: 'Global Reuse Campaign',
    category: 'environmental',
    shortDescription:
      'Signature circular-reuse styling highlighting community milestones and rewards.',
    supportsSnowfall: false,
    swatches: {
      primary: '#e2a72e',
      secondary: '#46705b',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'reuse_campaign',
      enabled: true,
      displayName: 'Global Reuse Campaign',
      subtitle: 'Celebrating committed members turning daily reuse into lasting impact.',
      campaignTag: 'Reuse movement',
      banner: {
        title: 'Community Reuse Spotlight',
        message: 'Stay consistent, verify peer actions, and climb the challenge standings.',
        badgeLabel: 'Reuse Drive',
        ctaLabel: 'Explore Connect',
        ctaTab: 'connect',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: true,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: false,
        snowIntensity: 'off',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#e2a72e',
      accentSecondary: '#46705b',
      updatedAt: '2026-09-23T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
  custom_seasonal: {
    id: 'custom_seasonal',
    name: 'Custom Campaign Theme',
    category: 'custom',
    shortDescription:
      'Flexible template for future seasonal campaigns with custom artwork and announcement text.',
    supportsSnowfall: true,
    swatches: {
      primary: '#D4AF37',
      secondary: '#46705b',
      surface: '#fbf7ed',
      ink: '#40281d',
    },
    defaultConfig: {
      themeId: 'custom_seasonal',
      enabled: true,
      displayName: 'Custom Campaign Theme',
      subtitle: 'Custom campaign styling layered harmoniously over A-ReUse.',
      campaignTag: 'Featured Campaign',
      banner: {
        title: 'Special Awareness Global Campaign',
        message: 'Join our latest sustainability initiative and earn verified impact points.',
        badgeLabel: 'Special Edition',
        ctaLabel: 'Open Challenges',
        ctaTab: 'challenge',
      },
      decorations: {
        headerAccents: true,
        cornerOrnaments: true,
        cardFestiveBorders: true,
        backgroundPattern: true,
        bannerVisible: true,
        snowfallEnabled: false,
        snowIntensity: 'off',
      },
      artwork: {
        backgroundImageUrl: '',
        backgroundImagePublicId: '',
        backgroundOpacity: 0.14,
        cornerAccentUrl: '',
        cornerAccentPublicId: '',
      },
      accentPrimary: '#D4AF37',
      accentSecondary: '#46705b',
      updatedAt: '2026-09-23T00:00:00.000Z',
      updatedBy: 'SYSTEM',
    },
  },
};

export const APPEARANCE_PRESET_LIST: AppearancePresetDefinition[] = [
  APPEARANCE_PRESETS.original,
  APPEARANCE_PRESETS.christmas,
  APPEARANCE_PRESETS.world_environment_day,
  APPEARANCE_PRESETS.easter,
  APPEARANCE_PRESETS.climate_campaign,
  APPEARANCE_PRESETS.reuse_campaign,
  APPEARANCE_PRESETS.custom_seasonal,
];

export function isValidAppearanceThemeId(value: unknown): value is AppearanceThemeId {
  return typeof value === 'string' && value in APPEARANCE_PRESETS;
}

export function getAppearancePreset(themeId?: AppearanceThemeId | string | null): AppearancePresetDefinition {
  if (isValidAppearanceThemeId(themeId)) {
    return APPEARANCE_PRESETS[themeId];
  }
  return APPEARANCE_PRESETS.original;
}

export function cloneAppearanceConfig(config: AppearanceConfig): AppearanceConfig {
  return {
    ...config,
    banner: { ...config.banner },
    decorations: { ...config.decorations },
    artwork: { ...config.artwork },
  };
}

export function buildAppearanceFromPreset(
  themeId: AppearanceThemeId,
  existing?: Partial<AppearanceConfig> | null
): AppearanceConfig {
  const preset = getAppearancePreset(themeId);
  const base = cloneAppearanceConfig(preset.defaultConfig);
  if (themeId === 'original') {
    return {
      ...base,
      enabled: false,
      themeId: 'original',
    };
  }
  const cleanArtwork = existing?.artwork
    ? {
        backgroundImageUrl: sanitizeAppearanceMediaUrl(existing.artwork.backgroundImageUrl),
        backgroundImagePublicId: (existing.artwork.backgroundImagePublicId || '').trim(),
        backgroundOpacity: clampOpacity(existing.artwork.backgroundOpacity, base.artwork.backgroundOpacity),
        cornerAccentUrl: sanitizeAppearanceMediaUrl(existing.artwork.cornerAccentUrl),
        cornerAccentPublicId: (existing.artwork.cornerAccentPublicId || '').trim(),
      }
    : base.artwork;

  return {
    ...base,
    artwork: cleanArtwork,
    enabled: true,
  };
}

export function normalizeAppearanceConfig(raw?: Partial<AppearanceConfig> | null): AppearanceConfig {
  if (!raw || typeof raw !== 'object') {
    return cloneAppearanceConfig(DEFAULT_ORIGINAL_APPEARANCE);
  }

  const themeId: AppearanceThemeId = isValidAppearanceThemeId(raw.themeId)
    ? raw.themeId
    : 'original';
  const presetBase = cloneAppearanceConfig(getAppearancePreset(themeId).defaultConfig);

  if (themeId === 'original') {
    return {
      ...cloneAppearanceConfig(DEFAULT_ORIGINAL_APPEARANCE),
      updatedAt:
        typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
          ? raw.updatedAt
          : DEFAULT_ORIGINAL_APPEARANCE.updatedAt,
      updatedBy:
        typeof raw.updatedBy === 'string' && raw.updatedBy.trim()
          ? raw.updatedBy
          : DEFAULT_ORIGINAL_APPEARANCE.updatedBy,
    };
  }

  const rawDecorations = (raw.decorations || {}) as Partial<AppearanceDecorations>;
  const intensityCandidate = rawDecorations.snowIntensity;
  const snowIntensity: AppearanceSnowIntensity =
    intensityCandidate === 'off' ||
    intensityCandidate === 'gentle' ||
    intensityCandidate === 'festive'
      ? intensityCandidate
      : presetBase.decorations.snowIntensity;

  const snowfallEnabled = Boolean(rawDecorations.snowfallEnabled) && snowIntensity !== 'off';

  const rawBanner = (raw.banner || {}) as Partial<AppearanceConfig['banner']>;
  const rawArtwork = (raw.artwork || {}) as Partial<AppearanceConfig['artwork']>;

  return {
    themeId,
    enabled: raw.enabled !== false,
    displayName:
      typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim().slice(0, 80)
        : presetBase.displayName,
    subtitle:
      typeof raw.subtitle === 'string'
        ? raw.subtitle.trim().slice(0, 160)
        : presetBase.subtitle,
    campaignTag:
      typeof raw.campaignTag === 'string'
        ? raw.campaignTag.trim().slice(0, 50)
        : presetBase.campaignTag,
    banner: {
      title:
        typeof rawBanner.title === 'string'
          ? rawBanner.title.trim().slice(0, 100)
          : presetBase.banner.title,
      message:
        typeof rawBanner.message === 'string'
          ? rawBanner.message.trim().slice(0, 220)
          : presetBase.banner.message,
      badgeLabel:
        typeof rawBanner.badgeLabel === 'string'
          ? rawBanner.badgeLabel.trim().slice(0, 32)
          : presetBase.banner.badgeLabel,
      ctaLabel:
        typeof rawBanner.ctaLabel === 'string'
          ? rawBanner.ctaLabel.trim().slice(0, 32)
          : presetBase.banner.ctaLabel,
      ctaTab:
        typeof rawBanner.ctaTab === 'string' && rawBanner.ctaTab.trim()
          ? rawBanner.ctaTab.trim()
          : presetBase.banner.ctaTab,
    },
    decorations: {
      headerAccents:
        rawDecorations.headerAccents !== undefined
          ? Boolean(rawDecorations.headerAccents)
          : presetBase.decorations.headerAccents,
      cornerOrnaments:
        rawDecorations.cornerOrnaments !== undefined
          ? Boolean(rawDecorations.cornerOrnaments)
          : presetBase.decorations.cornerOrnaments,
      cardFestiveBorders:
        rawDecorations.cardFestiveBorders !== undefined
          ? Boolean(rawDecorations.cardFestiveBorders)
          : presetBase.decorations.cardFestiveBorders,
      backgroundPattern:
        rawDecorations.backgroundPattern !== undefined
          ? Boolean(rawDecorations.backgroundPattern)
          : presetBase.decorations.backgroundPattern,
      bannerVisible:
        rawDecorations.bannerVisible !== undefined
          ? Boolean(rawDecorations.bannerVisible)
          : presetBase.decorations.bannerVisible,
      snowfallEnabled,
      snowIntensity: snowfallEnabled ? snowIntensity : 'off',
    },
    artwork: {
      backgroundImageUrl: sanitizeAppearanceMediaUrl(rawArtwork.backgroundImageUrl),
      backgroundImagePublicId:
        typeof rawArtwork.backgroundImagePublicId === 'string'
          ? rawArtwork.backgroundImagePublicId.trim()
          : '',
      backgroundOpacity: clampOpacity(
        rawArtwork.backgroundOpacity,
        presetBase.artwork.backgroundOpacity
      ),
      cornerAccentUrl: sanitizeAppearanceMediaUrl(rawArtwork.cornerAccentUrl),
      cornerAccentPublicId:
        typeof rawArtwork.cornerAccentPublicId === 'string'
          ? rawArtwork.cornerAccentPublicId.trim()
          : '',
    },
    accentPrimary: normalizeHexColor(raw.accentPrimary, presetBase.accentPrimary || '#D4AF37'),
    accentSecondary: normalizeHexColor(raw.accentSecondary, presetBase.accentSecondary || '#2F5B46'),
    updatedAt:
      typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
        ? raw.updatedAt
        : new Date().toISOString(),
    updatedBy:
      typeof raw.updatedBy === 'string' && raw.updatedBy.trim() ? raw.updatedBy : 'TOP_ADMIN',
  };
}

export function isAppearanceEffectivelyActive(config?: AppearanceConfig | null): boolean {
  if (!config) return false;
  return Boolean(config.enabled && config.themeId !== 'original');
}

export function getEffectiveSnowParticleCount(
  config?: AppearanceConfig | null,
  prefersReducedMotion = false
): number {
  if (prefersReducedMotion || !isAppearanceEffectivelyActive(config)) return 0;
  if (!config?.decorations.snowfallEnabled) return 0;
  if (config.decorations.snowIntensity === 'festive') return 28;
  if (config.decorations.snowIntensity === 'gentle') return 16;
  return 0;
}
