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
    out.push(
      `${matches.length} to review${waiting > matches.length ? ` (${waiting - matches.length} more queued)` : ''}. Run \`/job-hunt-agent:review\` to approve or reject.`,
      '',
    );
    for (const m of matches) {
      const flags = JSON.parse(m.flags) as string[];
      out.push(
        `## [${m.title}](${m.url}) at ${m.company}`,
        `- id ${m.id} | ${m.location} | posted ${m.posted_at ?? 'unknown'} | fit **${m.fit_score}**${flags.length ? ` | ${flags.join(', ')}` : ''}`,
        `- skills ${m.fit.dimensions.skills}, years ${m.fit.dimensions.years}, domain ${m.fit.dimensions.domain}, seniority ${m.fit.dimensions.seniority}`,
        `- why: ${m.fit.why}`,
        `- gaps: ${m.fit.gaps.length ? m.fit.gaps.join('; ') : 'none named'}`,
        `- reviewer: ${m.fit.reviewer.agree ? 'agrees' : `changed ${m.fit.score} to ${m.fit.reviewer.score}`}. ${m.fit.reviewer.note}`,
        '',
      );
    }
  }
  out.push('## Night run', ...run.lines.map((l) => `- ${l}`), '');
  return scrub(cfg, out.join('\n'));
}
