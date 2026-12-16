import type { SearchResult } from "./search.js";

const names = ["en", "fr"].map(
  (locale) => new Intl.DisplayNames([locale], { type: "region", fallback: "none" }),
);
const aliases: Record<string, string> = {
  "united states of america": "US",
  "great britain": "GB",
  uk: "GB",
  uae: "AE",
  "czech republic": "CZ",
  "hong kong": "HK",
  taiwan: "TW",
  "south korea": "KR",
  türkiye: "TR",
};
const countries = new Map<string, string>(Object.entries(aliases));
for (let a = 65; a <= 90; a++)
  for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    // ICU also labels retired region codes, e.g. FX and FR both map to France.
    if (code === "ZZ" || new Intl.Locale("und-" + code).region !== code) continue;
    for (const locale of names) {
      const label = locale.of(code);
      if (label) {
        countries.set(label.toLowerCase(), code);
        countries.set(code.toLowerCase(), code);
      }
    }
  }

export function countryCode(location?: string | null): string | null {
  const label = location?.split(",")[0].trim();
  if (!label) return null;

  return countries.get(label.toLowerCase()) ?? null;
}

// A page may include suggestions from other countries even with countryIds set.
// Retain upstream totals for pagination, but use only matching cards for statistics.
export function restrictCountries(page: SearchResult, codes?: string[]): SearchResult {
  if (!codes?.length) return page;
  const allowed = new Set(codes.map((code) => code.toUpperCase()));
  const listings = page.listings.filter((card) => !!card.countryCode && allowed.has(card.countryCode));
  return { ...page, listings, count: listings.length, excludedByCountry: page.count - listings.length };
}
