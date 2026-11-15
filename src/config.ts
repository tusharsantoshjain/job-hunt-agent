import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardProblem, type AtsBoard } from './boards.ts';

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
    ats_boards?: AtsBoard[]; // company job boards read through their APIs (src/ats.ts)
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
    company_types: string[]; // which of companies.COMPANY_TYPES I apply to, or ["any"]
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
  timezone: string; // IANA zone that decides the run's day, e.g. "Asia/Kolkata"; the Cowork shell runs in UTC
}

const NUMS: [keyof Config['filters'], number, number][] = [
  ['max_age_days', 1, 365],
  ['salary_floor_lpa', 0, 200],
  ['rating_overall_min', 0, 5],
  ['rating_wlb_min', 0, 5],
  ['min_years', 0, 30],
  ['min_employees', 0, 1e7],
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
  const strings = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim() !== '');
  if (!strings(c.search?.queries)) errs.push('search.queries must be a non-empty list of strings');
  if (!strings(c.search?.cities)) errs.push('search.cities must be a non-empty list of strings');
  if (!/^[A-Za-z]{2}$/.test(c.search?.country ?? ''))
    errs.push('search.country must be a two-letter country code, e.g. "IN"');
  for (const [i, w] of (c.web ?? []).entries()) {
    if (!w?.source || !/^https:\/\/.*\{q\}/.test(w.url ?? '') || !strings(w.terms))
      errs.push(`web[${i}] needs source, an https url with {q}, and terms`);
    // A city missing here would search the site with the plain name, which can drop its filters.
    for (const city of w?.cities ? (c.search?.cities ?? []) : [])
      if (!w.cities![city]) errs.push(`web[${i}] (${w.source}) has no spelling for "${city}"`);
  }
  for (const [i, b] of (c.search?.ats_boards ?? []).entries()) {
    const problem = boardProblem(b);
    if (problem) errs.push(`search.ats_boards[${i}] ${problem}`);
  }
  for (const [k, lo, hi] of NUMS) {
    const v = c.filters?.[k];
    if (typeof v !== 'number' || v < lo || v > hi) errs.push(`filters.${k} must be a number in ${lo}..${hi}`);
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(c.filters?.experience_since ?? ''))
    errs.push('filters.experience_since must be "YYYY-MM"');
  const fit = c.fit ?? ({} as Config['fit']);
  if (typeof fit.min_score !== 'number' || fit.min_score < 0 || fit.min_score > 100)
    errs.push('fit.min_score must be a number in 0..100');
  if (!Number.isInteger(fit.max_matches_per_night) || fit.max_matches_per_night < 1)
    errs.push('fit.max_matches_per_night must be a whole number, 1 or more');
  if (!strings(c.filters?.company_types))
    errs.push(
      'filters.company_types must list some of mnc, indian_product, funded_startup, early_startup, it_services, or be ["any"]',
    );
  if (!c.sheet?.spreadsheet_id || !c.sheet?.tab) errs.push('sheet.spreadsheet_id and sheet.tab are required');
  if (!Number.isInteger(c.sheet?.first_data_row) || c.sheet.first_data_row < 1)
    errs.push('sheet.first_data_row must be a whole number, 1 or more');
  if (!strings(c.sheet?.tiers)) errs.push('sheet.tiers must be a non-empty list of strings');
  const timezone = c.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  } catch {
    errs.push(`timezone "${timezone}" is not a valid IANA zone`);
  }
  if (errs.length) throw new Error(`config invalid:\n- ${errs.join('\n- ')}`);
  const abs = (p: string) => (isAbsolute(p) ? p : join(repo, p));
  return {
    ...c,
    repo,
    data_dir: abs(c.data_dir ?? 'data'),
    profile_path: abs(c.profile_path ?? 'config/profile.md'),
    redact_terms: c.redact_terms ?? [],
    company_refresh_days: c.company_refresh_days ?? 30,
    timezone,
  };
}

export function loadConfig(path = process.env.JHA_CONFIG ?? join(REPO, 'config', 'config.json')): Config {
  if (!existsSync(path)) throw new Error(`no config at ${path}; copy config/config.example.json to config/config.json`);
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')));
}
