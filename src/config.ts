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

const NUMBER_RANGES: [keyof Config['filters'], number, number][] = [
  ['max_age_days', 1, 365],
  ['salary_floor_lpa', 0, 200],
  ['rating_overall_min', 0, 5],
  ['rating_wlb_min', 0, 5],
  ['min_years', 0, 30],
  ['min_employees', 0, 1e7],
];

export const DAY_MS = 86_400_000;

/** My experience in years, to the nearest half year, from filters.experience_since. */
export function myYears(cfg: Pick<Config, 'filters'>, now = new Date()): number {
  const [startYear, startMonth] = cfg.filters.experience_since.split('-').map(Number) as [number, number];
  const months = (now.getUTCFullYear() - startYear) * 12 + (now.getUTCMonth() + 1 - startMonth);
  return Math.max(0, Math.round((months / 12) * 2) / 2);
}

export function parseConfig(raw: unknown, repo = REPO): Config {
  const config = raw as Config;
  const errors: string[] = [];
  if (!config || typeof config !== 'object') throw new Error('config: not an object');
  const nonEmptyStrings = (list: unknown) =>
    Array.isArray(list) && list.length > 0 && list.every((item) => typeof item === 'string' && item.trim() !== '');
  if (!nonEmptyStrings(config.search?.queries)) errors.push('search.queries must be a non-empty list of strings');
  if (!nonEmptyStrings(config.search?.cities)) errors.push('search.cities must be a non-empty list of strings');
  if (!/^[A-Za-z]{2}$/.test(config.search?.country ?? ''))
    errors.push('search.country must be a two-letter country code, e.g. "IN"');
  for (const [i, site] of (config.web ?? []).entries()) {
    if (!site?.source || !/^https:\/\/.*\{q\}/.test(site.url ?? '') || !nonEmptyStrings(site.terms))
      errors.push(`web[${i}] needs source, an https url with {q}, and terms`);
    // A city missing here would search the site with the plain name, which can drop its filters.
    for (const city of site?.cities ? (config.search?.cities ?? []) : [])
      if (!site.cities![city]) errors.push(`web[${i}] (${site.source}) has no spelling for "${city}"`);
  }
  for (const [i, board] of (config.search?.ats_boards ?? []).entries()) {
    const problem = boardProblem(board);
    if (problem) errors.push(`search.ats_boards[${i}] ${problem}`);
  }
  for (const [field, min, max] of NUMBER_RANGES) {
    const value = config.filters?.[field];
    if (typeof value !== 'number' || value < min || value > max)
      errors.push(`filters.${field} must be a number in ${min}..${max}`);
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(config.filters?.experience_since ?? ''))
    errors.push('filters.experience_since must be "YYYY-MM"');
  const fit = config.fit ?? ({} as Config['fit']);
  if (typeof fit.min_score !== 'number' || fit.min_score < 0 || fit.min_score > 100)
    errors.push('fit.min_score must be a number in 0..100');
  if (!Number.isInteger(fit.max_matches_per_night) || fit.max_matches_per_night < 1)
    errors.push('fit.max_matches_per_night must be a whole number, 1 or more');
  if (!nonEmptyStrings(config.filters?.company_types))
    errors.push(
      'filters.company_types must list some of mnc, indian_product, funded_startup, early_startup, it_services, or be ["any"]',
    );
  if (!config.sheet?.spreadsheet_id || !config.sheet?.tab)
    errors.push('sheet.spreadsheet_id and sheet.tab are required');
  if (!Number.isInteger(config.sheet?.first_data_row) || config.sheet.first_data_row < 1)
    errors.push('sheet.first_data_row must be a whole number, 1 or more');
  if (!nonEmptyStrings(config.sheet?.tiers)) errors.push('sheet.tiers must be a non-empty list of strings');
  const timezone = config.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  } catch {
    errors.push(`timezone "${timezone}" is not a valid IANA zone`);
  }
  if (errors.length) throw new Error(`config invalid:\n- ${errors.join('\n- ')}`);
  const absolute = (path: string) => (isAbsolute(path) ? path : join(repo, path));
  return {
    ...config,
    repo,
    data_dir: absolute(config.data_dir ?? 'data'),
    profile_path: absolute(config.profile_path ?? 'config/profile.md'),
    redact_terms: config.redact_terms ?? [],
    company_refresh_days: config.company_refresh_days ?? 30,
    timezone,
  };
}

export function loadConfig(path = process.env.JHA_CONFIG ?? join(REPO, 'config', 'config.json')): Config {
  if (!existsSync(path)) throw new Error(`no config at ${path}; copy config/config.example.json to config/config.json`);
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')));
}
