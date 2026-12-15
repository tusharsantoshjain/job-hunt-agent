import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DAY_MS, type Config } from './config.ts';
import { getCompany, jobsWithStatus, setStatus } from './db.ts';
import {
  companyProblem,
  FRESHER_ROLE,
  isExcluded,
  locationProblem,
  salaryMaxLpa,
  titleProblem,
  yearsProblem,
} from './gate.ts';
import { cityOf, companyKey, normalizeText } from './names.ts';

/** A search result before details are fetched. Written by the scout skill. */
export interface Hit {
  source: string;
  url: string;
  company: string;
  title: string;
  location: string;
  postedAt?: string | null;
  externalId?: string | null;
  experience?: string | null;
  salaryText?: string | null; // when the search card shows pay
}
/** A posting with its JD. Written by the scout skill into data/inbox/postings-*.json. */
export interface RawPosting extends Hit {
  jdText: string;
  remote?: boolean;
}

// Indeed short links change on every call, so Indeed jobs are keyed by company/title/city. Other sources have stable URLs:
// keying them by URL keeps five different "Software Engineer" postings at one company apart.
const jobKey = (cfg: Config, hit: Hit) =>
  hit.source === 'indeed'
    ? `${companyKey(cfg, hit.company)}|${normalizeText(hit.title)}|${cityOf(cfg, hit.location) ?? normalizeText(hit.location)}`
    : `${hit.source}|${hit.url.split('?')[0]}`;
// Same JD reposted under another company label, title or URL is the same job. The whole JD is hashed: postings at one
// company often open with the same long company introduction.
const jdHash = (jd: string) =>
  jd.trim().length < 200 ? null : createHash('sha1').update(normalizeText(jd)).digest('hex');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const POSTED_TODAY = /^(today|just now|few hours ago|\d+\+?\s*hours?\s+ago)$/i;
const POSTED_AGO = /^(\d+)\+?\s*(day|week|month)s?\s+ago$/i; // "3 days ago", "3+ weeks ago"
const UNIT_DAYS: Record<string, number> = { day: 1, week: 7, month: 30 };
const MONTH_FIRST = /^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/; // "October 01, 2026"
const DAY_FIRST = /^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})$/; // "1 Oct 2026"

/** "2026", "Oct", "1" -> "2026-10-01"; an unknown month name -> null. */
function isoDate(year: string, monthName: string, day: string): string | null {
  const month = MONTHS.indexOf(monthName.toLowerCase());
  return month < 0 ? null : `${year}-${String(month + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** ISO "2026-10-01", "October 01, 2026", "1 Oct 2026", "3 days ago", "3+ weeks ago", "Today", "Yesterday" -> "2026-10-01"; anything else -> null. */
export function parsePosted(text: string | null | undefined, now = new Date()): string | null {
  if (!text) return null;
  const value = text.trim();
  const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString().slice(0, 10);
  if (POSTED_TODAY.test(value)) return daysAgo(0);
  if (/^yesterday$/i.test(value)) return daysAgo(1);
  const ago = value.match(POSTED_AGO);
  if (ago) return daysAgo(Number(ago[1]) * UNIT_DAYS[ago[2]!.toLowerCase()]!);
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const monthFirst = value.match(MONTH_FIRST);
  if (monthFirst) return isoDate(monthFirst[3]!, monthFirst[1]!, monthFirst[2]!);
  const dayFirst = value.match(DAY_FIRST);
  if (dayFirst) return isoDate(dayFirst[3]!, dayFirst[2]!, dayFirst[1]!);
  return null;
}

export const ageDays = (posted: string, now: Date) =>
  Math.floor((now.getTime() - Date.parse(`${posted}T00:00:00Z`)) / DAY_MS);

/** Which hits are worth a details call: new, recent, title and location plausible, company not excluded or failing the company rules. */
export function prefilter(
  cfg: Config,
  db: DatabaseSync,
  hits: Hit[],
  now = new Date(),
): { keep: Hit[]; skipped: Record<string, number> } {
  const keep: Hit[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  const known = db.prepare('SELECT 1 FROM jobs WHERE key = ?');
  const seen = new Set<string>();
  for (const hit of hits) {
    const key = jobKey(cfg, hit);
    const posted = parsePosted(hit.postedAt, now);
    if (seen.has(key) || known.get(key)) skip('known');
    else if (posted && ageDays(posted, now) > cfg.filters.max_age_days) skip('older than max_age_days');
    else if (isExcluded(cfg, hit.company)) skip('excluded company');
    else if (titleProblem(hit.title)) skip('title level');
    else if (locationProblem(cfg, hit.location, '')) skip('location');
    else if (hit.experience && ![null, FRESHER_ROLE].includes(yearsProblem(cfg, hit.experience, now)))
      skip('asks more years than mine');
    else if ((salaryMaxLpa(hit.salaryText) ?? Infinity) < cfg.filters.salary_floor_lpa) skip('posted pay under floor');
    else {
      const company = getCompany(db, companyKey(cfg, hit.company));
      if (company?.checked_at && companyProblem(cfg, company)) skip('company fails filters');
      else keep.push(hit);
    }
    seen.add(key);
  }
  return { keep, skipped };
}

export type LinkStatus = 'ok' | 'dead' | 'unknown';

/**
 * Only 404 and 410 count as dead: job sites often answer bots with 403 or 429. A network error or a timeout is
 * "unknown", so a job is never dropped because the site could not be reached (the Cowork shell has no internet access).
 */
export async function httpLinkCheck(url: string, timeoutMs = 10_000): Promise<LinkStatus> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'Mozilla/5.0 job-hunt-agent' },
    });
    await response.body?.cancel();
    if (response.status === 404 || response.status === 410) return 'dead';
    return response.ok ? 'ok' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Checks the posting link of every job still waiting for the gate and marks the gone ones dead. Returns how many. */
export async function markDeadLinks(db: DatabaseSync, check = httpLinkCheck, now = new Date()): Promise<number> {
  let dead = 0;
  for (const job of jobsWithStatus(db, 'new')) {
    if ((await check(job.url)) !== 'dead') continue;
    setStatus(db, job.id, 'dead', 'link returns 404/410', now);
    dead++;
  }
  return dead;
}

export interface IngestReport {
  received: number;
  added: number;
  duplicate: number;
  stale: number;
  invalid: number;
}

function isValidPosting(posting: RawPosting): boolean {
  const required = [posting.source, posting.url, posting.company, posting.title, posting.location];
  return (
    required.every((field) => typeof field === 'string' && field.trim() !== '') &&
    typeof posting.jdText === 'string' &&
    /^https?:\/\//.test(posting.url)
  );
}

export function ingestPostings(cfg: Config, db: DatabaseSync, postings: RawPosting[], now = new Date()): IngestReport {
  const report: IngestReport = { received: postings.length, added: 0, duplicate: 0, stale: 0, invalid: 0 };
  const byKey = db.prepare('SELECT 1 FROM jobs WHERE key = ?');
  const byHash = db.prepare('SELECT 1 FROM jobs WHERE jd_hash = ?');
  const insert = db.prepare(`
    INSERT INTO jobs (
      key, jd_hash, source, url, external_id, company, company_key, title, location, posted_at,
      jd_text, salary_text, remote, status, reason, first_seen, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const posting of postings) {
    if (!isValidPosting(posting)) {
      report.invalid++;
      continue;
    }
    const key = jobKey(cfg, posting);
    const hash = jdHash(posting.jdText);
    if (byKey.get(key) || (hash && byHash.get(hash))) {
      report.duplicate++;
      continue;
    }
    const posted = parsePosted(posting.postedAt, now);
    let status: 'new' | 'stale' = 'new';
    let reason: string | null = null;
    if (posted && ageDays(posted, now) > cfg.filters.max_age_days) {
      status = 'stale';
      reason = `posted ${posted}`;
      report.stale++;
    } else report.added++;
    const remote = posting.remote === true || cityOf(cfg, posting.location) === 'remote';
    const timestamp = now.toISOString();
    insert.run(
      key,
      hash,
      posting.source,
      posting.url,
      posting.externalId ?? null,
      posting.company.trim(),
      companyKey(cfg, posting.company),
      posting.title.trim(),
      posting.location.trim(),
      posted,
      posting.jdText,
      posting.salaryText ?? null,
      remote ? 1 : 0,
      status,
      reason,
      timestamp,
      timestamp,
    );
  }
  return report;
}
