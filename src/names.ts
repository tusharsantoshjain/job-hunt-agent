import type { Config } from './config.ts';

// Legal and generic suffixes, dropped so "Telstra Pvt Ltd" and "Telstra" share a key.
const COMPANY_SUFFIX =
  /\b(private|pvt|limited|ltd|inc|llc|llp|corp|corporation|co|company|plc|gmbh|india|technologies|technology|solutions|services|global|group|labs?)\b/g;

/** A company's identity everywhere in the code: aliases applied; case, punctuation and suffixes ignored. */
export function companyKey(cfg: Pick<Config, 'filters'>, name: string): string {
  const canonical = cfg.filters.company_aliases[name.trim()] ?? name;
  return canonical
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(COMPANY_SUFFIX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Looks up a per-company config map (overrides, pay notes) by company key. */
export function lookupByCompany<T>(cfg: Pick<Config, 'filters'>, map: Record<string, T>, name: string): T | undefined {
  const key = companyKey(cfg, name);
  return Object.entries(map).find(([mapName]) => companyKey(cfg, mapName) === key)?.[1];
}

/** One of the configured cities, "remote", or null when the location is elsewhere. */
export function cityOf(cfg: Pick<Config, 'search'>, location: string): string | null {
  const lowered = location.toLowerCase();
  if (/\bremote\b/.test(lowered)) return 'remote';
  for (const [alias, city] of Object.entries(cfg.search.city_aliases))
    if (lowered.includes(alias.toLowerCase())) return city;
  return cfg.search.cities.find((city) => lowered.includes(city.toLowerCase())) ?? null;
}

/** Home country's English name from search.country, e.g. "IN" -> "India". */
export const homeCountry = (cfg: Pick<Config, 'search'>) =>
  new Intl.DisplayNames(['en'], { type: 'region' }).of(cfg.search.country) ?? cfg.search.country;

/** Lowercase words only, for comparing titles and JD text. */
export const normalizeText = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
