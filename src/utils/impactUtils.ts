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

let activeImpactSettings: ImpactSettings = normalizeImpactSettings();

export function setActiveImpactSettings(raw?: Partial<ImpactSettings> | null): ImpactSettings {
  activeImpactSettings = normalizeImpactSettings(raw);
  return activeImpactSettings;
}

export function getActiveImpactSettings(): ImpactSettings {
  return activeImpactSettings;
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

export interface Co2eUserMetricsLike {
  verifiedCo2eAvoidedGramsMin?: number | null;
  verifiedCo2eAvoidedGramsMax?: number | null;
  verifiedBagsAvoided?: number | null;
  verifiedReusableBagUses?: number | null;
  verifiedActionsCount?: number | null;
}

export function resolveUserCo2eGramsRange(
  user?: Co2eUserMetricsLike | null,
  impactSettings?: Partial<ImpactSettings> | null
): { co2eMinGrams: number; co2eMaxGrams: number } {
  const rawBags = Number(user?.verifiedBagsAvoided);
  const rawUses = Number(user?.verifiedReusableBagUses);
  const rawActions = Number(user?.verifiedActionsCount);
  const safeBags = Number.isFinite(rawBags) && rawBags > 0 ? rawBags : 0;
  const safeUses = Number.isFinite(rawUses) && rawUses > 0 ? rawUses : 0;
  const safeActions = Number.isFinite(rawActions) && rawActions > 0 ? rawActions : 0;
  const bagsOrActions = safeBags > 0 ? safeBags : safeUses > 0 ? safeUses : safeActions;

  if (bagsOrActions <= 0) {
    return { co2eMinGrams: 0, co2eMaxGrams: 0 };
  }

  const normalized = normalizeImpactSettings(impactSettings || activeImpactSettings);
  const computed = calculateCo2eAvoidedRange(
    bagsOrActions,
    normalized.co2eMinGramsPerBag,
    normalized.co2eMaxGramsPerBag
  );

  return {
    co2eMinGrams: computed.co2eMin,
    co2eMaxGrams: computed.co2eMax,
  };
}

export function formatCo2eRangeNumbers(minGrams?: number | null, maxGrams?: number | null): string {
  const safeMin = Number.isFinite(Number(minGrams)) ? Math.max(0, Number(minGrams)) : 0;
  const safeMax = Number.isFinite(Number(maxGrams)) ? Math.max(safeMin, Number(maxGrams)) : safeMin;
  if (safeMin === 0 && safeMax === 0) {
    return '0.00–0.00';
  }
  const minKg = safeMin / 1000;
  const maxKg = safeMax / 1000;
  const decimals = maxKg < 0.1 || (minKg > 0 && minKg < 0.01) ? 3 : maxKg < 10 ? 2 : 1;
  return `${minKg.toFixed(decimals)}–${maxKg.toFixed(decimals)}`;
}

export function formatCo2eRangeWithUnit(minGrams?: number | null, maxGrams?: number | null): string {
  return `${formatCo2eRangeNumbers(minGrams, maxGrams)} kg`;
}

export function formatSingleCo2eKg(kgValue?: number | null): string {
  const kg = Number.isFinite(Number(kgValue)) ? Math.max(0, Number(kgValue)) : 0;
  if (kg === 0) return '0.00 kg';
  const decimals = kg < 0.1 ? 3 : kg < 10 ? 2 : 1;
  return `${kg.toFixed(decimals)} kg`;
}

