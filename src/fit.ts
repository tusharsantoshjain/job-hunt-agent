import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { companyType } from './companies.ts';
import { getCompany, getJob, jobsWithStatus, type JobRow } from './db.ts';
import { scrub } from './scrub.ts';

const JD_MAX = 6000;

/** Input for the fit judge: candidates with their JD and company facts. */
export function candidatesFor(cfg: Config, db: DatabaseSync) {
  return jobsWithStatus(db, 'candidate').map((j) => {
    const co = getCompany(db, j.company_key);
    return {
      jobId: j.id,
      title: j.title,
      company: j.company,
      location: j.location,
      postedAt: j.posted_at,
      url: j.url,
      flags: JSON.parse(j.flags) as string[],
      company_facts: co
        ? {
            type: companyType(cfg, co),
            tier: co.tier,
            hq: co.hq_country,
            employees: co.employees,
            funding: co.funding_stage,
            rating: co.rating_overall,
            wlb: co.rating_wlb,
          }
        : null,
      jd: j.jd_text.slice(0, JD_MAX),
    };
  });
}

export interface FitResult {
  jobId: number;
  score: number;
  dimensions: { skills: number; years: number; domain: number; seniority: number };
  gaps: string[];
  why: string;
  reviewer: { agree: boolean; score: number; note: string };
}

const isPercent = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;

/** Name of the first invalid field, or null when the result is usable. */
function fitResultProblem(r: FitResult): string | null {
  if (!Number.isInteger(r?.jobId)) return 'jobId';
  if (!isPercent(r.score) || !isPercent(r.reviewer?.score)) return 'score';
  if (
    !r.dimensions ||
    !['skills', 'years', 'domain', 'seniority'].every((k) =>
      isPercent(r.dimensions[k as keyof FitResult['dimensions']]),
    )
  )
    return 'dimensions';
  if (!Array.isArray(r.gaps) || !r.gaps.every((g) => typeof g === 'string')) return 'gaps';
  if (typeof r.why !== 'string' || typeof r.reviewer.note !== 'string') return 'why/note';
  return null;
}

/** The reviewer's score is final: it saw the judge's reasoning and the JD. */
export function ingestFit(cfg: Config, db: DatabaseSync, results: FitResult[], now = new Date()) {
  const rep = { match: 0, weak: 0, rejected: [] as string[] };
  const upd = db.prepare('UPDATE jobs SET status = ?, fit_score = ?, fit_json = ?, updated_at = ? WHERE id = ?');
  for (const r of results) {
    const bad = fitResultProblem(r);
    const row = bad ? undefined : getJob(db, r.jobId);
    if (bad || row?.status !== 'candidate') {
      rep.rejected.push(`${r?.jobId}: ${bad ?? 'not a candidate'}`);
      continue;
    }
    const final = Math.round(r.reviewer.score);
    const clean = {
      ...r,
      why: scrub(cfg, r.why),
      gaps: r.gaps.map((g) => scrub(cfg, g)),
      reviewer: { ...r.reviewer, note: scrub(cfg, r.reviewer.note) },
    };
    const status = final >= cfg.fit.min_score ? 'match' : 'weak';
    upd.run(status, final, JSON.stringify(clean), now.toISOString(), r.jobId);
    rep[status]++;
  }
  return rep;
}

/** Matches waiting for my decision, best first, capped per night. */
export function pendingMatches(cfg: Config, db: DatabaseSync): (JobRow & { fit: FitResult })[] {
  return (
    db
      .prepare("SELECT * FROM jobs WHERE status = 'match' ORDER BY fit_score DESC, id LIMIT ?")
      .all(cfg.fit.max_matches_per_night) as unknown as JobRow[]
  ).map((j) => ({ ...j, fit: JSON.parse(j.fit_json!) as FitResult }));
}

export function decide(
  db: DatabaseSync,
  jobId: number,
  verdict: 'approve' | 'reject',
  reason: string | null,
  now = new Date(),
) {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`no job ${jobId}`);
  if (!['match', 'weak', 'approved', 'rejected'].includes(job.status))
    throw new Error(`job ${jobId} is ${job.status}; only scored jobs can be decided`);
  // Both writes or neither: a decision must never exist without the status that goes with it.
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO decisions (job_id, verdict, reason, decided_at) VALUES (?, ?, ?, ?)').run(
      jobId,
      verdict,
      reason,
      now.toISOString(),
    );
    db.prepare('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?').run(
      verdict === 'approve' ? 'approved' : 'rejected',
      now.toISOString(),
      jobId,
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
