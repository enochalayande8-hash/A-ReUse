import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_ORIGINAL_APPEARANCE } from '../src/types/index.ts';
import {
  APPEARANCE_PRESETS,
  APPEARANCE_PRESET_LIST,
  buildAppearanceFromPreset,
  getAppearancePreset,
  getEffectiveSnowParticleCount,
  isAppearanceEffectivelyActive,
  normalizeAppearanceConfig,
  sanitizeAppearanceMediaUrl,
} from '../src/utils/appearancePresets.ts';
import { CACHE_POLICIES } from '../src/services/localFirst/cacheManager.ts';

test('Original Appearance is permanent default and active check returns false when original or disabled', () => {
  assert.equal(APPEARANCE_PRESETS.original.isPermanentDefault, true);
  assert.equal(DEFAULT_ORIGINAL_APPEARANCE.themeId, 'original');
  assert.equal(DEFAULT_ORIGINAL_APPEARANCE.enabled, false);
  assert.equal(isAppearanceEffectivelyActive(DEFAULT_ORIGINAL_APPEARANCE), false);
  assert.equal(isAppearanceEffectivelyActive(null), false);
  assert.equal(isAppearanceEffectivelyActive(undefined), false);

  const disabledChristmas = { ...APPEARANCE_PRESETS.christmas.defaultConfig, enabled: false };
  assert.equal(isAppearanceEffectivelyActive(disabledChristmas), false);
});

test('Christmas Appearance preset provides tasteful gold, brown, pine defaults and gentle snowfall', () => {
  const xmas = buildAppearanceFromPreset('christmas');
  assert.equal(xmas.themeId, 'christmas');
  assert.equal(xmas.enabled, true);
  assert.equal(isAppearanceEffectivelyActive(xmas), true);
  assert.equal(xmas.decorations.snowfallEnabled, true);
  assert.equal(xmas.decorations.snowIntensity, 'gentle');
  assert.equal(xmas.decorations.bannerVisible, true);
  assert.equal(getEffectiveSnowParticleCount(xmas, false), 16);
  assert.equal(getEffectiveSnowParticleCount(xmas, true), 0);

  const festive = {
    ...xmas,
    decorations: { ...xmas.decorations, snowIntensity: 'festive' },
  };
  assert.equal(getEffectiveSnowParticleCount(festive, false), 28);
});

test('Reusable registry supports future seasonal and environmental campaign presets', () => {
  const expectedIds = [
    'original',
    'christmas',
    'easter',
    'world_environment_day',
    'climate_campaign',
    'reuse_campaign',
    'custom_seasonal',
  ];
  for (const id of expectedIds) {
    const preset = getAppearancePreset(id);
    assert.equal(preset.id, id);
    const built = buildAppearanceFromPreset(id);
    assert.equal(built.themeId, id);
  }
  assert.equal(APPEARANCE_PRESET_LIST.length >= expectedIds.length, true);
});

test('normalizeAppearanceConfig safely falls back on unknown/corrupted payloads and sanitizes media URLs', () => {
  const fallback = normalizeAppearanceConfig({ themeId: 'non_existent_theme' });
  assert.equal(fallback.themeId, 'original');
  assert.equal(fallback.enabled, false);

  const oversizedDataUrl = `data:image/png;base64,${'A'.repeat(40000)}`;
  assert.equal(sanitizeAppearanceMediaUrl('blob:https://example.com/123'), '');
  assert.equal(sanitizeAppearanceMediaUrl(oversizedDataUrl), '');
  assert.equal(sanitizeAppearanceMediaUrl('https://res.cloudinary.com/demo/image/upload/v1/xmas.webp'), 'https://res.cloudinary.com/demo/image/upload/v1/xmas.webp');

  const normalized = normalizeAppearanceConfig({
    themeId: 'christmas',
    enabled: true,
    artwork: {
      backgroundImageUrl: 'blob:http://localhost:3000/abc',
      cornerAccentUrl: 'https://res.cloudinary.com/demo/image/upload/v1/holly.png',
      backgroundOpacity: 0.99,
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
  });

  assert.equal(normalized.artwork.backgroundImageUrl, '');
  assert.equal(normalized.artwork.cornerAccentUrl, 'https://res.cloudinary.com/demo/image/upload/v1/holly.png');
  assert.equal(normalized.artwork.backgroundOpacity, 0.32);
});

test('appearance cache policy uses local-first publicCache without excessive expirychurn', () => {
  assert.equal(CACHE_POLICIES.appearance.store, 'publicCache');
  assert.equal(CACHE_POLICIES.appearance.priority, 'critical');
  assert.equal(CACHE_POLICIES.appearance.softTtlMs >= 6 * 60 * 60 * 1000, true);
  assert.equal(CACHE_POLICIES.appearance.maxRetentionMs >= 7 * 24 * 60 * 60 * 1000, true);
});

test('Appearance Manager integrates securely with Organizational Profile, preview isolation, and firestore.rules', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  const topAdminSource = fs.readFileSync(path.resolve('src/pages/TopAdminPanel.tsx'), 'utf8');
  const managerSource = fs.readFileSync(path.resolve('src/components/AppearanceManagerSection.tsx'), 'utf8');
  const rulesSource = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');

  // Preview state auto-clears whenever user is not Top Admin
  assert.match(appSource, /if\s*\(!isTopAdmin\s*&&\s*previewAppearance\)\s*\{\s*setPreviewAppearance\(null\);/s);
  assert.match(appSource, /isTopAdmin\s*&&\s*previewAppearance\s*\?\s*previewAppearance\s*:\s*publishedAppearance/);

  // Appearance Manager sits strictly inside TopAdminPanel organization tab
  assert.match(topAdminSource, /activeTab\s*===\s*'organization'[\s\S]*?<AppearanceManagerSection/);

  // Appearance Manager uses brand Cloudinary upload pipeline & cancel preview action
  assert.match(managerSource, /folderType:\s*'brand'/);
  assert.match(managerSource, /Cancel Preview/);
  assert.match(managerSource, /Deactivate to Original/);

  // firestore.rules restricts settings write to isTopAdmin()
  assert.match(
    rulesSource,
    /match\s+\/settings\/\{settingId\}[\s\S]*?allow\s+list:\s*if\s+isTopAdmin\(\);[\s\S]*?allow\s+write:\s*if\s+isTopAdmin\(\);/
  );
});

test('Appearance Manager preserves preview draft edits, surfaces publish errors, and aligns save timestamps', () => {
  const firestoreServiceSrc = fs.readFileSync(
    path.resolve('src/services/firebase/firestoreService.ts'),
    'utf8'
  );
  const managerSource = fs.readFileSync(
    path.resolve('src/components/AppearanceManagerSection.tsx'),
    'utf8'
  );
  const layerSource = fs.readFileSync(
    path.resolve('src/components/AppearanceLayer.tsx'),
    'utf8'
  );
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');

  // saveSettingToFirestore propagates write failures and aligns updatedAt with catalogVersions
  assert.match(
    firestoreServiceSrc,
    /export async function saveSettingToFirestore[\s\S]*?requestedUpdatedAt[\s\S]*?bumpCatalogVersionInFirestore\(\{ appearanceUpdatedAt: requestedUpdatedAt \}\)[\s\S]*?throw err;/
  );
  assert.match(
    firestoreServiceSrc,
    /export async function saveAppearanceToFirestore[\s\S]*?const savedUpdatedAt = await saveSettingToFirestore\('appearance', normalized\)/
  );

  // AppearanceManagerSection avoids resetting draft on every live preview update
  assert.match(managerSource, /wasPreviewingRef/);
  assert.match(
    managerSource,
    /else if \(!wasPreviewingRef\.current && previewAppearance\) \{\s*setDraft\(cloneAppearanceConfig\(previewAppearance\)\);\s*\}/
  );

  // Floating preview bar and App surface publish errors instead of dropping rejections
  assert.match(layerSource, /errorMessage\?: string \| null;/);
  assert.match(appSource, /previewAppearanceError/);
  assert.match(appSource, /errorMessage=\{previewAppearanceError\}/);
});

