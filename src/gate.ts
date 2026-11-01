import type { DatabaseSync } from 'node:sqlite';
import { myYears, type Config } from './config.ts';
import { getCompany, jobsWithStatus, type CompanyRow, type JobRow } from './db.ts';
import { cityOf, companyKey } from './normalize.ts';

const TOO_SENIOR = /\b(lead|senior|sr|staff|principal|architect|manager|director|avp|vp|vice president|head|iii|iv)\b|\b(sde|engineer|developer)\s*-?\s*3\b/i;
const TOO_JUNIOR = /\b(intern|internship|trainee|apprentice|fresher)\b/i;
const ENGINEERING = /\b(engineer|engineering|developer|sde|programmer|swe)\b/i;

export function titleProblem(title: string): string | null {
  if (TOO_SENIOR.test(title)) return 'title is senior/lead level';
  if (TOO_JUNIOR.test(title)) return 'title is intern/trainee level';
  if (!ENGINEERING.test(title)) return 'not a software engineering title';
  return null;
}

const US_ONLY = /authori[sz]ed to work in the (u\.?s\.?a?|united states)|\bu\.?s\.? (citizens?|citizenship|work authori[sz]ation)\b|green card|security clearance|must (reside|be located|live) in the (u\.?s\.?a?|united states)|\bw-?2\b|\bus persons?\b|remote\s*[-–(,:]\s*(us|usa|united states|canada|uk|europe|emea|latam)\b/i;

export function locationProblem(cfg: Config, location: string, jd: string): string | null {
  const city = cityOf(cfg, location);
  if (city === null) return `location "${location}" is not in my cities`;
  if (city !== 'remote') return null;
  if (!cfg.search.include_remote) return 'remote roles are off';
  if (US_ONLY.test(`${location}\n${jd}`)) return 'remote role needs US (or other non-India) work authorization';
  return null;
}

/** Year requirements in a JD or a card, e.g. "6+ years", "2-4 yrs", "3 to 5 years", "1-3 Yrs". */
export function yearsAsked(jd: string): { lo: number; hi: number | null }[] {
  const out: { lo: number; hi: number | null }[] = [];
  const re = /(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?)(?!\s*old)/gi;
  for (const m of jd.matchAll(re)) {
    const lo = +m[1]!, hi = m[2] ? +m[2] : null;
    if (lo <= 15 && (hi === null || (hi >= lo && hi <= 20))) out.push({ lo, hi });
  }
  return out;
}

export function yearsProblem(cfg: Config, jd: string, now = new Date()): string | null {
  const asks = yearsAsked(jd);
  if (!asks.length) return null;
  // The strictest requirement decides: "6+ years of Java, 2+ years of React" is a 6-year role.
  const lo = Math.max(...asks.map((a) => a.lo));
  const mine = myYears(cfg, now);
  if (lo > mine) return `asks ${lo}+ years (I have ${mine})`;
  const min = cfg.filters.min_years;
  if (asks.every((a) => a.lo < min && (a.hi ?? a.lo) <= min)) return 'fresher role';
  return null;
}

/** Upper end of a salary text in LPA: "₹12,00,000 - ₹18,00,000 a year", "12-18 LPA", "₹90,000 a month". */
export function salaryMaxLpa(text: string | null | undefined): number | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (/lpa|lakh|lac\b/.test(t)) {
    const nums = [...t.matchAll(/\d+(?:\.\d+)?/g)].map((m) => +m[0]).filter((n) => n > 0 && n < 500);
    return nums.length ? Math.max(...nums) : null;
  }
  const nums = [...t.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => +m[0].replace(/,/g, '')).filter((n) => n >= 1000);
  if (!nums.length) return null;
  const lpa = (Math.max(...nums) * (/month|\/mo|per mo/.test(t) ? 12 : 1)) / 1e5;
  return lpa >= 0.5 && lpa < 500 ? Math.round(lpa * 10) / 10 : null;
}

/**
 * Company-level rules, usable before any JD is fetched: MNC, ratings, and pay evidence that does not depend on the posting.
 * shortcut: a posting with a published salary above the floor is still skipped when the company average is below it; rare on Indeed India.
 */
export function companyProblem(cfg: Config, co: CompanyRow): string | null {
  const f = cfg.filters;
  const mnc = typeof f.mnc_overrides[co.name] === 'boolean' ? f.mnc_overrides[co.name] : co.mnc === null ? null : co.mnc === 1;
  if (mnc === null) return 'MNC status unknown';
  if (!mnc) return 'not an MNC or large listed product company';
  if (co.rating_overall !== null && co.rating_overall < f.rating_overall_min) return `Indeed rating ${co.rating_overall} < ${f.rating_overall_min}`;
  if (co.rating_wlb !== null && co.rating_wlb < f.rating_wlb_min) return `Indeed work-life balance ${co.rating_wlb} < ${f.rating_wlb_min}`;
  // Companies I track in my Sheet are my call: missing ratings only flag them.
  if ((co.rating_overall === null || co.rating_wlb === null) && f.require_ratings && !co.pinned) return 'no Indeed ratings';
  const manual = Object.entries(f.salary_2y_lpa).find(([name]) => companyKey(cfg, name) === co.key)?.[1];
  if (typeof manual === 'number' && manual < f.salary_floor_lpa) return `2-year pay ${manual} LPA (my note) is under ${f.salary_floor_lpa} LPA`;
  if (typeof manual !== 'number' && co.salary_avg_lpa !== null && co.salary_avg_lpa < f.salary_floor_lpa) return `Indeed all-levels average ${co.salary_avg_lpa} LPA is under ${f.salary_floor_lpa} LPA`;
  return null;
}

export interface Verdict { pass: boolean; reason: string | null; flags: string[] }

export function evaluate(cfg: Config, job: JobRow, co: CompanyRow, now = new Date()): Verdict {
  const f = cfg.filters;
  const flags: string[] = [];
  const fail = (reason: string): Verdict => ({ pass: false, reason, flags });
  const key = companyKey(cfg, job.company);
  if (f.exclude_companies.some((c) => companyKey(cfg, c) === key)) return fail('excluded company');
  const mnc = typeof f.mnc_overrides[co.name] === 'boolean' ? f.mnc_overrides[co.name] : co.mnc === null ? null : co.mnc === 1;
  if (mnc === null) return fail('MNC status unknown');
  if (!mnc) return fail('not an MNC or large listed product company');
  const t = titleProblem(job.title);
  if (t) return fail(t);
  const l = locationProblem(cfg, job.location, job.jd_text);
  if (l) return fail(l);
  const y = yearsProblem(cfg, job.jd_text, now);
  // SDE-1 roles are in scope; a 0-1 year JD is a fit question for the judge, not a filter.
  if (y === 'fresher role') flags.push('fresher-level JD');
  else if (y) return fail(y);

  const manual = Object.entries(f.salary_2y_lpa).find(([name]) => companyKey(cfg, name) === key)?.[1];
  const posted = salaryMaxLpa(job.salary_text);
  if (typeof manual === 'number') { if (manual < f.salary_floor_lpa) return fail(`2-year pay ${manual} LPA (my note) is under ${f.salary_floor_lpa} LPA`); }
  else if (posted !== null) { if (posted < f.salary_floor_lpa) return fail(`posted pay up to ${posted} LPA is under ${f.salary_floor_lpa} LPA`); }
  // An all-levels average below the floor means 2-year pay is lower still; above it proves nothing.
  else if (co.salary_avg_lpa !== null && co.salary_avg_lpa < f.salary_floor_lpa) return fail(`Indeed all-levels average ${co.salary_avg_lpa} LPA is under ${f.salary_floor_lpa} LPA`);
  else flags.push('salary unverified');

  if (co.rating_overall === null || co.rating_wlb === null) {
    if (f.require_ratings && !co.pinned) return fail('no Indeed ratings');
    flags.push('ratings unknown');
  } else if (co.rating_overall < f.rating_overall_min) return fail(`Indeed rating ${co.rating_overall} < ${f.rating_overall_min}`);
  else if (co.rating_wlb < f.rating_wlb_min) return fail(`Indeed work-life balance ${co.rating_wlb} < ${f.rating_wlb_min}`);
  if (job.remote) flags.push('remote');
  return { pass: true, reason: null, flags };
}

export interface GateReport { candidates: number; filtered: Record<string, number>; waiting: number }

/** Runs over status "new". Jobs whose company is not cached yet stay "new" for the next night. */
export function runGate(cfg: Config, db: DatabaseSync, now = new Date()): GateReport {
  const rep: GateReport = { candidates: 0, filtered: {}, waiting: 0 };
  const upd = db.prepare('UPDATE jobs SET status = ?, reason = ?, flags = ?, updated_at = ? WHERE id = ?');
  for (const job of jobsWithStatus(db, 'new')) {
    const co = getCompany(db, job.company_key);
    if (!co?.checked_at) { rep.waiting++; continue; }
    const v = evaluate(cfg, job, co, now);
    upd.run(v.pass ? 'candidate' : 'filtered', v.reason, JSON.stringify(v.flags), now.toISOString(), job.id);
    if (v.pass) rep.candidates++;
    else { const k = v.reason!.replace(/[\d.]+/g, 'N'); rep.filtered[k] = (rep.filtered[k] ?? 0) + 1; }
  }
  return rep;
}
