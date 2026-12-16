import { describe, it, expect } from "vitest";
import { z } from "zod";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PriceHistory } from "../src/history.js";
import { countryCode, restrictCountries } from "../src/parsers/location.js";
import { originalPrice, parseDetail } from "../src/parsers/detail.js";
import { parseSearchResults } from "../src/parsers/search.js";
import { inspectListing, verifiedInput } from "../src/tools/deals.js";
import {
  calculateMargin,
  compareMarkets,
  estimateResale,
  marketInput,
  marginInput,
  negotiateInput,
  negotiatePrice,
  loadComparables,
  type Observation,
} from "../src/tools/resale.js";
import { registerAnalysis } from "../src/tools/registerAnalysis.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const priceTable = "<table><tr><th>Price</th><td>€8,490 (= $9,340)</td></tr></table>";
const listingFields = {
  brand: "AP",
  model: "Chronograph",
  id: "42",
  reference: "ABC.ST",
  year: "2020",
  location: "France, Arcachon",
  availability: "Item is in stock",
  condition: "Used (Very good)",
  scope: "Original box, original papers",
  canonicalUrl: "https://www.chrono24.com/watches/--id42.htm",
};
const watch = {
  ...parseDetail(
    priceTable + '<c24-watch-notes><div class="js-notes">Excellent condition</div></c24-watch-notes>',
  ),
  ...listingFields,
};
const sale: Observation = {
  marketplace: "Auction",
  kind: "sale",
  currency: "EUR",
  date: "2026-03-01",
  referenceNumber: "abc-st",
  country: "FR",
  amount: 10000,
  url: "https://example.org/1",
  condition: "very_good",
  fullSet: true,
};
const sample = [
  sale,
  { ...sale, amount: 9000, url: "https://example.org/2" },
  { ...sale, amount: 11000, url: "https://example.org/3" },
];
const market = z.object(marketInput).parse({
  currency: "eur",
  referenceNumber: "ABC.ST",
  countries: ["fr"],
  fullSet: true,
  condition: "very_good",
});
const today = "2026-04-15";
const verified = z.object(verifiedInput).parse({ ids: ["42"], countries: ["FR"] });

describe("seller prices and country restrictions", () => {
  it.each([
    ["€15,980 (= $17,580) [Negotiable]", 15980, "EUR"],
    ["17\u202f500 € (= 19 252 $)", 17500, "EUR"],
    ["CHF 10’200", 10200, "CHF"],
    ["€1.234,56", 1234.56, "EUR"],
    ["$225", 225, "USD"],
    ["HK$8,765", 8765, "HKD"],
    ["1 999,50 EUR", 1999.5, "EUR"],
  ] as const)("extracts %s", (raw, amount, currency) =>
    expect(originalPrice(raw)).toEqual({ amount, currency }),
  );
  it.each(["Price on request", "", "¥1,000", "1,250", "0 €", "offers from €123"])(
    "leaves %s unpriced",
    (raw) => expect(originalPrice(raw)).toBeNull(),
  );
  it("preserves both currencies for a detail page", () => {
    expect(watch.originalPrice).toEqual({ amount: 8490, currency: "EUR" });
    expect(watch.priceValue).toBe(9340);
  });
  it("normalizes names and cities without matching stale ISO aliases", () => {
    expect(
      [
        "France",
        "France, Paris",
        "fr",
        "Germany, Berlin",
        "United States of America",
        "Royaume-Uni",
        "ZZ",
        null,
      ].map(countryCode),
    ).toEqual(["FR", "FR", "FR", "DE", "US", "GB", null, null]);
  });
  it("keeps country totals separate from raw pagination", () => {
    const html =
      "<strong>140 listings</strong>" +
      ["IE", "FR", "HU", ""]
        .map(
          (c, i) =>
            '<div class="js-listing-item-container"><a class="js-listing-item-link" href="/--id' +
            i +
            '.htm"></a><p class="wt-listing-item-price">1 000 €</p><button class="wt-listing-item-location"><span>' +
            c +
            "</span></button></div>",
        )
        .join("");
    const raw = parseSearchResults(html, "https://www.chrono24.com/", 2);
    const filtered = restrictCountries(raw, ["fr"]);
    expect(filtered).toMatchObject({
      totalCount: 140,
      count: 1,
      excludedByCountry: 3,
      listings: [{ id: "1", priceValue: 1000, countryCode: "FR" }],
    });
    expect(raw.count).toBe(4);
    expect(restrictCountries(raw, ["IT"]).count).toBe(0);
  });
});
describe("resale and cross-market evidence", () => {
  it("filters date, currency, scope and duplicates before valuing a watch", () => {
    const result = estimateResale(
      market,
      [
        ...sample,
        { ...sale, url: sale.url + "?utm_source=dealer" },
        { ...sale, kind: "asking", amount: 999999 },
        { ...sale, referenceNumber: "ABC.ST.02" },
        { ...sale, fullSet: false },
        { ...sale, condition: "fair" },
        { ...sale, date: "2026-06-03" },
        { ...sale, date: "2020-03-04" },
        { ...sale, currency: "USD" },
        { ...sale, country: "IT" },
      ],
      today,
    );
    expect(result).toMatchObject({
      estimate: 10000,
      conservative: 9000,
      sales: { count: 3 },
      excluded: {
        notSale: 1,
        duplicate: 1,
        reference: 1,
        fullSet: 1,
        condition: 1,
        date: 2,
        currency: 1,
        country: 1,
      },
    });
  });
  it("does not extrapolate from two sales, including syndicated listings", () => {
    const res = estimateResale(
      market,
      sample.map((item, i) => ({ ...item, sameWatchId: i ? "watch1" : "watch2" })),
      today,
    );
    expect(res.sales.count).toBe(2);
    expect(res.estimate).toBeNull();
    expect(res.conservative).toBeNull();
  });
  it("counts a sale once even when a later record links two previously separate sources", () => {
    const bridge = { ...sale, url: sale.url + "?utm_source=dealer", sameWatchId: "one" };
    const repost = { ...sample[1], sameWatchId: "one" };
    for (const rows of [
      [sale, bridge, repost],
      [sale, repost, bridge],
      [repost, bridge, sale],
    ]) {
      const records = [...rows, sample[2]];
      const result = estimateResale(market, records, today);
      expect(result).toMatchObject({ sales: { count: 2 }, excluded: { duplicate: 2 }, estimate: null });
      expect(
        compareMarkets(market, [...records, { ...bridge, kind: "asking" }], today).markets,
      ).toMatchObject([{ asking: { count: 1 }, sales: { count: 2 } }]);
    }
  });
  it("retains the newest matching observation in a group of linked records", () => {
    const rows = [
      { ...sale, sameWatchId: "one" },
      { ...sample[1], sameWatchId: "one", date: "2026-03-05" },
      { ...sale, date: "2026-03-10", amount: 8800 },
    ];
    expect(compareMarkets(market, rows, today).matched).toEqual([rows[2]]);
  });
  it("distinguishes asking prices and sales for each market", () => {
    const result = compareMarkets(
      market,
      [
        ...sample,
        { ...sale, kind: "asking", amount: 12000 },
        { ...sale, kind: "asking", marketplace: "Leboncoin", amount: 10250, url: "https://example.fr/4" },
      ],
      today,
    );
    expect(result.markets).toMatchObject([
      { marketplace: "Auction", asking: { median: 12000 }, sales: { median: 10000 } },
      { marketplace: "Leboncoin", asking: { median: 10250 }, sales: { count: 0 } },
    ]);
  });
  it("deduplicates Chrono24 links across domains", () => {
    const { matched } = compareMarkets(
      market,
      ["fr", "com"].map((tld) => ({
        ...sale,
        url: "https://www.chrono24." + tld + "/name/watch--id123.htm",
      })),
      today,
    );
    expect(matched).toHaveLength(1);
  });
  it("validates the local comparable file and never treats removed items as sales", () => {
    const dir = mkdtempSync(join(tmpdir(), "comps-"));
    try {
      const path = join(dir, "input.json");
      writeFileSync(path, JSON.stringify(sample));
      expect(loadComparables(path)).toEqual(sample);
      writeFileSync(path, JSON.stringify([{ ...sale, kind: "removed" }]));
      expect(() => loadComparables(path)).toThrow("Invalid COMPARABLES_FILE");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
describe("screening", () => {
  it("keeps a JSON-LD fallback readable without treating it as seller evidence", () => {
    const html =
      '<script type="application/ld+json">{"@type":"Product","description":"Automatic 40mm"}</script>';
    const live = sample.map((s) => ({ ...s, date: new Date().toISOString().slice(0, 10) }));
    for (const notes of ["", '<c24-watch-notes><div class="js-notes">&nbsp;<br></div></c24-watch-notes>']) {
      const detail = parseDetail(priceTable + html + notes);
      expect(detail.description).toBe("Automatic 40mm");
      const listing = { ...detail, ...listingFields };
      expect(inspectListing(listing, verified, live)).toMatchObject({
        verdict: "review",
        flags: ["missing_seller_notes"],
      });
    }
  });
  it("uses conservative sales and costs before ranking a resale candidate", () => {
    const live = sample.map((s) => ({ ...s, date: new Date().toISOString().slice(0, 10) }));
    const options = z
      .object(verifiedInput)
      .parse({ countries: ["fr"], resalePlan: { commissionPct: 7, targetProfit: 1000, otherCosts: 500 } });
    const screened = inspectListing(watch, options, live);
    expect(screened).toMatchObject({
      verdict: "below_target",
      soldMedian: 10000,
      scenario: { resalePrice: 9000, maxPurchase: 6870, profit: -620, meetsTarget: false },
    });
    expect(screened.saleSources).toHaveLength(3);
    expect(
      inspectListing({ ...watch, originalPrice: { amount: 6000, currency: "EUR" } }, options, live),
    ).toMatchObject({ verdict: "candidate", scenario: { profit: 1870, meetsTarget: true } });
    expect(inspectListing(watch, options, []).scenario).toBeNull();
  });
  it("excludes ambiguous locations, procurement and reference mismatches", () => {
    expect(
      inspectListing(
        { ...watch, location: "", availability: "Item needs to be procured" },
        { ...verified, referenceNumber: "ABC.ST.01" },
      ),
    ).toMatchObject({
      verdict: "excluded",
      flags: ["country_mismatch_or_unknown", "stock_unconfirmed", "reference_mismatch"],
    });
  });
  it("surfaces English and French condition disclosures", () => {
    const a = inspectListing(
      { ...watch, description: "Timekeeping outside tolerance. Oscillating weight slightly damaged." },
      verified,
    );
    expect(a.flags).toEqual(["movement", "damage"]);
    expect(a.verdict).toBe("review");
    const b = inspectListing(
      { ...watch, description: "Altérations du cadran, bracelet générique." },
      verified,
    );
    expect(b.flags).toEqual(["damage", "replacement"]);
    expect(b.evidence.join(" ")).toContain("cadran");
  });
  it("treats missing papers, prices and other currencies conservatively", () => {
    expect(
      inspectListing(
        { ...watch, scope: "No original box, no original papers" },
        { ...verified, requireFullSet: true },
      ).verdict,
    ).toBe("excluded");
    expect(inspectListing({ ...watch, originalPrice: null }, verified).verdict).toBe("excluded");
    expect(inspectListing(watch, { ...verified, currency: "CHF" }).verdict).toBe("excluded");
    expect(inspectListing(watch, { ...verified, maxPrice: 6000 }).verdict).toBe("excluded");
    expect(inspectListing(watch, verified).verdict).toBe("insufficient_sales");
  });
  it("ranks only against documented matching sales", () => {
    const live = sample.map((s) => ({ ...s, date: new Date().toISOString().slice(0, 10) }));
    expect(inspectListing(watch, verified, live)).toMatchObject({
      soldMedian: 10000,
      discountPct: 15.1,
      verdict: "candidate",
    });
    expect(
      inspectListing({ ...watch, description: "Needs work. Rotor damaged." }, verified, live).verdict,
    ).toBe("review");
  });
});
describe("margin and offers", () => {
  const costs = {
    resalePrice: 10000,
    commissionPct: 7,
    shipping: 100,
    authentication: 50,
    service: 200,
    taxes: 100,
    otherCosts: 50,
  };
  it("applies all explicit costs in cents", () => {
    expect(calculateMargin(z.object(marginInput).parse({ ...costs, purchasePrice: 8490 }))).toMatchObject({
      commission: 700,
      profit: 310,
      marginPct: 3.1,
      fixedCosts: 500,
      netProceeds: 8800,
      breakEvenSale: 9666.67,
    });
  });
  it("caps bids by asking price and declines impossible targets", () => {
    const base = z.object(negotiateInput).parse({ ...costs, targetProfit: 1000 });
    expect(negotiatePrice(base)).toMatchObject({ maxPurchase: 7800, openingOffer: 7800 });
    expect(negotiatePrice({ ...base, askingPrice: 7000, openingDiscountPct: 5 }).openingOffer).toBe(6650);
    expect(negotiatePrice({ ...base, targetProfit: 9000 })).toMatchObject({
      feasible: false,
      maxPurchase: null,
      openingOffer: null,
    });
  });
  it("rejects invalid costs and percentages", () => {
    for (const bad of [{ taxes: -1 }, { commissionPct: 100 }, { service: 1.123 }])
      expect(z.object(marginInput).safeParse({ ...costs, purchasePrice: 3000, ...bad }).success).toBe(false);
  });
});
describe("persistent observations", () => {
  it("records successive drops, coalesces unchanged prices and never compares different currencies", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    try {
      const h = new PriceHistory(dir);
      [1000, 1000, 900, 810, 800].forEach((amount, i) =>
        h.observe("42", { amount, currency: i === 4 ? "USD" : "EUR" }, new Date(i + 1)),
      );
      h.observe("42", null);
      const r = new PriceHistory(dir).describe("42");
      expect(r.drops).toBe(2);
      expect(r.observations[0].checks).toBe(2);
      expect(r.observations.map((o) => o.changePct)).toEqual([null, -10, -10, null]);
      expect(() => h.read("../../x")).toThrow();
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
it("serves all eight analysis tools over MCP with no live network calls", async () => {
  const server = new McpServer({ name: "test", version: "1" });
  const client = new Client({ name: "test", version: "1" });
  registerAnalysis(server, {
    comparables: () => [],
    fetchWatch: async (id) => {
      if (id === "43") throw Error("unavailable");
      return watch;
    },
    discover: async () => ["42"],
    report: () => {},
    history: new PriceHistory(join(tmpdir(), "mcp-absent-fixture")),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);
    await client.connect(b);
    const calls: Record<string, object> = {
      strict_country_filter: { ids: ["42", "43"], countries: ["fr"] },
      original_price: { id: "42" },
      price_history: { id: "42" },
      calculate_margin: { purchasePrice: 100, resalePrice: 120, commissionPct: 0 },
      negotiate_price: { resalePrice: 120, commissionPct: 0, targetProfit: 10 },
      estimate_resale: { referenceNumber: "ABC.ST" },
      compare_marketplaces: { referenceNumber: "ABC.ST", chrono24Ids: ["42"] },
      find_verified_deals: { query: "AP" },
    };
    expect((await client.listTools()).tools).toHaveLength(8);
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toContain("compare_watch_markets");
    const auto = await client.callTool({
      name: "compare_marketplaces",
      arguments: { referenceNumber: "ABC.ST", searchChrono24: 1 },
    });
    expect(auto.structuredContent).toMatchObject({
      markets: [{ marketplace: "Chrono24", asking: { count: 1 } }],
    });
    for (const [name, args] of Object.entries(calls)) {
      const r = await client.callTool({ name, arguments: { ...args } });
      expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
      expect(r.structuredContent).toBeDefined();
      if (name === "strict_country_filter")
        expect(r.structuredContent).toMatchObject({ matches: [{ id: "42" }], errors: [{ id: "43" }] });
      if (name === "compare_marketplaces")
        expect(r.structuredContent).toMatchObject({ markets: [{ marketplace: "Chrono24" }] });
    }
  } finally {
    await client.close();
    await server.close();
  }
});
