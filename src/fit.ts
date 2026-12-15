import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { companyType } from './companies.ts';
import { getCompany, getJob, jobsWithStatus, type JobRow } from './db.ts';
import { SALARY_PENDING } from './gate.ts';
import { scrub } from './scrub.ts';

const JD_MAX = 6000;

/** Input for the fit judge: candidates with their JD and company facts. Jobs waiting for a pay lookup wait here too. */
export function candidatesFor(cfg: Config, db: DatabaseSync) {
  const waitsForPay = (job: JobRow) => (JSON.parse(job.flags) as string[]).includes(SALARY_PENDING);
  return jobsWithStatus(db, 'candidate')
    .filter((job) => !waitsForPay(job))
    .map((job) => {
      const company = getCompany(db, job.company_key);
      return {
        jobId: job.id,
        title: job.title,
        company: job.company,
        location: job.location,
        postedAt: job.posted_at,
        url: job.url,
        flags: JSON.parse(job.flags) as string[],
        company_facts: company
          ? {
              type: companyType(cfg, company),
              tier: company.tier,
              hq: company.hq_country,
              employees: company.employees,
              funding: company.funding_stage,
              rating: company.rating_overall,
              wlb: company.rating_wlb,
            }
          : null,
        jd: job.jd_text.slice(0, JD_MAX),
      };
    });
}

export interface FitResult {
  jobId: number;
  score: number;
  dimensions: { skills: number; years: number; domain: number; seniority: number };
  gaps: string[];
  why: string;
  leadWith?: string[]; // resume points to lead with for this job, from the profile
  reviewer: { agree: boolean; score: number; note: string };
}

const DIMENSIONS = ['skills', 'years', 'domain', 'seniority'] as const;
const isPercent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

/** Name of the first invalid field, or null when the result is usable. */
function fitResultProblem(result: FitResult): string | null {
  if (!Number.isInteger(result?.jobId)) return 'jobId';
  if (!isPercent(result.score) || !isPercent(result.reviewer?.score)) return 'score';
  if (!result.dimensions || !DIMENSIONS.every((dimension) => isPercent(result.dimensions[dimension])))
    return 'dimensions';
  if (!Array.isArray(result.gaps) || !result.gaps.every((gap) => typeof gap === 'string')) return 'gaps';
  if (typeof result.why !== 'string' || typeof result.reviewer.note !== 'string') return 'why/note';
  if (
    result.leadWith !== undefined &&
    !(Array.isArray(result.leadWith) && result.leadWith.every((point) => typeof point === 'string'))
  )
    return 'leadWith';
  return null;
}

/** The reviewer's score is final: it saw the judge's reasoning and the JD. */
export function ingestFit(cfg: Config, db: DatabaseSync, results: FitResult[], now = new Date()) {
  const report = { match: 0, weak: 0, rejected: [] as string[] };
  const saveFit = db.prepare('UPDATE jobs SET status = ?, fit_score = ?, fit_json = ?, updated_at = ? WHERE id = ?');
  for (const result of results) {
    const problem = fitResultProblem(result);
    const job = problem ? undefined : getJob(db, result.jobId);
    if (problem || job?.status !== 'candidate') {
      report.rejected.push(`${result?.jobId}: ${problem ?? 'not a candidate'}`);
      continue;
    }
    const finalScore = Math.round(result.reviewer.score);
    const scrubbed = {
      ...result,
      why: scrub(cfg, result.why),
      gaps: result.gaps.map((gap) => scrub(cfg, gap)),
      leadWith: result.leadWith?.map((point) => scrub(cfg, point)),
      reviewer: { ...result.reviewer, note: scrub(cfg, result.reviewer.note) },
    };
    const status = finalScore >= cfg.fit.min_score ? 'match' : 'weak';
    saveFit.run(status, finalScore, JSON.stringify(scrubbed), now.toISOString(), result.jobId);
    report[status]++;
  }
  return report;
}

/** Matches not yet written to the Sheet, best first (at equal fit, a posted salary first), capped per run. */
export function pendingMatches(cfg: Config, db: DatabaseSync): (JobRow & { fit: FitResult })[] {
  return (
    db
      .prepare(
        `SELECT * FROM jobs WHERE status = 'match'
         ORDER BY fit_score DESC, (flags LIKE '%"salary not found"%' OR flags LIKE '%"salary unverified"%'), id LIMIT ?`,
      )
      .all(cfg.fit.max_matches_per_night) as unknown as JobRow[]
  ).map((job) => ({ ...job, fit: JSON.parse(job.fit_json!) as FitResult }));
}
