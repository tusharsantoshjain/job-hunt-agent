import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, REPO, type Config } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { upsertCompanies } from '../src/companies.ts';
import type { FitResult } from '../src/fit.ts';
import { runGate } from '../src/gate.ts';
import { ingestPostings, type RawPosting } from '../src/normalize.ts';

export function testConfig(over: (c: Record<string, any>) => void = () => {}): Config {
  const raw = JSON.parse(readFileSync(join(REPO, 'config', 'config.example.json'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'jha-'));
  raw.data_dir = join(dir, 'data');
  raw.profile_path = join(dir, 'profile.md');
  raw.vault = { root: join(dir, 'vault'), folders: ['notes'] };
  raw.sheet.spreadsheet_id = 'sheet-1';
  over(raw);
  return parseConfig(raw, REPO);
}

export const memDb = () => openDb(':memory:');

export const NOW = new Date('2026-10-29T00:00:00Z');

export const posting = (o: Partial<RawPosting> = {}): RawPosting => ({
  jdText:
    `${o.company ?? 'Telstra'} ${o.title ?? ''}: we need 2-4 years of experience with Java, Spring Boot and React. `.repeat(
      6,
    ),
  source: 'indeed',
  url: 'https://to.indeed.com/abc',
  company: 'Telstra',
  title: 'Software Engineer II',
  location: 'Bengaluru, Karnataka',
  postedAt: 'October 21, 2026',
  ...o,
});

export const okLink = async () => 'ok' as const;

/** A valid fit result for a job; override any field. */
export const fit = (jobId: number, score: number, o: Partial<FitResult> = {}): FitResult => ({
  jobId,
  score,
  dimensions: { skills: score, years: 80, domain: 60, seniority: 80 },
  gaps: ['Kafka'],
  why: 'Java and Spring Boot match',
  reviewer: { agree: true, score, note: 'ok' },
  ...o,
});

/** Two scored-ready candidates (Tesco, Mastercard) after the gate. */
export async function twoCandidates(over?: (c: Record<string, any>) => void) {
  const cfg = testConfig(over);
  const db = memDb();
  await ingestPostings(
    cfg,
    db,
    [
      posting({
        company: 'Tesco',
        title: 'SDE II',
        url: 'https://to.indeed.com/tesco',
        jdText: 'Tesco 2-4 years Java. '.repeat(20),
      }),
      posting({
        company: 'Mastercard',
        title: 'Software Engineer II',
        url: 'https://to.indeed.com/mc',
        jdText: 'Mastercard 2+ years. '.repeat(20),
      }),
    ],
    okLink,
    NOW,
  );
  const big = { hqCountry: 'US', employees: '10,000+', ratingOverall: 4, ratingWlb: 4, tier: 'GCC / bank' };
  upsertCompanies(
    cfg,
    db,
    [
      { name: 'Tesco', ...big },
      { name: 'Mastercard', ...big },
    ],
    NOW,
  );
  runGate(cfg, db, NOW);
  return { cfg, db };
}
