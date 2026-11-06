import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Job status flow:
// new | stale (normalizer; duplicates are not stored)
// new -> dead (link check: the posting returns 404/410)
// new -> candidate | filtered (gate)
// candidate -> match | weak (fit judge)
// match -> approved | rejected (me) ; approved -> synced (sheet writer)
export type JobStatus =
  | 'new'
  | 'stale'
  | 'dead'
  | 'filtered'
  | 'candidate'
  | 'match'
  | 'weak'
  | 'approved'
  | 'rejected'
  | 'synced';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  jd_hash TEXT,
  source TEXT NOT NULL,
  url TEXT NOT NULL,
  external_id TEXT,
  company TEXT NOT NULL,
  company_key TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL,
  posted_at TEXT,
  jd_text TEXT NOT NULL DEFAULT '',
  salary_text TEXT,
  remote INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  reason TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  fit_score INTEGER,
  fit_json TEXT,
  first_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS jobs_jd_hash ON jobs(jd_hash);
CREATE TABLE IF NOT EXISTS companies (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mnc INTEGER,
  tier TEXT,
  hq_country TEXT,
  employees INTEGER,
  listed INTEGER,
  rating_overall REAL,
  rating_wlb REAL,
  salary_avg_lpa REAL,
  salary_source TEXT,
  page_url TEXT,
  source TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  business_model TEXT,
  funding_stage TEXT,
  checked_at TEXT
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'reject')),
  reason TEXT,
  decided_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outcomes (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  stage TEXT NOT NULL,
  date TEXT NOT NULL,
  email_ref TEXT
);
`;

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Columns added after v1: older databases get them here.
  const have = new Set((db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((c) => c.name));
  for (const col of ['business_model', 'funding_stage'])
    if (!have.has(col)) db.exec(`ALTER TABLE companies ADD COLUMN ${col} TEXT`);
  return db;
}

export interface JobRow {
  id: number;
  key: string;
  jd_hash: string | null;
  source: string;
  url: string;
  external_id: string | null;
  company: string;
  company_key: string;
  title: string;
  location: string;
  posted_at: string | null;
  jd_text: string;
  salary_text: string | null;
  remote: number;
  status: JobStatus;
  reason: string | null;
  flags: string;
  fit_score: number | null;
  fit_json: string | null;
  first_seen: string;
  updated_at: string;
}

export interface CompanyRow {
  key: string;
  name: string;
  mnc: number | null;
  tier: string | null;
  hq_country: string | null;
  employees: number | null;
  listed: number | null;
  rating_overall: number | null;
  rating_wlb: number | null;
  salary_avg_lpa: number | null;
  salary_source: string | null;
  page_url: string | null;
  source: string | null;
  pinned: number;
  business_model: string | null;
  funding_stage: string | null;
  checked_at: string | null;
}

export const jobsWithStatus = (db: DatabaseSync, ...statuses: JobStatus[]) =>
  db
    .prepare(`SELECT * FROM jobs WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY id`)
    .all(...statuses) as unknown as JobRow[];

export const setStatus = (db: DatabaseSync, id: number, status: JobStatus, reason: string | null, now = new Date()) =>
  db
    .prepare('UPDATE jobs SET status = ?, reason = ?, updated_at = ? WHERE id = ?')
    .run(status, reason, now.toISOString(), id);

export const getJob = (db: DatabaseSync, id: number) =>
  db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as unknown as JobRow | undefined;

export const getCompany = (db: DatabaseSync, key: string) =>
  db.prepare('SELECT * FROM companies WHERE key = ?').get(key) as unknown as CompanyRow | undefined;
