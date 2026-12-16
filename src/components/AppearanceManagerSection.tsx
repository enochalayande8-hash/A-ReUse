import React, { useEffect, useRef, useState } from 'react';
import {
  AppearanceConfig,
  AppearanceSnowIntensity,
  AppearanceThemeId,
  DEFAULT_ORIGINAL_APPEARANCE,
} from '../types';
import {
  APPEARANCE_PRESET_LIST,
  buildAppearanceFromPreset,
  cloneAppearanceConfig,
  getAppearancePreset,
  isAppearanceEffectivelyActive,
  normalizeAppearanceConfig,
} from '../utils/appearancePresets';
import { api } from '../services/api';
import {
  Palette,
  Eye,
  Check,
  RotateCcw,
  Upload,
  Trash2,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Sparkles,
  Image as ImageIcon,
  Snowflake,
  X,
} from 'lucide-react';

interface AppearanceManagerSectionProps {
  publishedAppearance: AppearanceConfig;
  previewAppearance: AppearanceConfig | null;
  adminEmail?: string;
  onStartPreview: (config: AppearanceConfig) => void;
  onCancelPreview: () => void;
  onPublishAppearance: (config: AppearanceConfig) => Promise<void>;
}

const VALID_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml'];
const MAX_ARTWORK_BYTES = 10 * 1024 * 1024;

export const AppearanceManagerSection: React.FC<AppearanceManagerSectionProps> = ({
  publishedAppearance,
  previewAppearance,
  adminEmail,
  onStartPreview,
  onCancelPreview,
  onPublishAppearance,
}) => {
  const [draft, setDraft] = useState<AppearanceConfig>(() =>
    cloneAppearanceConfig(previewAppearance || publishedAppearance)
  );
  const wasPreviewingRef = useRef<boolean>(Boolean(previewAppearance));
  const [isSaving, setIsSaving] = useState(false);
  const [isUploadingBg, setIsUploadingBg] = useState(false);
  const [isUploadingCorner, setIsUploadingCorner] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    const isNowPreviewing = Boolean(previewAppearance);
    if (!isNowPreviewing) {
      setDraft(cloneAppearanceConfig(publishedAppearance));
    } else if (!wasPreviewingRef.current && previewAppearance) {
      setDraft(cloneAppearanceConfig(previewAppearance));
    }
    wasPreviewingRef.current = isNowPreviewing;
  }, [publishedAppearance, previewAppearance]);

  const isPreviewing = Boolean(previewAppearance);
  const isOriginalDraft = draft.themeId === 'original' || !draft.enabled;
  const activeLiveIsOriginal = !isAppearanceEffectivelyActive(publishedAppearance);
  const selectedPreset = getAppearancePreset(draft.themeId);

  const handleSelectPreset = (themeId: AppearanceThemeId) => {
    setStatusMessage(null);
    const next = buildAppearanceFromPreset(themeId, draft);
    next.updatedBy = adminEmail || 'TOP_ADMIN';
    setDraft(next);
    if (isPreviewing) {
      onStartPreview(next);
    }
  };

  const handleToggleDecoration = (
    key: keyof AppearanceConfig['decorations'],
    value: boolean | AppearanceSnowIntensity
  ) => {
    setStatusMessage(null);
    setDraft((prev) => {
      const nextDecorations = {
        ...prev.decorations,
        [key]: value,
      };
      if (key === 'snowfallEnabled' && value === true && nextDecorations.snowIntensity === 'off') {
        nextDecorations.snowIntensity = 'gentle';
      }
      if (key === 'snowIntensity' && value === 'off') {
        nextDecorations.snowfallEnabled = false;
      } else if (key === 'snowIntensity' && (value === 'gentle' || value === 'festive')) {
        nextDecorations.snowfallEnabled = true;
      }
      const next: AppearanceConfig = {
        ...prev,
        decorations: nextDecorations,
      };
      if (isPreviewing) {
        onStartPreview(next);
      }
      return next;
    });
  };

  const handleBannerChange = (
    field: keyof AppearanceConfig['banner'],
    value: string
  ) => {
    setStatusMessage(null);
    setDraft((prev) => {
      const next: AppearanceConfig = {
        ...prev,
        banner: {
          ...prev.banner,
          [field]: value,
        },
      };
      if (isPreviewing) {
        onStartPreview(next);
      }
      return next;
    });
  };

  const handleArtworkFileUpload = async (
    target: 'background' | 'corner',
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!VALID_IMAGE_TYPES.includes(file.type)) {
      setStatusMessage({
        type: 'error',
        text: 'Please upload a valid PNG, JPEG, WEBP, or SVG artwork file.',
      });
      return;
    }

    if (file.size > MAX_ARTWORK_BYTES) {
      setStatusMessage({
        type: 'error',
        text: 'Artwork file must be smaller than 10MB.',
      });
      return;
    }

    setStatusMessage(null);
    if (target === 'background') setIsUploadingBg(true);
    else setIsUploadingCorner(true);

    try {
      const uploadRes = await api.uploadMediaFast(file, {
        resourceType: 'image',
        folderType: 'brand',
      });
      if (!uploadRes?.url) {
        throw new Error('Artwork upload completed without a hosted URL.');
      }
      setDraft((prev) => {
        const next: AppearanceConfig = {
          ...prev,
          artwork: {
            ...prev.artwork,
            ...(target === 'background'
              ? {
                  backgroundImageUrl: uploadRes.url,
                  backgroundImagePublicId: uploadRes.cloudinaryPublicId || '',
                }
              : {
                  cornerAccentUrl: uploadRes.url,
                  cornerAccentPublicId: uploadRes.cloudinaryPublicId || '',
                }),
          },
        };
        if (isPreviewing) {
          onStartPreview(next);
        }
        return next;
      });
      setStatusMessage({
        type: 'success',
        text:
          target === 'background'
            ? 'Background artwork uploaded. Preview or activate to apply it.'
            : 'Corner accent artwork uploaded. Preview or activate to apply it.',
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text:
          err?.message ||
          'Artwork upload could not be completed. The active appearance remains unaffected.',
      });
    } finally {
      if (target === 'background') setIsUploadingBg(false);
      else setIsUploadingCorner(false);
    }
  };

  const handleClearArtwork = (target: 'background' | 'corner') => {
    setStatusMessage(null);
    setDraft((prev) => {
      const next: AppearanceConfig = {
        ...prev,
        artwork: {
          ...prev.artwork,
          ...(target === 'background'
            ? { backgroundImageUrl: '', backgroundImagePublicId: '' }
            : { cornerAccentUrl: '', cornerAccentPublicId: '' }),
        },
      };
      if (isPreviewing) {
        onStartPreview(next);
      }
      return next;
    });
  };

  const handleStartPreview = () => {
    setStatusMessage(null);
    const normalized = normalizeAppearanceConfig({
      ...draft,
      enabled: draft.themeId !== 'original',
      updatedBy: adminEmail || 'TOP_ADMIN',
    });
    onStartPreview(normalized);
  };

  const handleCancelDraftAndPreview = () => {
    setStatusMessage(null);
    onCancelPreview();
    setDraft(cloneAppearanceConfig(publishedAppearance));
  };

  const handleActivate = async () => {
    setIsSaving(true);
    setStatusMessage(null);
    try {
      const toPublish = normalizeAppearanceConfig({
        ...draft,
        enabled: draft.themeId !== 'original',
        updatedAt: new Date().toISOString(),
        updatedBy: adminEmail || 'TOP_ADMIN',
      });
      await onPublishAppearance(toPublish);
      onCancelPreview();
      setStatusMessage({
        type: 'success',
        text: `${toPublish.displayName} is now active for all A-ReUse users.`,
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Could not save appearance settings right now.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleRestoreOriginal = async () => {
    setIsSaving(true);
    setStatusMessage(null);
    try {
      const original = normalizeAppearanceConfig({
        ...DEFAULT_ORIGINAL_APPEARANCE,
        updatedAt: new Date().toISOString(),
        updatedBy: adminEmail || 'TOP_ADMIN',
      });
      await onPublishAppearance(original);
      onCancelPreview();
      setDraft(cloneAppearanceConfig(original));
      setStatusMessage({
        type: 'success',
        text: 'Original Appearance restored and active for all users.',
      });
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to restore Original Appearance.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="appearance-manager-heading"
      className="rounded-2xl bg-white border border-[#2C1810]/10 p-6 md:p-8 space-y-6"
    >
      {/* Header & Live Status */}
      <div className="border-b border-[#2C1810]/10 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Palette className="w-5 h-5 text-[#D4AF37]" />
            <h2 id="appearance-manager-heading" className="text-xl font-bold text-[#2C1810]">
              Appearance Manager
            </h2>
          </div>
          <p className="text-xs text-[#795548] mt-1">
            Switch, customize, and preview seasonal or campaign themes without altering core functionality or user data.
          </p>
        </div>

        {!activeLiveIsOriginal && (
          <button
            type="button"
            onClick={handleRestoreOriginal}
            disabled={isSaving}
            className="min-h-[40px] px-4 py-2 rounded-xl bg-[#FDFBF7] hover:bg-[#F5EFEB] text-[#2C1810] border border-[#2C1810]/20 text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Deactivate to Original</span>
          </button>
        )}
      </div>

      {/* Live vs Draft Metadata Line */}
      <div className="flex flex-wrap items-center gap-2 text-xs text-[#5D4037] bg-[#FDFBF7] border border-[#2C1810]/10 rounded-xl px-4 py-3">
        <span className="font-bold text-[#2C1810]">
          Live for users: {publishedAppearance.displayName}
        </span>
        <span aria-hidden="true">·</span>
        <span>
          {publishedAppearance.updatedAt
            ? `Updated ${new Date(publishedAppearance.updatedAt).toLocaleString()}`
            : 'Baseline configuration'}
        </span>
        {isPreviewing ? (
          <>
            <span aria-hidden="true">·</span>
            <span className="font-bold text-[#2F5B46]">
              Preview active in your session only (updates live as you toggle options)
            </span>
          </>
        ) : (
          <>
            <span aria-hidden="true">·</span>
            <span className="text-[#795548]">
              Click <strong>Preview Appearance</strong> or <strong>Save &amp; Activate</strong> to view changes live
            </span>
          </>
        )}
      </div>

      {statusMessage && (
        <div
          className={`rounded-xl px-4 py-3 border text-xs font-medium flex items-center justify-between gap-2 ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {statusMessage.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{statusMessage.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="p-1 hover:bg-black/5 rounded-lg cursor-pointer"
            aria-label="Close message"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 1. Theme Presets */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
          <label className="block text-xs font-bold text-[#2C1810] uppercase tracking-wider">
            1. Select Appearance Theme
          </label>
          <span className="text-[11px] text-[#795548]">
            Original Appearance is permanently preserved as the default fallback.
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {APPEARANCE_PRESET_LIST.map((preset) => {
            const isSelected = draft.themeId === preset.id;
            const isLive = publishedAppearance.themeId === preset.id && (preset.id === 'original' ? activeLiveIsOriginal : publishedAppearance.enabled);

            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => handleSelectPreset(preset.id)}
                className={`text-left rounded-2xl p-4 border transition-all cursor-pointer flex flex-col justify-between gap-3 ${
                  isSelected
                    ? 'bg-[#FDFBF7] border-[#2C1810] ring-1 ring-[#D4AF37]'
                    : 'bg-white border-[#2C1810]/12 hover:border-[#2C1810]/30 hover:bg-[#FDFBF7]/60'
                }`}
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-[#2C1810]">{preset.name}</span>
                    {isSelected && <Check className="w-4 h-4 text-[#2C1810] shrink-0" />}
                  </div>
                  <p className="text-[11px] text-[#795548] leading-relaxed">
                    {preset.shortDescription}
                  </p>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#2C1810]/8">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="w-3.5 h-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: preset.swatches.surface }}
                    />
                    <span
                      className="w-3.5 h-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: preset.swatches.primary }}
                    />
                    <span
                      className="w-3.5 h-3.5 rounded-full border border-black/15"
                      style={{ backgroundColor: preset.swatches.secondary }}
                    />
                  </div>
                  <span className="text-[11px] font-medium text-[#5D4037]">
                    {preset.isPermanentDefault
                      ? isLive
                        ? 'Default · Live'
                        : 'Permanent Default'
                      : isLive
                      ? 'Active Live'
                      : preset.category === 'seasonal'
                      ? 'Seasonal'
                      : preset.category === 'environmental'
                      ? 'Campaign'
                      : 'Template'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Customization Controls (when a non-original theme is selected) */}
      {!isOriginalDraft ? (
        <div className="space-y-6 pt-2 border-t border-[#2C1810]/10">
          {/* Labels & Accent Colors */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                Theme Title
              </label>
              <input
                type="text"
                value={draft.displayName}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraft((prev) => {
                    const next = { ...prev, displayName: val };
                    if (isPreviewing) onStartPreview(next);
                    return next;
                  });
                }}
                maxLength={80}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#2C1810] uppercase mb-1">
                Campaign Tag
              </label>
              <input
                type="text"
                value={draft.campaignTag || ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setDraft((prev) => {
                    const next = { ...prev, campaignTag: val };
                    if (isPreviewing) onStartPreview(next);
                    return next;
                  });
                }}
                maxLength={50}
                placeholder="e.g. Season of mindful reuse"
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/20 text-xs text-[#2C1810] focus:outline-none focus:border-[#D4AF37]"
              />
            </div>
          </div>

          {/* Decorations & Visual Effects Toggles */}
          <div className="p-5 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-4">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-[#D4AF37]" />
              <h3 className="text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                2. Visual Elements & Seasonal Effects
              </h3>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {(
                [
                  {
                    key: 'headerAccents',
                    label: 'Header Accent Trim',
                    desc: 'Subtle seasonal gold & pine hairline bar above navigation.',
                  },
                  {
                    key: 'backgroundPattern',
                    label: 'Atmospheric Gradient',
                    desc: 'Soft radial seasonal lighting behind cream surfaces.',
                  },
                  {
                    key: 'cornerOrnaments',
                    label: 'Corner Ornaments',
                    desc: 'Non-blocking pine & star filigree or uploaded corner art.',
                  },
                  {
                    key: 'cardFestiveBorders',
                    label: 'Card Festive Framing',
                    desc: 'Subtle warm gold card borders while keeping contrast intact.',
                  },
                  {
                    key: 'bannerVisible',
                    label: 'Campaign Greeting Banner',
                    desc: 'Optional dismissible message strip above main content.',
                  },
                ] as const
              ).map((item) => {
                const checked = Boolean(draft.decorations[item.key]);
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleToggleDecoration(item.key, !checked)}
                    className={`min-h-[56px] p-3.5 rounded-xl border text-left transition-colors cursor-pointer flex items-center justify-between gap-3 ${
                      checked
                        ? 'bg-white border-[#2C1810]/30'
                        : 'bg-white/60 border-[#2C1810]/10 text-[#795548]'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-[#2C1810]">{item.label}</p>
                      <p className="text-[11px] text-[#795548] leading-snug">{item.desc}</p>
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold shrink-0 ${
                        checked
                          ? 'bg-[#2C1810] text-[#D4AF37]'
                          : 'bg-[#2C1810]/10 text-[#5D4037]'
                      }`}
                    >
                      {checked ? 'On' : 'Off'}
                    </span>
                  </button>
                );
              })}

              {/* Snowfall Toggle + Intensity */}
              {selectedPreset.supportsSnowfall && (
                <div className="p-3.5 rounded-xl border bg-white border-[#2C1810]/15 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Snowflake className="w-4 h-4 text-[#2F5B46]" />
                      <span className="text-xs font-bold text-[#2C1810]">Snowfall Effect</span>
                    </div>
                    <div className="flex items-center gap-1 bg-[#FDFBF7] p-1 rounded-lg border border-[#2C1810]/10">
                      {(['off', 'gentle', 'festive'] as AppearanceSnowIntensity[]).map((level) => {
                        const active =
                          (level === 'off' && !draft.decorations.snowfallEnabled) ||
                          (draft.decorations.snowfallEnabled &&
                            draft.decorations.snowIntensity === level);
                        return (
                          <button
                            key={level}
                            type="button"
                            onClick={() => handleToggleDecoration('snowIntensity', level)}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-semibold capitalize cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#2C1810] text-[#D4AF37]'
                                : 'text-[#5D4037] hover:bg-black/5'
                            }`}
                          >
                            {level}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <p className="text-[11px] text-[#795548]">
                    Lightweight particles respecting user reduced-motion preferences and pointer pass-through.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Greeting / Campaign Banner Copy */}
          {draft.decorations.bannerVisible && (
            <div className="p-5 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-3">
              <h3 className="text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                3. Campaign Banner Content
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Banner Title
                  </label>
                  <input
                    type="text"
                    value={draft.banner.title}
                    onChange={(e) => handleBannerChange('title', e.target.value)}
                    maxLength={100}
                    placeholder="Warm Christmas Wishes from Awareness Global"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Small Accent Label
                  </label>
                  <input
                    type="text"
                    value={draft.banner.badgeLabel || ''}
                    onChange={(e) => handleBannerChange('badgeLabel', e.target.value)}
                    maxLength={32}
                    placeholder="Holiday Season"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                  Banner Message
                </label>
                <textarea
                  rows={2}
                  value={draft.banner.message}
                  onChange={(e) => handleBannerChange('message', e.target.value)}
                  maxLength={220}
                  placeholder="Share seasonal greetings and invite members to log reusable-bag actions..."
                  className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810]"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Action Button Text (Optional)
                  </label>
                  <input
                    type="text"
                    value={draft.banner.ctaLabel || ''}
                    onChange={(e) => handleBannerChange('ctaLabel', e.target.value)}
                    maxLength={32}
                    placeholder="View Challenges"
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Destination Screen
                  </label>
                  <select
                    value={draft.banner.ctaTab || 'challenge'}
                    onChange={(e) => handleBannerChange('ctaTab', e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  >
                    <option value="home">Home</option>
                    <option value="challenge">Challenges</option>
                    <option value="proof">Submit Proof</option>
                    <option value="win">Win & Prizes</option>
                    <option value="rank">Rankings</option>
                    <option value="connect">Connect Community</option>
                  </select>
                </div>
              </div>
            </div>
          )}

          {/* Custom Background & Corner Artwork Uploads */}
          <div className="p-5 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 space-y-4">
            <div className="flex items-center gap-2">
              <ImageIcon className="w-4 h-4 text-[#D4AF37]" />
              <h3 className="text-xs font-bold text-[#2C1810] uppercase tracking-wider">
                4. Custom Seasonal Artwork & Background Image (Optional)
              </h3>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Background Image Upload */}
              <div className="p-4 rounded-xl bg-white border border-[#2C1810]/10 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#2C1810]">Background Backdrop Image</span>
                  {draft.artwork.backgroundImageUrl && (
                    <button
                      type="button"
                      onClick={() => handleClearArtwork('background')}
                      className="text-[11px] font-semibold text-red-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {draft.artwork.backgroundImageUrl && (
                  <div className="relative h-24 rounded-xl overflow-hidden border border-[#2C1810]/10 bg-[#fbf7ed]">
                    <img
                      src={draft.artwork.backgroundImageUrl}
                      alt="Uploaded seasonal backdrop preview"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="appearance-bg-upload"
                    type="file"
                    accept="image/png, image/jpeg, image/jpg, image/webp, image/svg+xml"
                    onChange={(e) => handleArtworkFileUpload('background', e)}
                    className="hidden"
                  />
                  <label
                    htmlFor="appearance-bg-upload"
                    className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#2C1810] text-[#D4AF37] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer hover:bg-[#3E2723] transition-colors"
                  >
                    {isUploadingBg ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Uploading...</span>
                      </>
                    ) : (
                      <>
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Backdrop</span>
                      </>
                    )}
                  </label>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Or Hosted Backdrop Image URL
                  </label>
                  <input
                    type="url"
                    value={draft.artwork.backgroundImageUrl || ''}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      setDraft((prev) => {
                        const next = {
                          ...prev,
                          artwork: { ...prev.artwork, backgroundImageUrl: val },
                        };
                        if (isPreviewing) onStartPreview(next);
                        return next;
                      });
                    }}
                    placeholder="https://res.cloudinary.com/..."
                    className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between text-[11px] text-[#5D4037] mb-1">
                    <span>Backdrop Visibility (preserves text contrast)</span>
                    <span className="font-bold tabular-nums">
                      {Math.round((draft.artwork.backgroundOpacity || 0.14) * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.06}
                    max={0.3}
                    step={0.02}
                    value={draft.artwork.backgroundOpacity || 0.14}
                    onChange={(e) => {
                      const op = Number(e.target.value);
                      setDraft((prev) => {
                        const next = {
                          ...prev,
                          artwork: { ...prev.artwork, backgroundOpacity: op },
                        };
                        if (isPreviewing) onStartPreview(next);
                        return next;
                      });
                    }}
                    className="w-full accent-[#2C1810]"
                  />
                </div>
              </div>

              {/* Corner Accent Artwork Upload */}
              <div className="p-4 rounded-xl bg-white border border-[#2C1810]/10 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#2C1810]">Custom Corner Ornament (Optional)</span>
                  {draft.artwork.cornerAccentUrl && (
                    <button
                      type="button"
                      onClick={() => handleClearArtwork('corner')}
                      className="text-[11px] font-semibold text-red-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Remove</span>
                    </button>
                  )}
                </div>

                {draft.artwork.cornerAccentUrl && (
                  <div className="relative w-20 h-20 rounded-xl overflow-hidden border border-[#2C1810]/10 bg-[#fbf7ed] p-1">
                    <img
                      src={draft.artwork.cornerAccentUrl}
                      alt="Uploaded corner ornament preview"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-contain"
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="appearance-corner-upload"
                    type="file"
                    accept="image/png, image/jpeg, image/jpg, image/webp, image/svg+xml"
                    onChange={(e) => handleArtworkFileUpload('corner', e)}
                    className="hidden"
                  />
                  <label
                    htmlFor="appearance-corner-upload"
                    className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#FDFBF7] hover:bg-[#F5EFEB] text-[#2C1810] border border-[#2C1810]/20 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    {isUploadingCorner ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Uploading...</span>
                      </>
                    ) : (
                      <>
                        <Upload className="w-3.5 h-3.5" />
                        <span>Upload Corner Accent</span>
                      </>
                    )}
                  </label>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold text-[#5D4037] mb-1">
                    Or Hosted Ornament URL
                  </label>
                  <input
                    type="url"
                    value={draft.artwork.cornerAccentUrl || ''}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      setDraft((prev) => {
                        const next = {
                          ...prev,
                          artwork: { ...prev.artwork, cornerAccentUrl: val },
                        };
                        if (isPreviewing) onStartPreview(next);
                        return next;
                      });
                    }}
                    placeholder="https://res.cloudinary.com/..."
                    className="w-full px-3 py-2 rounded-xl bg-[#FDFBF7] border border-[#2C1810]/15 text-xs text-[#2C1810]"
                  />
                </div>

                <p className="text-[11px] text-[#8D6E63] leading-relaxed">
                  Leave empty to use the built-in seasonal gold & evergreen SVG filigree.
                </p>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="p-4 rounded-2xl bg-[#FDFBF7] border border-[#2C1810]/10 text-xs text-[#5D4037]">
          <strong>Original Appearance</strong> keeps A-ReUse in its clean baseline presentation with no seasonal banners, corner accents, or snowfall effects.
        </div>
      )}

      {/* Action Footer */}
      <div className="pt-4 border-t border-[#2C1810]/10 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={isPreviewing ? handleCancelDraftAndPreview : handleStartPreview}
            disabled={isSaving || isUploadingBg || isUploadingCorner}
            className={`min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer border disabled:opacity-50 ${
              isPreviewing
                ? 'bg-[#2F5B46] text-white border-[#2F5B46]'
                : 'bg-white text-[#2C1810] border-[#2C1810]/20 hover:bg-[#FDFBF7]'
            }`}
          >
            {isPreviewing ? (
              <>
                <X className="w-3.5 h-3.5" />
                <span>Cancel Preview</span>
              </>
            ) : (
              <>
                <Eye className="w-3.5 h-3.5" />
                <span>Preview Appearance</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleCancelDraftAndPreview}
            disabled={isSaving}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-white hover:bg-[#F5EFEB] text-[#795548] border border-[#2C1810]/15 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Discard Edits</span>
          </button>
        </div>

        <button
          type="button"
          onClick={handleActivate}
          disabled={isSaving || isUploadingBg || isUploadingCorner}
          className="min-h-[44px] px-6 py-2.5 rounded-xl bg-[#2C1810] hover:bg-[#3E2723] text-[#D4AF37] border border-[#D4AF37]/50 text-xs font-bold inline-flex items-center gap-2 transition-all cursor-pointer disabled:opacity-50 shadow-xs"
        >
          {isSaving ? (
            <>
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>Saving Appearance...</span>
            </>
          ) : (
            <>
              <Check className="w-4 h-4" />
              <span>
                {isOriginalDraft ? 'Save & Restore Original' : 'Save & Activate Appearance'}
              </span>
            </>
          )}
        </button>
      </div>
    </section>
  );
};
