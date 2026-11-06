import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import type { CompanyRow } from './db.ts';
import { companyKey, lookupByCompany } from './names.ts';

/** Written by the scout skill into data/inbox/companies-*.json from Indeed company data. */
export interface RawCompany {
  name: string;
  hqCountry?: string | null; // ISO-2 of the global HQ, e.g. "AU" for Telstra
  employees?: string | number | null; // Indeed label like "10,000+" or a number
  listed?: boolean | null; // listed on a stock exchange
  tier?: string | null; // one of cfg.sheet.tiers
  ratingOverall?: number | null;
  ratingWlb?: number | null;
  salaryAvgLpa?: number | null; // Indeed India average for "Software Engineer", all levels
  pageUrl?: string | null;
  source?: string;
  businessModel?: 'product' | 'services' | null; // sells its own software/product vs. IT services, consulting, outsourcing
  fundingStage?: 'seed' | 'a' | 'b' | 'c' | 'd+' | 'listed' | 'bootstrapped' | null; // latest round, from one web search
}

export const COMPANY_TYPES = ['mnc', 'indian_product', 'funded_startup', 'early_startup', 'it_services'] as const;
export type CompanyType = (typeof COMPANY_TYPES)[number];
/** Sheet Tier for non-MNC types; MNCs keep the tier the scout or my Sheet gave them. */
export const TYPE_TIER: Partial<Record<CompanyType, string>> = {
  indian_product: 'Indian product',
  funded_startup: 'Funded startup',
  early_startup: 'Funded startup',
};
const MODELS = ['product', 'services'];
const STAGES = ['seed', 'a', 'b', 'c', 'd+', 'listed', 'bootstrapped'];

/** "10,000+" -> 10000, "1,001 to 5,000" -> 1001, 250 -> 250. */
export function parseEmployees(v: string | number | null | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = v?.replace(/,/g, '').match(/\d+/);
  return m ? +m[0] : null;
}

const validRating = (v: unknown) => (typeof v === 'number' && v >= 0 && v <= 5 ? v : null);
const toFlag = (v: boolean | null | undefined) => (v === true ? 1 : v === false ? 0 : null);

/** filters.mnc_overrides entry for this company, or null when there is none. */
export function mncOverride(cfg: Config, name: string): boolean | null {
  const override = lookupByCompany(cfg, cfg.filters.mnc_overrides, name);
  return typeof override === 'boolean' ? override : null;
}

/** MNC status as the filters see it: my override first, then the cached verdict. */
export const isMnc = (cfg: Config, co: Pick<CompanyRow, 'name' | 'mnc'>): boolean | null =>
  mncOverride(cfg, co.name) ?? (co.mnc === null ? null : co.mnc === 1);

/** My own note of 2-year pay at this company (filters.salary_2y_lpa), or null. */
export function manualPayLpa(cfg: Config, name: string): number | null {
  const pay = lookupByCompany(cfg, cfg.filters.salary_2y_lpa, name);
  return typeof pay === 'number' ? pay : null;
}

export function mncOf(
  cfg: Config,
  c: Pick<CompanyRow, 'name' | 'hq_country' | 'employees' | 'listed'>,
): boolean | null {
  const override = mncOverride(cfg, c.name);
  if (override !== null) return override;
  if (!c.hq_country) return null;
  if (c.hq_country.toUpperCase() !== cfg.search.country.toUpperCase())
    return (c.employees ?? 0) >= cfg.filters.min_employees;
  // shortcut: a home-country company counts only when listed and big; product vs services is left to the salary rule and the fit judge.
  return c.listed === 1 && (c.employees ?? 0) >= 5 * cfg.filters.min_employees;
}

/**
 * What kind of company this is, from cached facts; null = not enough evidence (filtered as unknown).
 * "indian_product" means a product company headquartered in search.country.
 * Companies pinned from my Sheet are my call: their Tier decides.
 */
export function companyType(
  cfg: Config,
  c: Pick<
    CompanyRow,
    'name' | 'hq_country' | 'employees' | 'listed' | 'business_model' | 'funding_stage' | 'pinned' | 'tier'
  >,
): CompanyType | null {
  const override = mncOverride(cfg, c.name);
  if (override === true) return 'mnc';
  if (c.pinned)
    return c.tier === TYPE_TIER.indian_product
      ? 'indian_product'
      : c.tier === TYPE_TIER.funded_startup
        ? 'funded_startup'
        : 'mnc';
  if (c.business_model === 'services') return 'it_services';
  if (override === null && mncOf(cfg, c)) return 'mnc';
  if (c.business_model !== 'product') return null;
  const people = c.employees ?? 0;
  const late = c.listed === 1 || c.funding_stage === 'listed' || c.funding_stage === 'd+';
  if (c.hq_country === cfg.search.country.toUpperCase() && (late || people >= cfg.filters.min_employees))
    return 'indian_product';
  if (['b', 'c', 'd+', 'listed'].includes(c.funding_stage ?? '') && people >= 100) return 'funded_startup';
  if (['seed', 'a'].includes(c.funding_stage ?? '')) return 'early_startup';
  return null;
}

export function upsertCompanies(
  cfg: Config,
  db: DatabaseSync,
  list: RawCompany[],
  now = new Date(),
): { saved: number; invalid: number } {
  let saved = 0;
  let invalid = 0;
  const up = db.prepare(`
    INSERT INTO companies (
      key, name, mnc, tier, hq_country, employees, listed, rating_overall, rating_wlb,
      salary_avg_lpa, salary_source, page_url, source, business_model, funding_stage, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      name = excluded.name,
      mnc = CASE WHEN companies.pinned = 1 THEN companies.mnc ELSE excluded.mnc END, -- my Sheet's call stands
      tier = COALESCE(companies.tier, excluded.tier), -- a tier already set is kept
      hq_country = excluded.hq_country, employees = excluded.employees, listed = excluded.listed,
      rating_overall = excluded.rating_overall, rating_wlb = excluded.rating_wlb,
      salary_avg_lpa = excluded.salary_avg_lpa, salary_source = excluded.salary_source,
      page_url = excluded.page_url, source = excluded.source,
      business_model = excluded.business_model, funding_stage = excluded.funding_stage,
      checked_at = excluded.checked_at`);
  for (const r of list) {
    if (typeof r?.name !== 'string' || !r.name.trim()) {
      invalid++;
      continue;
    }
    const row = {
      name: r.name.trim(),
      hq_country: r.hqCountry?.trim().toUpperCase() || null,
      employees: parseEmployees(r.employees),
      listed: toFlag(r.listed),
    };
    const tier = r.tier && cfg.sheet.tiers.includes(r.tier) ? r.tier : null;
    const salaryAvg = typeof r.salaryAvgLpa === 'number' && r.salaryAvgLpa > 0 ? r.salaryAvgLpa : null;
    const mnc = mncOf(cfg, row);
    up.run(
      companyKey(cfg, row.name),
      row.name,
      mnc === null ? null : mnc ? 1 : 0,
      tier,
      row.hq_country,
      row.employees,
      row.listed,
      validRating(r.ratingOverall),
      validRating(r.ratingWlb),
      salaryAvg,
      salaryAvg ? 'indeed-avg-all-levels' : null,
      r.pageUrl ?? null,
      r.source ?? 'indeed',
      MODELS.includes(r.businessModel ?? '') ? r.businessModel! : null,
      STAGES.includes(r.fundingStage ?? '') ? r.fundingStage! : null,
      now.toISOString(),
    );
    saved++;
  }
  return { saved, invalid };
}

/** Companies tracked in my Sheet are in scope by my own call; their Tier says which type. Facts still come from the monthly refresh. */
export function seedFromSheet(cfg: Config, db: DatabaseSync, rows: { company: string; tier: string }[]): number {
  const ins = db.prepare(`INSERT INTO companies (key, name, mnc, tier, source, pinned) VALUES (?, ?, 1, ?, 'sheet', 1)
    ON CONFLICT(key) DO UPDATE SET mnc = 1, pinned = 1, tier = COALESCE(excluded.tier, companies.tier)`);
  let n = 0;
  for (const r of rows)
    if (r.company.trim()) {
      ins.run(companyKey(cfg, r.company), r.company.trim(), r.tier || null);
      n++;
    }
  return n;
}

/** Names whose cache entry is missing or older than company_refresh_days. */
export function companiesDue(cfg: Config, db: DatabaseSync, names: string[], now = new Date()): string[] {
  const get = db.prepare('SELECT checked_at FROM companies WHERE key = ?');
  const cutoff = now.getTime() - cfg.company_refresh_days * 86_400_000;
  const out = new Map<string, string>();
  for (const n of names) {
    const k = companyKey(cfg, n);
    const row = get.get(k) as { checked_at: string | null } | undefined;
    if (!out.has(k) && (!row?.checked_at || Date.parse(row.checked_at) < cutoff)) out.set(k, n.trim());
  }
  return [...out.values()];
}
