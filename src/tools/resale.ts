import { readFileSync } from "node:fs";
import { z } from "zod";
import { isoCountry } from "./schemas.js";

const currencyCode = z
  .string()
  .regex(/^[A-Za-z]{3}$/)
  .toUpperCase();
const currency = currencyCode.default("EUR");
const amount = z.number().finite().min(0).max(1e9).multipleOf(0.01);
const pct = z.number().min(0).max(99.99).multipleOf(0.01);
const costs = {
  currency,
  resalePrice: amount.positive(),
  commissionPct: pct.describe("Percentage of gross resale price. Enter 7 for 7%."),
  shipping: amount.default(0).describe("Insured shipping for both legs."),
  authentication: amount.default(0),
  service: amount.default(0).describe("Repair or service allowance."),
  taxes: amount.default(0).describe("Explicit tax provision in the same currency. No automatic tax rules."),
  otherCosts: amount.default(0),
};
export const marginInput = { ...costs, purchasePrice: amount.positive() };
export const negotiateInput = {
  ...costs,
  targetProfit: amount,
  askingPrice: amount.positive().optional(),
  openingDiscountPct: pct
    .default(0)
    .describe("Opening bid discount from the lower of the ceiling and asking price."),
};
const proceedsOutput = {
  currency: currencyCode,
  commission: z.number(),
  fixedCosts: z.number(),
  netProceeds: z.number(),
  note: z.string(),
};
export const marginOutput = {
  ...proceedsOutput,
  profit: z.number(),
  marginPct: z.number(),
  returnOnPurchasePct: z.number(),
  breakEvenSale: z.number(),
};
export const negotiateOutput = {
  ...proceedsOutput,
  maxPurchase: z.number().nullable(),
  openingOffer: z.number().nullable(),
  requiredReduction: z.number().nullable(),
  feasible: z.boolean(),
};
type Inputs<T extends z.ZodRawShape> = z.infer<z.ZodObject<T>>;

const cents = (n: number) => Math.round(n * 100);
function proceeds(input: Inputs<typeof costs>) {
  const sale = cents(input.resalePrice),
    bps = cents(input.commissionPct);
  const commission = Math.round((sale * bps) / 10000);
  const fixed = [input.shipping, input.authentication, input.service, input.taxes, input.otherCosts].reduce(
    (n, c) => n + cents(c),
    0,
  );
  const net = sale - commission - fixed;
  return {
    sale,
    bps,
    fixed,
    net,
    result: {
      currency: input.currency,
      commission: commission / 100,
      fixedCosts: fixed / 100,
      netProceeds: net / 100,
      note: "Scenario only. Unspecified costs are zero. Taxes are the supplied provision.",
    },
  };
}

export function calculateMargin(input: Inputs<typeof marginInput>) {
  const { sale, bps, fixed, net, result } = proceeds(input);
  const cost = cents(input.purchasePrice),
    profit = net - cost;
  return {
    ...result,
    profit: profit / 100,
    marginPct: Math.round((profit * 10000) / sale) / 100,
    returnOnPurchasePct: Math.round((profit * 10000) / cost) / 100,
    breakEvenSale: Math.ceil(((cost + fixed) * 10000) / (10000 - bps)) / 100,
  };
}

export function negotiatePrice(input: Inputs<typeof negotiateInput>) {
  const { net, result } = proceeds(input);
  const max = net - cents(input.targetProfit);
  const ask = input.askingPrice === undefined ? null : cents(input.askingPrice);
  const opening = Math.floor((Math.min(ask ?? max, max) * (10000 - cents(input.openingDiscountPct))) / 10000);
  return {
    ...result,
    feasible: max > 0,
    maxPurchase: max > 0 ? max / 100 : null,
    openingOffer: max > 0 ? Math.max(1, opening) / 100 : null,
    requiredReduction: max > 0 && ask !== null ? Math.max(0, ask - max) / 100 : null,
  };
}

const reference = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/[\p{L}\d]/u);
const grade = z.enum(["new", "very_good", "good", "fair", "poor"]);
const observation = z.object({
  marketplace: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Chrono24, Leboncoin, a named dealer or auction house"),
  url: z
    .string()
    .max(2048)
    .url()
    .regex(/^https?:\/\//i)
    .describe("Public evidence URL, used for attribution and deduplication"),
  kind: z
    .enum(["asking", "sale"])
    .describe(
      "Use sale only for an explicitly documented transaction amount. A removed listing is not a sale.",
    ),
  date: z.iso.date().describe("Observation or transaction date, YYYY-MM-DD"),
  referenceNumber: reference,
  currency: currencyCode,
  amount: amount.positive(),
  country: isoCountry.optional(),
  condition: grade.optional(),
  fullSet: z.boolean().optional(),
  year: z.number().int().min(1500).max(2200).optional(),
  sameWatchId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("Shared identifier to deduplicate cross-postings of one watch."),
});
export type Observation = z.infer<typeof observation>;
export const marketInput = {
  referenceNumber: reference,
  currency,
  countries: z.array(isoCountry).max(40).optional(),
  condition: grade.optional(),
  fullSet: z.boolean().optional(),
  yearFrom: z.number().int().optional(),
  yearTo: z.number().int().optional(),
  maxAgeDays: z.number().int().min(1).max(3650).default(180),
  observations: z
    .array(observation)
    .max(500)
    .default([])
    .describe("Public listing or completed sale records. Also reads COMPARABLES_FILE when configured."),
};
type MarketInput = Inputs<typeof marketInput>;
const prices = z.object({
  count: z.number(),
  min: z.number().nullable(),
  median: z.number().nullable(),
  max: z.number().nullable(),
});
const basis = {
  referenceNumber: reference,
  currency: currencyCode,
  excluded: z.record(z.string(), z.number()),
  note: z.string(),
};
export const compareOutput = {
  ...basis,
  markets: z.array(z.object({ marketplace: z.string(), asking: prices, sales: prices })),
  matched: z.array(observation),
};
export const estimateOutput = {
  ...basis,
  sales: prices,
  conservative: z.number().nullable(),
  estimate: z.number().nullable(),
  evidence: z.array(observation),
};

export function loadComparables(file = process.env.COMPARABLES_FILE): Observation[] {
  if (!file) return [];
  const parsed = z
    .array(observation)
    .max(10000)
    .safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success)
    throw Error("Invalid COMPARABLES_FILE row or format: " + parsed.error.issues[0]?.path.join("."));
  return parsed.data;
}
export function normalizeReference(s: string) {
  return s.toUpperCase().replace(/[^\p{L}\d]/gu, "");
}
function sourceKey(raw: string) {
  const url = new URL(raw);
  url.hash = "";
  for (const key of [...url.searchParams.keys()])
    if (/^utm_|^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  const id = url.hostname.match(/(^|\.)chrono24\./i) && url.pathname.match(/--id(\d+)\.htm$/)?.[1];
  return id ? "chrono24:" + id : url.toString();
}
// A repost can link a URL to a watch ID after both have been seen independently.
// Each connected group keeps the first (newest) eligible record of its kind.
function distinctObservations(rows: Observation[]) {
  const first = new Map<string, number>();
  const parent = rows.map((_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  rows.forEach((item, i) => {
    const keys = [item.kind + ":url:" + sourceKey(item.url)];
    if (item.sameWatchId) keys.push(item.kind + ":watch:" + item.sameWatchId);
    for (const key of keys) {
      const previous = first.get(key);
      if (previous === undefined) first.set(key, i);
      else {
        const a = root(previous),
          b = root(i);
        parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  });
  return rows.filter((_, i) => root(i) === i);
}
function select(input: MarketInput, rows: Observation[], today: string, onlySales: boolean) {
  if (input.yearFrom !== undefined && input.yearTo !== undefined && input.yearFrom > input.yearTo)
    throw Error("yearFrom must not exceed yearTo");
  const excluded: Record<string, number> = {};
  const eligible: Observation[] = [];
  const reject = (why: string) => {
    excluded[why] = (excluded[why] ?? 0) + 1;
  };
  for (const item of [...rows].sort((a, b) => b.date.localeCompare(a.date))) {
    const age = (Date.parse(today) - Date.parse(item.date)) / 86400000;
    if (onlySales && item.kind !== "sale") reject("notSale");
    else if (normalizeReference(input.referenceNumber) !== normalizeReference(item.referenceNumber))
      reject("reference");
    else if (item.currency !== input.currency) reject("currency");
    else if (age < 0 || age > input.maxAgeDays) reject("date");
    else if (input.countries?.length && (!item.country || !input.countries.includes(item.country)))
      reject("country");
    else if (input.condition && input.condition !== item.condition) reject("condition");
    else if (input.fullSet !== undefined && input.fullSet !== item.fullSet) reject("fullSet");
    else if (
      (input.yearFrom && (!item.year || item.year < input.yearFrom)) ||
      (input.yearTo && (!item.year || item.year > input.yearTo))
    )
      reject("year");
    else eligible.push(item);
  }
  const matched = distinctObservations(eligible);
  if (matched.length !== eligible.length) excluded.duplicate = eligible.length - matched.length;
  return { referenceNumber: input.referenceNumber, currency: input.currency, excluded, matched };
}
function summary(rows: Observation[]) {
  const values = rows.map((o) => cents(o.amount)).sort((a, b) => a - b);
  const count = values.length,
    mid = Math.floor(count / 2);
  return {
    count,
    min: count ? values[0] / 100 : null,
    max: count ? values[count - 1] / 100 : null,
    median: count ? Math.round((values[mid] + values[count - 1 - mid]) / 2) / 100 : null,
  };
}
export function compareMarkets(
  input: MarketInput,
  additional: Observation[] = [],
  today = new Date().toISOString().slice(0, 10),
) {
  const data = select(input, [...additional, ...input.observations], today, false);
  const groups = new Map<string, Observation[]>();
  for (const o of data.matched) {
    const key = o.marketplace.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(o);
  }
  return {
    ...data,
    markets: [...groups.values()].map((rows) => ({
      marketplace: rows[0].marketplace,
      asking: summary(rows.filter((o) => o.kind === "asking")),
      sales: summary(rows.filter((o) => o.kind === "sale")),
    })),
    note: "Seller asking prices and reported completed sales are separate. Check source links and included fees. No FX conversion.",
  };
}
export function estimateResale(
  input: MarketInput,
  additional: Observation[] = [],
  today = new Date().toISOString().slice(0, 10),
) {
  const { matched, ...basis } = select(input, [...input.observations, ...additional], today, true);
  const sales = summary(matched);
  const sorted = matched.map((o) => o.amount).sort((a, b) => a - b);
  const enough = sales.count >= 3;
  return {
    ...basis,
    sales,
    estimate: enough ? sales.median : null,
    conservative: enough ? sorted[Math.floor((sales.count - 1) * 0.25)] : null,
    evidence: matched,
    note: enough
      ? "Median and lower quartile of supplied sales before costs. Check the linked evidence and condition."
      : "Insufficient comparable sales. Supply at least three distinct completed transactions with sources.",
  };
}
