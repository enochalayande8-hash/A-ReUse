export interface EnvironmentalFact {
  id: string;
  source: 'UNEP' | 'WHO' | 'UNESCO' | 'IPCC';
  citationTitle: string;
  category: 'plastic-pollution' | 'health' | 'ocean-education' | 'climate';
  fact: string;
  actionTip: string;
}

export const ENVIRONMENTAL_EDUCATION_FACTS: EnvironmentalFact[] = [
  {
    id: 'unep_single_use_lifespan',
    source: 'UNEP',
    citationTitle: 'UNEP — Single-Use Plastics: A Roadmap for Sustainability',
    category: 'plastic-pollution',
    fact: 'According to the United Nations Environment Programme (UNEP), only about 9% of all plastic waste ever made has been recycled, and roughly 5 trillion single-use plastic bags are consumed worldwide each year.',
    actionTip: 'Keep two compact foldable cloth bags by your door or backpack so checkout bags are never needed.',
  },
  {
    id: 'who_microplastics_health',
    source: 'WHO',
    citationTitle: 'WHO — Dietary and Inhalation Exposure to Microplastics',
    category: 'health',
    fact: 'The World Health Organization (WHO) highlights that degrading single-use plastics shed microplastics into waterways, food chains, and municipal drainage systems — making source reduction one of the most effective public-health protections.',
    actionTip: 'Carry a reusable tote for fresh market produce and packaged groceries to prevent plastic bag breakdown.',
  },
  {
    id: 'unesco_ocean_plastic',
    source: 'UNESCO',
    citationTitle: 'UNESCO Ocean Literacy & Marine Plastics Brief',
    category: 'ocean-education',
    fact: 'UNESCO ocean-literacy reports estimate that plastics account for around 80% of all marine pollution, with lightweight carrier bags harming coastal ecosystems and clogging urban storm drains.',
    actionTip: 'One durable reusable shopping bag can replace hundreds of thin carrier bags over a single year of errands.',
  },
  {
    id: 'ipcc_materials_emissions',
    source: 'IPCC',
    citationTitle: 'IPCC Sixth Assessment Report — Mitigation & Demand-Side Reduction',
    category: 'climate',
    fact: 'IPCC climate mitigation assessments show that demand-side waste reduction and reuse systems significantly lower lifecycle petrochemical emissions compared with producing and incinerating disposable plastics.',
    actionTip: 'Consolidate shopping trips with reusable bags and refuse extra double-bagging at checkout.',
  },
  {
    id: 'unep_drainage_flooding',
    source: 'UNEP',
    citationTitle: 'UNEP Urban Waste & Plastics Guidance',
    category: 'plastic-pollution',
    fact: 'UNEP urban waste reviews document how discarded single-use plastic bags block city gutters and storm drains during rainy seasons, worsening flash flooding and waterborne hazards.',
    actionTip: 'Refusing even 2–3 disposable bags a week prevents more than 120 bags per year from entering local waste streams.',
  },
  {
    id: 'who_open_burning',
    source: 'WHO',
    citationTitle: 'WHO — Air Pollution & Plastic Waste Burning Advisory',
    category: 'health',
    fact: 'WHO air-quality guidance warns that uncollected single-use plastic waste is frequently burned outdoors, releasing toxic dioxins, furans, and fine particulate matter that harm respiratory health.',
    actionTip: 'Encourage friends or classmates to switch to reusable carry bags — community habits cut local plastic burning.',
  },
  {
    id: 'unesco_behavior_education',
    source: 'UNESCO',
    citationTitle: 'UNESCO — Education for Sustainable Development (ESD)',
    category: 'ocean-education',
    fact: 'UNESCO Education for Sustainable Development emphasizes that everyday community challenges and peer accountability turn environmental knowledge into lasting low-waste habits.',
    actionTip: 'Document your reusable bag trips and review fellow members honestly to reinforce sustainable community norms.',
  },
  {
    id: 'ipcc_circular_reuse',
    source: 'IPCC',
    citationTitle: 'IPCC — Industry & Circular Material Flows',
    category: 'climate',
    fact: 'Per IPCC lifecycle findings, repeated reuse of existing woven or canvas bags minimizes per-trip carbon footprint far more effectively than switching from one disposable material to another.',
    actionTip: 'Wash and mend the reusable bags you already own so every bag reaches hundreds of verified trips.',
  },
];

import { getCachedCategory, setCachedCategory } from '../services/localFirst/cacheManager';

export function getEnvironmentalFactByIndex(index: number): EnvironmentalFact {
  const safeIdx =
    ((Math.floor(index) % ENVIRONMENTAL_EDUCATION_FACTS.length) +
      ENVIRONMENTAL_EDUCATION_FACTS.length) %
    ENVIRONMENTAL_EDUCATION_FACTS.length;
  return ENVIRONMENTAL_EDUCATION_FACTS[safeIdx];
}

export function getDailyEnvironmentalFact(offset = 0): EnvironmentalFact {
  const daySeed = Math.floor(Date.now() / (24 * 60 * 60 * 1000));
  return getEnvironmentalFactByIndex(daySeed + offset);
}

export async function ensureEducationCatalogCached(): Promise<EnvironmentalFact[]> {
  const cached = await getCachedCategory<EnvironmentalFact[]>('educationCatalog');
  if (cached && cached.freshness === 'fresh' && Array.isArray(cached.data) && cached.data.length > 0) {
    return cached.data;
  }
  await setCachedCategory('educationCatalog', ENVIRONMENTAL_EDUCATION_FACTS);
  return ENVIRONMENTAL_EDUCATION_FACTS;
}
