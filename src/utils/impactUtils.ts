import type { ImpactSettings } from '../types';

/**
 * Authoritative movement rule: each verified shopping/reusable bag trip equals 1 bag avoided.
 */
export const BAGS_AVOIDED_PER_TRIP = 1;

export const DEFAULT_CO2E_MIN_GRAMS_PER_BAG = 15;
export const DEFAULT_CO2E_MAX_GRAMS_PER_BAG = 33;
export const DEFAULT_POINTS_PER_APPROVED_ACTION = 10;

export function calculateBagsAvoidedForSubmission(isApproved: boolean): number {
  return isApproved ? BAGS_AVOIDED_PER_TRIP : 0;
}

export function calculateCo2eAvoidedRange(
  bagsAvoided: number,
  co2eMinGramsPerBag = DEFAULT_CO2E_MIN_GRAMS_PER_BAG,
  co2eMaxGramsPerBag = DEFAULT_CO2E_MAX_GRAMS_PER_BAG
): { co2eMin: number; co2eMax: number } {
  const safeBags = Math.max(0, Number(bagsAvoided) || 0);
  const minPerBag = Math.max(1, Number(co2eMinGramsPerBag) || DEFAULT_CO2E_MIN_GRAMS_PER_BAG);
  const maxPerBag = Math.max(minPerBag, Number(co2eMaxGramsPerBag) || DEFAULT_CO2E_MAX_GRAMS_PER_BAG);
  return {
    co2eMin: safeBags * minPerBag,
    co2eMax: safeBags * maxPerBag,
  };
}

export function normalizeImpactSettings(
  raw?: Partial<ImpactSettings> | null
): ImpactSettings {
  const minGrams = Math.max(
    1,
    Number(raw?.co2eMinGramsPerBag) || DEFAULT_CO2E_MIN_GRAMS_PER_BAG
  );
  const maxGrams = Math.max(
    minGrams,
    Number(raw?.co2eMaxGramsPerBag) || DEFAULT_CO2E_MAX_GRAMS_PER_BAG
  );
  const pointsPerAction = Math.max(
    1,
    Number(raw?.pointsPerApprovedAction) || DEFAULT_POINTS_PER_APPROVED_ACTION
  );

  return {
    bagsInOneReusable: BAGS_AVOIDED_PER_TRIP,
    co2eMinGramsPerBag: minGrams,
    co2eMaxGramsPerBag: maxGrams,
    pointsPerApprovedAction: pointsPerAction,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
    updatedBy: typeof raw?.updatedBy === 'string' && raw.updatedBy ? raw.updatedBy : 'SYSTEM',
  };
}
