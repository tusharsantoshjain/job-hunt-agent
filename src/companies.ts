import type { DatabaseSync } from 'node:sqlite';
import { DAY_MS, type Config } from './config.ts';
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
  it_services: 'IT services',
};
const BUSINESS_MODELS = ['product', 'services'];
const FUNDING_STAGES = ['seed', 'a', 'b', 'c', 'd+', 'listed', 'bootstrapped'];

/** "10,000+" -> 10000, "1,001 to 5,000" -> 1001, 250 -> 250. */
export function parseEmployees(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const digits = value?.replace(/,/g, '').match(/\d+/);
  return digits ? Number(digits[0]) : null;
}

const validRating = (value: unknown) => (typeof value === 'number' && value >= 0 && value <= 5 ? value : null);
const toFlag = (value: boolean | null | undefined) => (value === true ? 1 : value === false ? 0 : null);

/** filters.mnc_overrides entry for this company, or null when there is none. */
function mncOverride(cfg: Config, name: string): boolean | null {
  const override = lookupByCompany(cfg, cfg.filters.mnc_overrides, name);
  return typeof override === 'boolean' ? override : null;
}

/** My own note of 2-year pay at this company (filters.salary_2y_lpa), or null. */
export function manualPayLpa(cfg: Config, name: string): number | null {
  const pay = lookupByCompany(cfg, cfg.filters.salary_2y_lpa, name);
  return typeof pay === 'number' ? pay : null;
}

/** Whether the facts make this an MNC: my override first, then HQ, size and listing. Null = HQ unknown. */
export function mncOf(
  cfg: Config,
  company: Pick<CompanyRow, 'name' | 'hq_country' | 'employees' | 'listed'>,
): boolean | null {
  const override = mncOverride(cfg, company.name);
  if (override !== null) return override;
  if (!company.hq_country) return null;
  const employees = company.employees ?? 0;
  if (company.hq_country.toUpperCase() !== cfg.search.country.toUpperCase())
    return employees >= cfg.filters.min_employees;
  // shortcut: a home-country company counts only when listed and big; product vs services is left to the salary rule and the fit judge.
  return company.listed === 1 && employees >= 5 * cfg.filters.min_employees;
}

/**
 * What kind of company this is, from cached facts; null = not enough evidence (filtered as unknown).
 * "indian_product" means a product company headquartered in search.country.
 * Companies pinned from my Sheet are my call: their Tier decides.
 */
export function companyType(
  cfg: Config,
  company: Pick<
    CompanyRow,
    'name' | 'hq_country' | 'employees' | 'listed' | 'business_model' | 'funding_stage' | 'pinned' | 'tier'
  >,
): CompanyType | null {
  const override = mncOverride(cfg, company.name);
  if (override === true) return 'mnc';
  if (company.pinned) {
    if (company.tier === TYPE_TIER.indian_product) return 'indian_product';
    if (company.tier === TYPE_TIER.funded_startup) return 'funded_startup';
    return 'mnc';
  }
  if (company.business_model === 'services') return 'it_services';
  if (override === null && mncOf(cfg, company)) return 'mnc';
  if (company.business_model !== 'product') return null;
  const employees = company.employees ?? 0;
  const stage = company.funding_stage ?? '';
  const lateStage = company.listed === 1 || stage === 'listed' || stage === 'd+';
  if (company.hq_country === cfg.search.country.toUpperCase() && (lateStage || employees >= cfg.filters.min_employees))
    return 'indian_product';
  if (['b', 'c', 'd+', 'listed'].includes(stage) && employees >= 100) return 'funded_startup';
  if (['seed', 'a'].includes(stage)) return 'early_startup';
  return null;
}

export function upsertCompanies(
  cfg: Config,
  db: DatabaseSync,
  companies: RawCompany[],
  now = new Date(),
): { saved: number; invalid: number } {
  let saved = 0;
  let invalid = 0;
  const upsert = db.prepare(`
    INSERT INTO companies (
      key, name, tier, hq_country, employees, listed, rating_overall, rating_wlb,
      salary_avg_lpa, salary_source, page_url, source, business_model, funding_stage, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      name = excluded.name,
      tier = COALESCE(companies.tier, excluded.tier), -- a tier already set (by my Sheet or an earlier check) is kept
      hq_country = excluded.hq_country, employees = excluded.employees, listed = excluded.listed,
      rating_overall = excluded.rating_overall, rating_wlb = excluded.rating_wlb,
      salary_avg_lpa = excluded.salary_avg_lpa, salary_source = excluded.salary_source,
      page_url = excluded.page_url, source = excluded.source,
      business_model = excluded.business_model, funding_stage = excluded.funding_stage,
      checked_at = excluded.checked_at`);
  for (const raw of companies) {
    if (typeof raw?.name !== 'string' || !raw.name.trim()) {
      invalid++;
      continue;
    }
    const name = raw.name.trim();
    const tier = raw.tier && cfg.sheet.tiers.includes(raw.tier) ? raw.tier : null;
    const salaryAvg = typeof raw.salaryAvgLpa === 'number' && raw.salaryAvgLpa > 0 ? raw.salaryAvgLpa : null;
    upsert.run(
      companyKey(cfg, name),
      name,
      tier,
      raw.hqCountry?.trim().toUpperCase() || null,
      parseEmployees(raw.employees),
      toFlag(raw.listed),
      validRating(raw.ratingOverall),
      validRating(raw.ratingWlb),
      salaryAvg,
      salaryAvg ? 'indeed-avg-all-levels' : null,
      raw.pageUrl ?? null,
      raw.source ?? 'indeed',
      BUSINESS_MODELS.includes(raw.businessModel ?? '') ? raw.businessModel! : null,
      FUNDING_STAGES.includes(raw.fundingStage ?? '') ? raw.fundingStage! : null,
      now.toISOString(),
    );
    saved++;
  }
  return { saved, invalid };
}

/** Companies tracked in my Sheet are in scope by my own call; their Tier says which type. Facts still come from the monthly refresh. */
export function seedFromSheet(cfg: Config, db: DatabaseSync, rows: { company: string; tier: string }[]): number {
  const pin = db.prepare(`INSERT INTO companies (key, name, tier, source, pinned) VALUES (?, ?, ?, 'sheet', 1)
    ON CONFLICT(key) DO UPDATE SET pinned = 1, tier = COALESCE(excluded.tier, companies.tier)`);
  let pinned = 0;
  for (const row of rows)
    if (row.company.trim()) {
      pin.run(companyKey(cfg, row.company), row.company.trim(), row.tier || null);
      pinned++;
    }
  return pinned;
}

/** Names whose cache entry is missing or older than company_refresh_days. */
export function companiesDue(cfg: Config, db: DatabaseSync, names: string[], now = new Date()): string[] {
  const lastChecked = db.prepare('SELECT checked_at FROM companies WHERE key = ?');
  const cutoff = now.getTime() - cfg.company_refresh_days * DAY_MS;
  const due = new Map<string, string>();
  for (const name of names) {
    const key = companyKey(cfg, name);
    const row = lastChecked.get(key) as { checked_at: string | null } | undefined;
    if (!due.has(key) && (!row?.checked_at || Date.parse(row.checked_at) < cutoff)) due.set(key, name.trim());
  }
  return [...due.values()];
}
