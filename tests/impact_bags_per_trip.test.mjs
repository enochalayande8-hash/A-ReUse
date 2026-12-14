import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  BAGS_AVOIDED_PER_TRIP,
  calculateBagsAvoidedForSubmission,
  calculateCo2eAvoidedRange,
  normalizeImpactSettings,
} from '../src/utils/impactUtils.ts';

test('each verified trip awards exactly 1 bag avoided and 0 when rejected', () => {
  assert.equal(BAGS_AVOIDED_PER_TRIP, 1);
  assert.equal(calculateBagsAvoidedForSubmission(true), 1);
  assert.equal(calculateBagsAvoidedForSubmission(false), 0);
  assert.deepEqual(calculateCo2eAvoidedRange(calculateBagsAvoidedForSubmission(true)), {
    co2eMin: 15,
    co2eMax: 33,
  });
  assert.deepEqual(calculateCo2eAvoidedRange(calculateBagsAvoidedForSubmission(false)), {
    co2eMin: 0,
    co2eMax: 0,
  });
});

test('normalizeImpactSettings overrides legacy bagsInOneReusable=10 to 1', () => {
  const normalizedFromLegacy = normalizeImpactSettings({
    bagsInOneReusable: 10,
    co2eMinGramsPerBag: 15,
    co2eMaxGramsPerBag: 33,
    pointsPerApprovedAction: 10,
    updatedAt: '2026-12-13T12:00:00.000Z',
    updatedBy: 'admin@awarenessglobal.org',
  });

  assert.equal(normalizedFromLegacy.bagsInOneReusable, 1);
  assert.equal(normalizedFromLegacy.co2eMinGramsPerBag, 15);
  assert.equal(normalizedFromLegacy.co2eMaxGramsPerBag, 33);
  assert.equal(normalizedFromLegacy.pointsPerApprovedAction, 10);
  assert.equal(normalizedFromLegacy.updatedBy, 'admin@awarenessglobal.org');

  const normalizedDefault = normalizeImpactSettings();
  assert.equal(normalizedDefault.bagsInOneReusable, 1);
});

test('no submission approval, peer-review, fallback, or reconciliation path multiplies USED_REUSABLE_BAG by 10', () => {
  const root = process.cwd();
  const filesToAudit = [
    'src/services/firebase/firestoreService.ts',
    'api/peer-reviews/check-fallback.ts',
    'server.ts',
    'src/pages/TopAdminPanel.tsx',
  ];

  for (const rel of filesToAudit) {
    const content = fs.readFileSync(path.join(root, rel), 'utf-8');
    assert.equal(
      content.includes('bagsPerReusable'),
      false,
      `${rel} must not contain legacy bagsPerReusable multiplier`
    );
    assert.equal(
      /bagsInOneReusable\s*:\s*10/.test(content),
      false,
      `${rel} must not default bagsInOneReusable to 10`
    );
    assert.equal(
      /USED_REUSABLE_BAG['"]\s*\?\s*(?:settings\.)?bags/.test(content),
      false,
      `${rel} must not branch USED_REUSABLE_BAG to multiply bags`
    );
  }

  const dbJson = JSON.parse(fs.readFileSync(path.join(root, 'data/db.json'), 'utf-8'));
  assert.equal(dbJson.impactSettings.bagsInOneReusable, 1);
});
