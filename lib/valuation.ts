// The radar's value model, version radar-2.
//
// A token launch is priced the way a market prices one: against the tokens
// that already trade. For each category, the comparables are the live-token
// protocols in the same snapshot, in the same category, and the multiple is
// their median market-cap-to-TVL ratio. A category with too few live tokens
// to trust falls back to the whole market's median, and every multiple is
// clamped, so one outlier protocol can never set a category's price.
//
//   comparable = median(mcap_usd / tvl_usd) over live protocols of the category
//                (at least MIN_SAMPLES of them), else the global median
//   multiple   = clamp(comparable, MULT_FLOOR, MULT_CAP)
//   growth     = clamp(change_7d, GROWTH_FLOOR, GROWTH_CAP) per cent
//   growthMult = 1 + (growth / 100) x GROWTH_WEIGHT
//   breadth    = 1 + BREADTH_STEP x min(chains - 1, BREADTH_CHAIN_CAP)
//   maturity   = MATURITY_FLOOR + (1 - MATURITY_FLOOR) x min(age, MATURITY_DAYS) / MATURITY_DAYS
//   implied    = round(tvl_usd x multiple x growthMult x breadth x maturity)
//
// TVL is the size of the business, the comparable multiple is what the
// market pays per dollar of it, growth is momentum, breadth is how many
// chains the protocol's footprint spans, and maturity is how long it has
// run with no token on record. Age unknown uses UNKNOWN_AGE_DAYS. No
// protocol name is ever special-cased: the same function scores every row,
// and the dashboard recomputes each row from the same figures.

import { ageDays, finite, type Snapshot, type SnapshotProtocol } from './snapshot.ts';

/** The model's constants, as the dashboard states them and the sandbox may vary them. */
export interface ModelConstants {
  min_samples: number;
  mult_floor: number;
  mult_cap: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  breadth_step: number;
  breadth_chain_cap: number;
  maturity_floor: number;
  maturity_days: number;
  unknown_age_days: number;
}

export const MODEL: ModelConstants = {
  min_samples: 4,
  mult_floor: 0.05,
  mult_cap: 1.5,
  growth_weight: 0.6,
  growth_floor: -50,
  growth_cap: 150,
  breadth_step: 0.03,
  breadth_chain_cap: 10,
  maturity_floor: 0.7,
  maturity_days: 1095,
  unknown_age_days: 365,
};

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'radar-2';

/** The median of a sorted array, or null when it is empty. */
function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * The comparable multiples: one median mcap/TVL per category, from the
 * snapshot's own live-token protocols, plus the global median as the fallback.
 * A category needs at least `min_samples` live protocols; fewer than that and
 * its median is one protocol's luck, so the global median is used instead.
 */
export function comparables(snapshot: Snapshot, model: ModelConstants = MODEL): {
  byCategory: Map<string, { multiple: number; samples: number; fallback: boolean }>;
  globalMultiple: number;
  globalSamples: number;
} {
  const live = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const global = median(live.map((p) => p.mcap_usd! / p.tvl_usd).sort((a, b) => a - b));
  const globalMultiple = Math.min(model.mult_cap, Math.max(model.mult_floor, global ?? 0.2));
  const byCat = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? 'Other';
    const list = byCat.get(key) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    byCat.set(key, list);
  }
  const byCategory = new Map<string, { multiple: number; samples: number; fallback: boolean }>();
  for (const [key, ratios] of byCat) {
    ratios.sort((a, b) => a - b);
    if (ratios.length >= model.min_samples) {
      const m = median(ratios) ?? globalMultiple;
      byCategory.set(key, {
        multiple: Math.min(model.mult_cap, Math.max(model.mult_floor, m)),
        samples: ratios.length,
        fallback: false,
      });
    }
  }
  return { byCategory, globalMultiple, globalSamples: live.length };
}

/** The multiple one protocol's category carries, with its provenance. */
export function categoryMultiple(
  p: SnapshotProtocol,
  comps: ReturnType<typeof comparables>,
): { multiple: number; samples: number; fallback: boolean } {
  const hit = comps.byCategory.get(p.category ?? 'Other');
  if (hit !== undefined) return hit;
  return { multiple: comps.globalMultiple, samples: comps.globalSamples, fallback: true };
}

/** Every factor of one protocol's implied value, and the value itself. */
export interface Valuation {
  implied: number;
  multiple: number;
  multipleSamples: number;
  multipleFallback: boolean;
  growthPct: number;
  growthMult: number;
  breadthMult: number;
  maturityMult: number;
  age: number | null;
}

/** Round to four decimals for display; the implied value itself stays a whole dollar. */
export const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Score one protocol from the snapshot's own figures and its category's comparables. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  comps: ReturnType<typeof comparables>,
  model: ModelConstants = MODEL,
): Valuation {
  const age = ageDays(asOf, protocol.listed_at);
  const { multiple, samples, fallback } = categoryMultiple(protocol, comps);
  const rawGrowth = finite(protocol.change_7d, 0);
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const extraChains = Math.max(0, Math.min(protocol.chains.length - 1, model.breadth_chain_cap));
  const breadthMult = 1 + model.breadth_step * extraChains;
  const ageForModel = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_floor +
    (1 - model.maturity_floor) * (Math.min(Math.max(ageForModel, 0), model.maturity_days) / model.maturity_days);
  const implied = Math.max(
    1,
    Math.round(protocol.tvl_usd * multiple * growthMult * breadthMult * maturityMult),
  );
  return { implied, multiple, multipleSamples: samples, multipleFallback: fallback, growthPct, growthMult, breadthMult, maturityMult, age };
}
