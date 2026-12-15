import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { getCompany, jobsWithStatus } from './db.ts';
import { payCheck, SALARY_PENDING } from './gate.ts';
import { companyKey } from './names.ts';

// Most postings show no pay. For those, the nightly skill reads the company's Software Engineer pay band for 1-3 years
// on AmbitionBox in the browser; these functions say which companies to look up and apply what was found.

/** One company's looked-up pay band in LPA; low and high both null when the page had none. */
export interface PayBand {
  name: string;
  low: number | null;
  high: number | null;
  url: string | null;
}

const flagsOf = (job: { flags: string }) => JSON.parse(job.flags) as string[];

/** AmbitionBox's page for a company's Software Engineer salaries, from the name; the skill checks it is the right company. */
export const ambitionBoxUrl = (cfg: Config, name: string) =>
  `https://www.ambitionbox.com/salaries/${companyKey(cfg, name).replace(/ /g, '-')}-salaries/software-engineer`;

/** Companies of candidates waiting for a pay lookup, one entry each, with the page to try first. */
export function salaryDue(cfg: Config, db: DatabaseSync): { name: string; url: string }[] {
  const companies = new Map<string, string>();
  for (const job of jobsWithStatus(db, 'candidate'))
    if (flagsOf(job).includes(SALARY_PENDING)) companies.set(job.company_key, job.company);
  return [...companies.values()].map((name) => ({ name, url: ambitionBoxUrl(cfg, name) }));
}

const isLpa = (value: unknown) => value === null || (typeof value === 'number' && value > 0 && value < 500);

/**
 * Saves the bands, then settles every candidate waiting for pay: under the floor is filtered, a band at or above it
 * clears the flag, no band leaves "salary not found". With `restNotFound`, companies not looked up this run (the
 * browser was away, or time ran out) count as not found, so their jobs still reach the fit judge.
 */
export function ingestSalaries(
  cfg: Config,
  db: DatabaseSync,
  bands: PayBand[],
  restNotFound: boolean,
  now = new Date(),
) {
  const timestamp = now.toISOString();
  const saveBand = db.prepare(
    'UPDATE companies SET sde_salary_low = ?, sde_salary_high = ?, sde_salary_source = ?, sde_salary_checked_at = ? WHERE key = ?',
  );
  const report = { saved: 0, invalid: 0, verified: 0, filtered: 0, notFound: 0, waiting: 0 };
  for (const band of bands) {
    const valid =
      typeof band?.name === 'string' &&
      isLpa(band.low) &&
      isLpa(band.high) &&
      (band.low === null) === (band.high === null);
    if (!valid) {
      report.invalid++;
      continue;
    }
    saveBand.run(
      band.low,
      band.high,
      band.high === null ? null : (band.url ?? null),
      timestamp,
      companyKey(cfg, band.name),
    );
    report.saved++;
  }
  const updateJob = db.prepare('UPDATE jobs SET status = ?, reason = ?, flags = ?, updated_at = ? WHERE id = ?');
  for (const job of jobsWithStatus(db, 'candidate')) {
    const flags = flagsOf(job);
    if (!flags.includes(SALARY_PENDING)) continue;
    let company = getCompany(db, job.company_key);
    if (company && !company.sde_salary_checked_at && restNotFound) {
      saveBand.run(null, null, null, timestamp, job.company_key);
      company = getCompany(db, job.company_key);
    }
    if (!company?.sde_salary_checked_at) {
      report.waiting++;
      continue;
    }
    const pay = payCheck(cfg, company, job.salary_text);
    const rest = flags.filter((flag) => flag !== SALARY_PENDING);
    if (pay.problem) {
      updateJob.run('filtered', pay.problem, JSON.stringify(rest), timestamp, job.id);
      report.filtered++;
    } else {
      if (pay.flag) rest.push(pay.flag);
      updateJob.run('candidate', null, JSON.stringify(rest), timestamp, job.id);
      if (pay.flag) report.notFound++;
      else report.verified++;
    }
  }
  return report;
}
