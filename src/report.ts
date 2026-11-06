import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { pendingMatches } from './fit.ts';
import { scrub } from './scrub.ts';

export interface RunStats {
  lines: string[];
}

/** Morning report: matches waiting for my decision, then what the night did. */
export function renderReport(cfg: Config, db: DatabaseSync, day: string, run: RunStats): string {
  const matches = pendingMatches(cfg, db);
  const waiting = (db.prepare("SELECT COUNT(*) n FROM jobs WHERE status = 'match'").get() as { n: number }).n;
  const out = [`# Job matches ${day}`, ''];
  if (!matches.length) out.push('No new matches. Fewer, better.', '');
  else {
    const queued = waiting > matches.length ? ` (${waiting - matches.length} more queued)` : '';
    out.push(`${matches.length} to review${queued}. Run \`/job-hunt-agent:review\` to approve or reject.`, '');
    for (const m of matches) {
      const { dimensions: d, reviewer, gaps } = m.fit;
      const flags = JSON.parse(m.flags) as string[];
      const facts = [`id ${m.id}`, m.location, `posted ${m.posted_at ?? 'unknown'}`, `fit **${m.fit_score}**`];
      if (flags.length) facts.push(flags.join(', '));
      const review = reviewer.agree ? 'agrees' : `changed ${m.fit.score} to ${reviewer.score}`;
      out.push(
        `## [${m.title}](${m.url}) at ${m.company}`,
        `- ${facts.join(' | ')}`,
        `- skills ${d.skills}, years ${d.years}, domain ${d.domain}, seniority ${d.seniority}`,
        `- why: ${m.fit.why}`,
        `- gaps: ${gaps.length ? gaps.join('; ') : 'none named'}`,
        `- reviewer: ${review}. ${reviewer.note}`,
        '',
      );
    }
  }
  out.push('## Night run', ...run.lines.map((l) => `- ${l}`), '');
  return scrub(cfg, out.join('\n'));
}
