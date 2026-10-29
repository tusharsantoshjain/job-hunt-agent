import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig, REPO, type Config } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import type { RawPosting } from '../src/normalize.ts';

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
  jdText: `${o.company ?? 'Telstra'} ${o.title ?? ''}: we need 2-4 years of experience with Java, Spring Boot and React. `.repeat(6),
  source: 'indeed',
  url: 'https://to.indeed.com/abc',
  company: 'Telstra',
  title: 'Software Engineer II',
  location: 'Bengaluru, Karnataka',
  postedAt: 'October 21, 2026',
  ...o,
});

export const okLink = async () => 'ok' as const;
