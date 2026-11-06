import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { getCompany, jobsWithStatus, setStatus } from './db.ts';
import { companyProblem, FRESHER_ROLE, isExcluded, locationProblem, titleProblem, yearsProblem } from './gate.ts';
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
}
/** A posting with its JD. Written by the scout skill into data/inbox/postings-*.json. */
export interface RawPosting extends Hit {
  jdText: string;
  salaryText?: string | null;
  remote?: boolean;
}

// Indeed short links change on every call, so Indeed jobs are keyed by company/title/city. Other sources have stable URLs:
// keying them by URL keeps five different "Software Engineer" postings at one company apart.
export const jobKey = (cfg: Config, p: Hit) =>
  p.source === 'indeed'
    ? `${companyKey(cfg, p.company)}|${normalizeText(p.title)}|${cityOf(cfg, p.location) ?? normalizeText(p.location)}`
    : `${p.source}|${p.url.split('?')[0]}`;
// Same JD reposted under another company label or URL is the same job.
export const jdHash = (jd: string) =>
  jd.trim().length < 200 ? null : createHash('sha1').update(normalizeText(jd).slice(0, 1500)).digest('hex');

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/** ISO "2026-10-01", "October 01, 2026", "1 Oct 2026", "3 days ago", "3+ weeks ago", "Today" -> "2026-10-01"; anything else -> null. */
export function parsePosted(s: string | null | undefined, now = new Date()): string | null {
  if (!s) return null;
  const t = s.trim();
  const rel = t.match(/^(\d+)\+?\s*(day|week|month)s?\s+ago$/i);
  if (rel || /^(today|just now|few hours ago|\d+\+?\s*hours?\s+ago)$/i.test(t)) {
    const days = rel
      ? +rel[1]! * ({ day: 1, week: 7, month: 30 } as Record<string, number>)[rel[2]!.toLowerCase()]!
      : 0;
    return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
  let m = t.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/) ?? null;
  let y: number, mo: number | undefined, d: number;
  if (m) {
    mo = MONTHS[m[1]!.toLowerCase()];
    d = +m[2]!;
    y = +m[3]!;
  } else if ((m = t.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})$/))) {
    mo = MONTHS[m[2]!.toLowerCase()];
    d = +m[1]!;
    y = +m[3]!;
  } else return null;
  if (mo === undefined) return null;
  return `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export const ageDays = (posted: string, now: Date) =>
  Math.floor((now.getTime() - Date.parse(`${posted}T00:00:00Z`)) / 86_400_000);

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
  for (const h of hits) {
    const key = jobKey(cfg, h);
    const posted = parsePosted(h.postedAt, now);
    if (seen.has(key) || known.get(key)) skip('known');
    else if (posted && ageDays(posted, now) > cfg.filters.max_age_days) skip('older than max_age_days');
    else if (isExcluded(cfg, h.company)) skip('excluded company');
    else if (titleProblem(h.title)) skip('title level');
    else if (locationProblem(cfg, h.location, '')) skip('location');
    else if (h.experience && ![null, FRESHER_ROLE].includes(yearsProblem(cfg, h.experience, now)))
      skip('asks more years than mine');
    else {
      const co = getCompany(db, companyKey(cfg, h.company));
      if (co?.checked_at && companyProblem(cfg, co)) skip('company fails filters');
      else keep.push(h);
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

function isValidPosting(p: RawPosting): boolean {
  return (
    [p.source, p.url, p.company, p.title, p.location].every((v) => typeof v === 'string' && v.trim() !== '') &&
    typeof p.jdText === 'string' &&
    /^https?:\/\//.test(p.url)
  );
}

export function ingestPostings(cfg: Config, db: DatabaseSync, postings: RawPosting[], now = new Date()): IngestReport {
  const rep: IngestReport = { received: postings.length, added: 0, duplicate: 0, stale: 0, invalid: 0 };
  const byKey = db.prepare('SELECT 1 FROM jobs WHERE key = ?');
  const byHash = db.prepare('SELECT 1 FROM jobs WHERE jd_hash = ?');
  const insert = db.prepare(`
    INSERT INTO jobs (
      key, jd_hash, source, url, external_id, company, company_key, title, location, posted_at,
      jd_text, salary_text, remote, status, reason, first_seen, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const p of postings) {
    if (!isValidPosting(p)) {
      rep.invalid++;
      continue;
    }
    const key = jobKey(cfg, p);
    const hash = jdHash(p.jdText);
    if (byKey.get(key) || (hash && byHash.get(hash))) {
      rep.duplicate++;
      continue;
    }
    const posted = parsePosted(p.postedAt, now);
    let status: 'new' | 'stale' = 'new';
    let reason: string | null = null;
    if (posted && ageDays(posted, now) > cfg.filters.max_age_days) {
      status = 'stale';
      reason = `posted ${posted}`;
      rep.stale++;
    } else rep.added++;
    const remote = p.remote === true || cityOf(cfg, p.location) === 'remote';
    const ts = now.toISOString();
    insert.run(
      key,
      hash,
      p.source,
      p.url,
      p.externalId ?? null,
      p.company.trim(),
      companyKey(cfg, p.company),
      p.title.trim(),
      p.location.trim(),
      posted,
      p.jdText,
      p.salaryText ?? null,
      remote ? 1 : 0,
      status,
      reason,
      ts,
      ts,
    );
  }
  return rep;
}

// Indeed connector results, saved verbatim by the scout (raw markdown, or the {"result": "..."} wrapper).
const unwrap = (raw: string): string => {
  try {
    const j = JSON.parse(raw);
    return typeof j?.result === 'string' ? j.result : raw;
  } catch {
    return raw;
  }
};
const field = (block: string, name: string) =>
  block.match(new RegExp(`\\*\\*${name}:\\*\\*\\s*(.*)`))?.[1]?.trim() ?? '';
const nullIfBlank = (v: string) => (!v || /^(n\/a|none|null)$/i.test(v) ? null : v);

/** search_jobs output -> hits. */
export function parseIndeedSearch(raw: string): Hit[] {
  return unwrap(raw)
    .split(/\*\*Job Title:\*\*/)
    .slice(1)
    .map((b) => {
      const block = `**Job Title:**${b}`;
      return {
        source: 'indeed',
        title: field(block, 'Job Title'),
        externalId: field(block, 'Job Id'),
        company: field(block, 'Company'),
        location: field(block, 'Location'),
        postedAt: field(block, 'Posted on') || null,
        url: field(block, 'View Job URL'),
      };
    })
    .filter((h) => h.title && h.url && h.company);
}

/** get_job_details output -> posting. The description is everything after the Compensation line. */
export function parseIndeedDetails(raw: string): RawPosting | null {
  const md = unwrap(raw);
  const title = md.match(/^\s*###\s*(.+)$/m)?.[1]?.trim() ?? '';
  const url = field(md, 'View Job URL');
  const comp = md.match(/\*\*Compensation:\*\*[^\n]*\n([\s\S]*)$/);
  if (!title || !url || !comp) return null;
  const jd = comp[1]!.trim();
  return {
    source: 'indeed',
    title,
    url,
    externalId: field(md, 'Job Id') || null,
    company: field(md, 'Company'),
    location: field(md, 'Location'),
    postedAt: field(md, 'Posted on') || null,
    salaryText: nullIfBlank(field(md, 'Compensation')),
    jdText: jd,
    remote: /\bremote\b/i.test(field(md, 'Location')),
  };
}
