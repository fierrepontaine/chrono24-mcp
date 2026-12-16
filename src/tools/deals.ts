import { z } from "zod";
import type { WatchDetail } from "../parsers/detail.js";
import { countryCode } from "../parsers/location.js";
import { isoCountry, moneySchema, getWatchInput, getWatchesInput } from "./schemas.js";
import {
  calculateMargin,
  negotiateInput,
  negotiatePrice,
  estimateResale,
  marketInput,
  normalizeReference,
  type Observation,
} from "./resale.js";

export const listingIds = getWatchesInput.ids;
export const strictInput = { ids: listingIds, countries: z.array(isoCountry).min(1).max(10) };
const locationShape = {
  id: getWatchInput.id,
  location: z.string(),
  countryCode: z.string().nullable(),
  url: z.string(),
};
const errors = z.array(z.object({ id: z.string(), error: z.string() }));
export const strictOutput = {
  matches: z.array(z.object(locationShape)),
  excluded: z.array(z.object(locationShape)),
  errors,
};
export const originalOutput = {
  ...locationShape,
  originalPrice: moneySchema.nullable(),
  priceDisplay: z.string(),
  raw: z.string(),
};
export const historyOutput = {
  id: getWatchInput.id,
  observations: z.array(
    moneySchema.extend({
      firstSeen: z.string(),
      lastSeen: z.string(),
      checks: z.number(),
      changePct: z.number().nullable(),
    }),
  ),
  drops: z.number(),
  note: z.string(),
};
export const verifiedInput = {
  ids: listingIds.optional().describe("Explicit shortlist. Otherwise search by query or exact reference."),
  query: z.string().trim().min(1).optional(),
  referenceNumber: marketInput.referenceNumber.optional(),
  countries: z.array(isoCountry).max(10).optional(),
  currency: marketInput.currency.describe("Seller currency to accept. No conversion."),
  maxChecks: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(5)
    .describe("Only limits automatic discovery. Explicit IDs are all checked."),
  maxPrice: z.number().positive().optional().describe("Ceiling in seller currency."),
  requireFullSet: z.boolean().default(false),
  observations: marketInput.observations,
  maxAgeDays: marketInput.maxAgeDays,
  resalePlan: z
    .object(negotiateInput)
    .omit({ resalePrice: true, currency: true, askingPrice: true })
    .optional()
    .describe(
      "Apply your fees and profit target to a resale at the lower quartile of matching completed sales.",
    ),
};
const inspection = z.object({
  ...locationShape,
  originalPrice: moneySchema.nullable(),
  referenceNumber: z.string(),
  title: z.string(),
  year: z.string(),
  condition: z.string(),
  scope: z.string(),
  availability: z.string(),
  fullSet: z.boolean().nullable(),
  flags: z.array(z.string()),
  evidence: z.array(z.string()),
  soldCount: z.number(),
  saleSources: z.array(z.string()),
  scenario: z
    .object({
      resalePrice: z.number(),
      profit: z.number(),
      maxPurchase: z.number().nullable(),
      openingOffer: z.number().nullable(),
      meetsTarget: z.boolean(),
    })
    .nullable(),
  soldMedian: z.number().nullable(),
  discountPct: z.number().nullable(),
  verdict: z.enum([
    "excluded",
    "review",
    "insufficient_sales",
    "above_benchmark",
    "below_target",
    "candidate",
  ]),
});
export const verifiedOutput = {
  checked: z.number(),
  listings: z.array(inspection),
  errors,
  note: z.string(),
};
type Options = z.infer<z.ZodObject<typeof verifiedInput>>;
type Listing = WatchDetail & { id: string };

export function locationOf(w: Listing) {
  return { id: w.id, location: w.location, countryCode: countryCode(w.location), url: w.canonicalUrl ?? "" };
}

function scopeOf(text: string): boolean | null {
  if (/no original (box|papers)|sans (coffret|boîte|papiers)/i.test(text)) return false;
  if (/original box/i.test(text) && /original papers/i.test(text)) return true;
  if (/(coffret|boîte) d.origine/i.test(text) && /papiers d.origine/i.test(text)) return true;
  return null;
}
function gradeOf(text: string): Observation["condition"] {
  if (/very good|très bon/i.test(text)) return "very_good";
  if (/\bgood\b|\bbon\b/i.test(text)) return "good";
  if (/unworn|^new|jamais porté|neuf/i.test(text)) return "new";
  if (/fair|satisfaisant/i.test(text)) return "fair";
  if (/poor|incomplete|mauvais/i.test(text)) return "poor";
}
export function asOffer(w: Listing): Observation | null {
  if (!w.originalPrice || !w.reference || !w.canonicalUrl || !inStock(w.availability)) return null;
  const year = w.year.match(/\b\d{4}\b/);
  return {
    ...w.originalPrice,
    referenceNumber: w.reference,
    kind: "asking",
    marketplace: "Chrono24",
    url: w.canonicalUrl,
    date: new Date().toISOString().slice(0, 10),
    country: countryCode(w.location) ?? undefined,
    year: year ? Number(year[0]) : undefined,
    condition: gradeOf(w.condition),
    fullSet: scopeOf(w.scope) ?? undefined,
  };
}
function inStock(text: string) {
  return /^(?:item is )?in stock\b|^(?:l.article est )?en stock\b/i.test(text.trim());
}

const warnings = [
  [
    "movement",
    /outside tolerance|hors tol[ée]rances?|running (?:fast|slow)|loses \d+|ne fonctionne|not (?:running|working)|(?:service|repair) (?:is |may be )?(?:needed|required|necessary)|r[ée]vision (?:est )?(?:[àa] (?:faire|pr[ée]voir)|n[ée]cessaire)/i,
  ],
  [
    "damage",
    /damag(?:ed|e)|cracked|deep scratches|bent|broken|endommag|alt[ée]ration|d[ée]t[ée]rior|tordu|fissur|rayure[s]? profonde|choc important|cass[ée]/i,
  ],
  [
    "replacement",
    /aftermarket|non[- ]original|generic strap|bracelet g[ée]n[ée]rique|pi[èe]ces? non d.origine|redial|repainted|cadran repeint/i,
  ],
  ["parts", /for parts|parts only|pour pi[èe]ces|replica|r[ée]plique/i],
] as const;
export function inspectListing(
  w: Listing,
  options: Options,
  additional: Observation[] = [],
): z.infer<typeof inspection> {
  const location = locationOf(w);
  const price = w.originalPrice;
  const fullSet = scopeOf(w.scope);
  const grade = gradeOf(w.condition);
  const excluded: string[] = [],
    review: string[] = [];
  if (
    options.countries?.length &&
    (!location.countryCode || !options.countries.includes(location.countryCode))
  )
    excluded.push("country_mismatch_or_unknown");
  if (!inStock(w.availability)) excluded.push("stock_unconfirmed");
  if (!price) excluded.push("missing_original_price");
  else if (price.currency !== options.currency) excluded.push("other_currency");
  else if (options.maxPrice && price.amount > options.maxPrice) excluded.push("over_budget");
  if (!normalizeReference(w.reference)) excluded.push("missing_reference");
  else if (
    options.referenceNumber &&
    normalizeReference(options.referenceNumber) !== normalizeReference(w.reference)
  )
    excluded.push("reference_mismatch");
  if (fullSet !== true) (options.requireFullSet ? excluded : review).push("box_or_papers_missing_or_unknown");
  if (!grade || grade === "fair" || grade === "poor") review.push("condition_needs_review");
  if (!w.description || /^Reference number\b/i.test(w.description)) review.push("missing_seller_notes");
  const evidence: string[] = [];
  for (const [code, re] of warnings) {
    const match = re.exec(w.description);
    if (!match) continue;
    (code === "parts" ? excluded : review).push(code);
    const excerpt = w.description
      .slice(Math.max(0, match.index - 65), match.index + match[0].length + 85)
      .trim();
    if (!evidence.includes(excerpt)) evidence.push(excerpt);
  }
  const valuation =
    !excluded.length && grade && fullSet !== null
      ? estimateResale(
          {
            referenceNumber: w.reference,
            currency: options.currency,
            condition: grade,
            fullSet,
            observations: options.observations,
            maxAgeDays: options.maxAgeDays,
            countries: options.countries,
          },
          additional,
        )
      : null;
  const soldMedian = valuation?.estimate ?? null;
  const discountPct = soldMedian && price ? Math.round((1 - price.amount / soldMedian) * 10000) / 100 : null;
  let scenario = null;
  if (options.resalePlan && valuation?.conservative && price) {
    const inputs = { ...options.resalePlan, currency: price.currency, resalePrice: valuation.conservative };
    const { profit } = calculateMargin({ ...inputs, purchasePrice: price.amount });
    const { maxPurchase, openingOffer } = negotiatePrice({ ...inputs, askingPrice: price.amount });
    scenario = {
      resalePrice: inputs.resalePrice,
      profit,
      maxPurchase,
      openingOffer,
      meetsTarget: profit >= options.resalePlan.targetProfit,
    };
  }
  const verdict = excluded.length
    ? "excluded"
    : review.length
      ? "review"
      : discountPct === null
        ? "insufficient_sales"
        : discountPct <= 0
          ? "above_benchmark"
          : scenario && !scenario.meetsTarget
            ? "below_target"
            : "candidate";
  return {
    ...location,
    title: [w.brand, w.model].filter(Boolean).join(" "),
    referenceNumber: w.reference,
    year: w.year,
    originalPrice: price,
    scope: w.scope,
    condition: w.condition,
    availability: w.availability,
    fullSet,
    flags: [...excluded, ...review],
    evidence,
    soldCount: valuation?.sales.count ?? 0,
    saleSources: valuation?.evidence.slice(0, 10).map((item) => item.url) ?? [],
    scenario,
    soldMedian,
    discountPct,
    verdict,
  };
}
