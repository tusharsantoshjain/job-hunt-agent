import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Config {
  repo: string;
  data_dir: string;
  profile_path: string;
  vault: { root: string; folders: string[] };
  search: {
    country: string;
    queries: string[];
    cities: string[];
    city_aliases: Record<string, string>;
    include_remote: boolean;
    careers_pages_per_night: number;
    careers_pages: Record<string, string>;
  };
  filters: {
    max_age_days: number;
    salary_floor_lpa: number;
    rating_overall_min: number;
    rating_wlb_min: number;
    require_ratings: boolean;
    min_years: number;
    experience_since: string; // "YYYY-MM" I started working; years asked above my experience are filtered
    min_employees: number;
    exclude_companies: string[];
    company_aliases: Record<string, string>;
    mnc_overrides: Record<string, boolean>;
    salary_2y_lpa: Record<string, number>;
  };
  fit: { min_score: number; max_matches_per_night: number };
  company_refresh_days: number;
  sheet: { spreadsheet_id: string; tab: string; first_data_row: number; tiers: string[] };
  web?: { source: string; url: string; terms: string[]; cities?: Record<string, string> }[];
  redact_terms: string[];
  nightly: { hour: number; minute: number };
}

const NUMS: [keyof Config['filters'], number, number][] = [
  ['max_age_days', 1, 365], ['salary_floor_lpa', 0, 200], ['rating_overall_min', 0, 5], ['rating_wlb_min', 0, 5],
  ['min_years', 0, 30], ['min_employees', 0, 1e7],
];

/** My experience in years, to the nearest half year, from filters.experience_since. */
export function myYears(cfg: Pick<Config, 'filters'>, now = new Date()): number {
  const [y, m] = cfg.filters.experience_since.split('-').map(Number) as [number, number];
  const months = (now.getUTCFullYear() - y) * 12 + (now.getUTCMonth() + 1 - m);
  return Math.max(0, Math.round((months / 12) * 2) / 2);
}

export function parseConfig(raw: unknown, repo = REPO): Config {
  const c = raw as Config;
  const errs: string[] = [];
  if (!c || typeof c !== 'object') throw new Error('config: not an object');
  if (!Array.isArray(c.search?.queries) || !c.search.queries.length) errs.push('search.queries must be a non-empty list');
  if (!Array.isArray(c.search?.cities)) errs.push('search.cities must be a list');
  for (const [k, lo, hi] of NUMS) {
    const v = c.filters?.[k];
    if (typeof v !== 'number' || v < lo || v > hi) errs.push(`filters.${k} must be a number in ${lo}..${hi}`);
  }
  if (!/^\d{4}-\d{2}$/.test(c.filters?.experience_since ?? '')) errs.push('filters.experience_since must be "YYYY-MM"');
  if (typeof c.fit?.min_score !== 'number' || typeof c.fit?.max_matches_per_night !== 'number') errs.push('fit.min_score and fit.max_matches_per_night are required');
  if (!c.sheet?.spreadsheet_id || !c.sheet?.tab) errs.push('sheet.spreadsheet_id and sheet.tab are required');
  if (errs.length) throw new Error(`config invalid:\n- ${errs.join('\n- ')}`);
  const abs = (p: string) => (isAbsolute(p) ? p : join(repo, p));
  return {
    ...c,
    repo,
    data_dir: abs(c.data_dir ?? 'data'),
    profile_path: abs(c.profile_path ?? 'config/profile.md'),
    redact_terms: c.redact_terms ?? [],
    company_refresh_days: c.company_refresh_days ?? 30,
    nightly: c.nightly ?? { hour: 2, minute: 17 },
  };
}

export function loadConfig(path = process.env.JHA_CONFIG ?? join(REPO, 'config', 'config.json')): Config {
  if (!existsSync(path)) throw new Error(`no config at ${path}; copy config/config.example.json to config/config.json`);
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')));
}
