import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, REPO, type Config } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { upsertCompanies } from '../src/companies.ts';
import type { FitResult } from '../src/fit.ts';
import { runGate } from '../src/gate.ts';
import { ingestPostings, type RawPosting } from '../src/ingest.ts';

export function testConfig(editConfig: (rawConfig: Record<string, any>) => void = () => {}): Config {
  const rawConfig = JSON.parse(readFileSync(join(REPO, 'config', 'config.example.json'), 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'jha-'));
  rawConfig.data_dir = join(dir, 'data');
  rawConfig.profile_path = join(dir, 'profile.md');
  rawConfig.vault = { root: join(dir, 'vault'), folders: ['notes'] };
  rawConfig.sheet.spreadsheet_id = 'sheet-1';
  editConfig(rawConfig);
  return parseConfig(rawConfig, REPO);
}

export const memDb = () => openDb(':memory:');

export const NOW = new Date('2026-10-29T00:00:00Z');

export const posting = (overrides: Partial<RawPosting> = {}): RawPosting => ({
  jdText:
    `${overrides.company ?? 'Telstra'} ${overrides.title ?? ''}: we need 2-4 years of experience with Java, Spring Boot and React. `.repeat(
      6,
    ),
  source: 'indeed',
  url: 'https://to.indeed.com/abc',
  company: 'Telstra',
  title: 'Software Engineer II',
  location: 'Bengaluru, Karnataka',
  postedAt: 'October 21, 2026',
  ...overrides,
});

/** A valid fit result for a job; override any field. */
export const fit = (jobId: number, score: number, overrides: Partial<FitResult> = {}): FitResult => ({
  jobId,
  score,
  dimensions: { skills: score, years: 80, domain: 60, seniority: 80 },
  gaps: ['Kafka'],
  why: 'Java and Spring Boot match',
  reviewer: { agree: true, score, note: 'ok' },
  ...overrides,
});

/** Two scored-ready candidates (Tesco, Mastercard) after the gate. */
export async function twoCandidates(editConfig?: (rawConfig: Record<string, any>) => void) {
  const cfg = testConfig(editConfig);
  const db = memDb();
  ingestPostings(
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
    NOW,
  );
  const largeUsCompany = { hqCountry: 'US', employees: '10,000+', ratingOverall: 4, ratingWlb: 4, tier: 'GCC / bank' };
  upsertCompanies(
    cfg,
    db,
    [
      { name: 'Tesco', ...largeUsCompany },
      { name: 'Mastercard', ...largeUsCompany },
    ],
    NOW,
  );
  runGate(cfg, db, NOW);
  return { cfg, db };
}
