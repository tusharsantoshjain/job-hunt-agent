import type { DatabaseSync } from 'node:sqlite';
import { myYears, type Config } from './config.ts';
import { companyType, manualPayLpa } from './companies.ts';
import { getCompany, jobsWithStatus, type CompanyRow, type JobRow } from './db.ts';
import { cityOf, companyKey, homeCountry } from './names.ts';

// "Member of Technical Staff" (MTS) is an SDE-1/2 title at Salesforce, Oracle, Nutanix and others: not "Staff" level.
export const TOO_SENIOR =
  /\b(lead|senior|sr|(?<!technical\s)staff|principal|architect|manager|director|avp|vp|vice president|head|iii|iv)\b|\b(sde|engineer|developer)\s*-?\s*3\b/i;
export const TOO_JUNIOR = /\b(intern|internship|trainee|apprentice|fresher)\b/i;
export const ENGINEERING = /\b(engineer|engineering|developer|sde|programmer|swe|technical staff|mts)\b/i;

export function titleProblem(title: string): string | null {
  if (TOO_SENIOR.test(title)) return 'title is senior/lead level';
  if (TOO_JUNIOR.test(title)) return 'title is intern/trainee level';
  if (!ENGINEERING.test(title)) return 'not a software engineering title';
  return null;
}

// A remote role that needs work authorization in the US, UK, Canada or Europe.
const WORK_AUTH_ABROAD = new RegExp(
  [
    /authori[sz]ed to work in the (u\.?s\.?a?|united states)/,
    /\bu\.?s\.? (citizens?|citizenship|work authori[sz]ation)\b/,
    /green card|security clearance/,
    /must (reside|be located|live) in the (u\.?s\.?a?|united states)/,
    /\bw-?2\b|\bus persons?\b/,
    /remote\s*[-–(,:]\s*(us|usa|united states|canada|uk|europe|emea|latam)\b/,
  ]
    .map((part) => part.source)
    .join('|'),
  'i',
);

/** "Remote", "India, Remote" or "Remote, Pune" is open to me; "US, Remote" or "Switzerland, Remote" is remote within another country. */
export function remoteAbroad(cfg: Pick<Config, 'search'>, location: string): boolean {
  const rest = location
    .replace(/\bremote\b/gi, ' ')
    .replace(/[^a-z]+/gi, ' ')
    .trim()
    .toLowerCase();
  const homePlaces = [homeCountry(cfg), ...cfg.search.cities, ...Object.keys(cfg.search.city_aliases)].map((place) =>
    place.toLowerCase(),
  );
  // Whole words: "Indiana" is not "India".
  return rest !== '' && !homePlaces.some((place) => ` ${rest} `.includes(` ${place} `));
}

export function locationProblem(cfg: Config, location: string, jd: string): string | null {
  const city = cityOf(cfg, location);
  if (city === null) return `location "${location}" is not in my cities`;
  if (city !== 'remote') return null;
  if (!cfg.search.include_remote) return 'remote roles are off';
  if (WORK_AUTH_ABROAD.test(`${location}\n${jd}`)) return 'remote role needs work authorization in another country';
  if (remoteAbroad(cfg, location)) return 'remote role is based in another country';
  return null;
}

// "5+ years preferred", "Nice to have: 6 years of Kafka": optional, so they never filter a job.
const OPTIONAL =
  /\b(preferred|nice[- ]to[- ]have|good[- ]to[- ]have|bonus|desirable|ideally|added advantage|is a plus|an advantage)\b/i;
// A heading line that opens an optional section, e.g. "**Preferred Qualifications**" or "Nice to have:".
const OPTIONAL_HEAD =
  /^[\s#*•-]*(preferred|nice[- ]to[- ]haves?|good[- ]to[- ]haves?|bonus(?: points)?|desired|desirable)(?:\s+(?:skills|qualifications|experience|requirements))?[\s*:]*$/i;
// Any other heading line closes it.
const HEAD = /^\s*(#{1,6}\s.*|\*\*[^*]+\*\*:?|[A-Z][^.\n]{0,50}:)\s*$/;
// "founded 20 years ago", "12 years of history": not an experience ask.
const NOT_EXPERIENCE =
  /^\s*(ago|old|young|of (?:our |its )?(?:history|legacy|existence|operations?|excellence|innovation|trust)|in (?:business|operation))\b/i;

function inOptionalSection(jd: string, at: number): boolean {
  for (const line of jd.slice(0, at).split('\n').reverse()) {
    if (OPTIONAL_HEAD.test(line)) return true;
    if (HEAD.test(line)) return false;
  }
  return false;
}

/** Required years in a JD or a card, e.g. "6+ years", "2-4 yrs", "3 to 5 years", "1-3 Yrs". Optional and non-experience mentions are left out. */
function yearsAsked(jd: string): { lo: number; hi: number | null }[] {
  const out: { lo: number; hi: number | null }[] = [];
  const yearsPattern = /(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?)/gi;
  for (const match of jd.matchAll(yearsPattern)) {
    const end = match.index + match[0].length;
    const after = jd.slice(end, end + 80).split(/[.;\n]/)[0]!;
    const before = jd
      .slice(Math.max(0, match.index - 60), match.index)
      .split(/[.;,\n]/)
      .at(-1)!;
    if (
      NOT_EXPERIENCE.test(after) ||
      OPTIONAL.test(before) ||
      OPTIONAL.test(after.split(',')[0]!) ||
      inOptionalSection(jd, match.index)
    )
      continue;
    const lo = Number(match[1]);
    const hi = match[2] ? Number(match[2]) : null;
    if (lo <= 15 && (hi === null || (hi >= lo && hi <= 20))) out.push({ lo, hi });
  }
  return out;
}

/** Not a failure on its own: SDE-1 roles are in scope, so the gate only flags it. */
export const FRESHER_ROLE = 'fresher role';

export function yearsProblem(cfg: Config, jd: string, now = new Date()): string | null {
  const asks = yearsAsked(jd);
  if (!asks.length) return null;
  // The strictest requirement decides: "6+ years of Java, 2+ years of React" is a 6-year role.
  const strictest = Math.max(...asks.map((ask) => ask.lo));
  const mine = myYears(cfg, now);
  if (strictest > mine) return `asks ${strictest}+ years (I have ${mine})`;
  const min = cfg.filters.min_years;
  if (asks.every((ask) => ask.lo < min && (ask.hi ?? ask.lo) <= min)) return FRESHER_ROLE;
  return null;
}

/** Upper end of a salary text in LPA: "₹12,00,000 - ₹18,00,000 a year", "12-18 LPA", "₹90,000 a month". */
export function salaryMaxLpa(text: string | null | undefined): number | null {
  if (!text) return null;
  const lowered = text.toLowerCase();
  // "₹30L - ₹45L / yr" (Cutshort) is lakhs too.
  if (/lpa|lakh|lac\b|\d\s*l\b/.test(lowered)) {
    const lakhs = [...lowered.matchAll(/\d+(?:\.\d+)?/g)]
      .map((match) => Number(match[0]))
      .filter((value) => value > 0 && value < 500);
    return lakhs.length ? Math.max(...lakhs) : null;
  }
  const rupees = [...lowered.matchAll(/\d[\d,]*(?:\.\d+)?/g)]
    .map((match) => Number(match[0].replace(/,/g, '')))
    .filter((value) => value >= 1000);
  if (!rupees.length) return null;
  const lpa = (Math.max(...rupees) * (/month|\/mo|per mo/.test(lowered) ? 12 : 1)) / 1e5;
  return lpa >= 0.5 && lpa < 500 ? Math.round(lpa * 10) / 10 : null;
}

export const isExcluded = (cfg: Config, name: string) => {
  const key = companyKey(cfg, name);
  return cfg.filters.exclude_companies.some((excluded) => companyKey(cfg, excluded) === key);
};

/** The company's type must be one I apply to (filters.company_types); "any" skips the rule. */
function typeProblem(cfg: Config, company: CompanyRow): string | null {
  if (cfg.filters.company_types.includes('any')) return null;
  const type = companyType(cfg, company);
  if (type === null) return 'company type unknown';
  return cfg.filters.company_types.includes(type) ? null : `company type ${type} not wanted`;
}

/** Known ratings must clear the minimums. Unknown ones fail only under require_ratings, and never for companies pinned from my Sheet. */
function ratingCheck(cfg: Config, company: CompanyRow): { problem: string | null; unknown: boolean } {
  const { rating_overall_min: overallMin, rating_wlb_min: wlbMin, require_ratings: required } = cfg.filters;
  if (company.rating_overall !== null && company.rating_overall < overallMin)
    return { problem: `Indeed rating ${company.rating_overall} < ${overallMin}`, unknown: false };
  if (company.rating_wlb !== null && company.rating_wlb < wlbMin)
    return { problem: `Indeed work-life balance ${company.rating_wlb} < ${wlbMin}`, unknown: false };
  const unknown = company.rating_overall === null || company.rating_wlb === null;
  return { problem: unknown && required && !company.pinned ? 'no Indeed ratings' : null, unknown };
}

/** A candidate whose company pay is not looked up yet: the fit judge waits for the lookup (salary.ts). */
export const SALARY_PENDING = 'salary pending';
/** Looked up and nothing found: the job goes on, flagged and ranked below jobs with known pay. */
export const SALARY_NOT_FOUND = 'salary not found';

/**
 * Pay evidence, strongest first: my own note, the posted salary, the looked-up 1-3 year pay band (AmbitionBox),
 * then the Indeed all-levels average. The average covers every level, so it can only rule a company out.
 * No evidence: pending until the lookup has run, then "not found".
 */
export function payCheck(
  cfg: Config,
  company: CompanyRow,
  salaryText: string | null,
): { problem: string | null; flag: string | null } {
  const floor = cfg.filters.salary_floor_lpa;
  const note = manualPayLpa(cfg, company.name);
  if (note !== null)
    return { problem: note < floor ? `2-year pay ${note} LPA (my note) is under ${floor} LPA` : null, flag: null };
  const posted = salaryMaxLpa(salaryText);
  if (posted !== null)
    return { problem: posted < floor ? `posted pay up to ${posted} LPA is under ${floor} LPA` : null, flag: null };
  const band = company.sde_salary_high;
  if (band !== null)
    return { problem: band < floor ? `1-3 year pay band up to ${band} LPA is under ${floor} LPA` : null, flag: null };
  if (company.salary_avg_lpa !== null && company.salary_avg_lpa < floor)
    return { problem: `Indeed all-levels average ${company.salary_avg_lpa} LPA is under ${floor} LPA`, flag: null };
  return { problem: null, flag: company.sde_salary_checked_at ? SALARY_NOT_FOUND : SALARY_PENDING };
}

/**
 * Company-level rules, usable before any JD is fetched.
 * shortcut: a posting with a published salary above the floor is still skipped when the company average is below it; rare on Indeed India.
 */
export const companyProblem = (cfg: Config, company: CompanyRow): string | null =>
  typeProblem(cfg, company) ?? ratingCheck(cfg, company).problem ?? payCheck(cfg, company, null).problem;

export interface Verdict {
  pass: boolean;
  reason: string | null;
  flags: string[];
}

/** A description this short was cut off by the source or by the run: the judge scores what is there, the Sheet says so. */
export const SHORT_JD = 'short JD';
const SHORT_JD_CHARS = 400;

function evaluate(cfg: Config, job: JobRow, company: CompanyRow, now = new Date()): Verdict {
  const flags: string[] = [];
  const fail = (reason: string): Verdict => ({ pass: false, reason, flags });
  if (isExcluded(cfg, job.company)) return fail('excluded company');
  const problem =
    typeProblem(cfg, company) ?? titleProblem(job.title) ?? locationProblem(cfg, job.location, job.jd_text);
  if (problem) return fail(problem);
  const type = companyType(cfg, company);
  if (type && type !== 'mnc') flags.push(type.replace('_', ' '));
  const years = yearsProblem(cfg, job.jd_text, now);
  if (years === FRESHER_ROLE) flags.push('fresher-level JD');
  else if (years) return fail(years);
  const pay = payCheck(cfg, company, job.salary_text);
  if (pay.problem) return fail(pay.problem);
  if (pay.flag) flags.push(pay.flag);
  const ratings = ratingCheck(cfg, company);
  if (ratings.problem) return fail(ratings.problem);
  if (ratings.unknown) flags.push('ratings unknown');
  if (job.remote) flags.push('remote');
  if (job.jd_text.trim().length < SHORT_JD_CHARS) flags.push(SHORT_JD);
  return { pass: true, reason: null, flags };
}

export interface GateReport {
  candidates: number;
  filtered: Record<string, number>;
  waiting: number;
}

/** Runs over status "new". Jobs whose company is not cached yet stay "new" for the next night. */
export function runGate(cfg: Config, db: DatabaseSync, now = new Date()): GateReport {
  const report: GateReport = { candidates: 0, filtered: {}, waiting: 0 };
  const update = db.prepare('UPDATE jobs SET status = ?, reason = ?, flags = ?, updated_at = ? WHERE id = ?');
  for (const job of jobsWithStatus(db, 'new')) {
    const company = getCompany(db, job.company_key);
    if (!company?.checked_at) {
      report.waiting++;
      continue;
    }
    const verdict = evaluate(cfg, job, company, now);
    update.run(
      verdict.pass ? 'candidate' : 'filtered',
      verdict.reason,
      JSON.stringify(verdict.flags),
      now.toISOString(),
      job.id,
    );
    if (verdict.pass) report.candidates++;
    else {
      const bucket = verdict.reason!.replace(/[\d.]+/g, 'N');
      report.filtered[bucket] = (report.filtered[bucket] ?? 0) + 1;
    }
  }
  return report;
}
