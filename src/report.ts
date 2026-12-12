import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { pendingMatches } from './fit.ts';
import { scrub } from './scrub.ts';
import { REVIEW_STAGE } from './sheet.ts';

export interface RunStats {
  lines: string[];
}

/** Morning report: matches waiting for my decision, then what the night did. */
export function renderReport(cfg: Config, db: DatabaseSync, day: string, run: RunStats): string {
  const matches = pendingMatches(cfg, db);
  const waiting = (db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status = 'match'").get() as { count: number })
    .count;
  const report = [`# Job matches ${day}`, ''];
  if (!matches.length) report.push('No new matches. Fewer, better.', '');
  else {
    const queued = waiting > matches.length ? ` (${waiting - matches.length} more queued)` : '';
    report.push(
      `${matches.length} for the Sheet${queued}, written to ${cfg.sheet.tab} with Stage "${REVIEW_STAGE}".`,
      '',
    );
    for (const match of matches) {
      const { dimensions, reviewer, gaps } = match.fit;
      const flags = JSON.parse(match.flags) as string[];
      const facts = [
        `id ${match.id}`,
        match.location,
        `posted ${match.posted_at ?? 'unknown'}`,
        `fit **${match.fit_score}**`,
      ];
      if (flags.length) facts.push(flags.join(', '));
      const review = reviewer.agree ? 'agrees' : `changed ${match.fit.score} to ${reviewer.score}`;
      report.push(
        `## [${match.title}](${match.url}) at ${match.company}`,
        `- ${facts.join(' | ')}`,
        `- skills ${dimensions.skills}, years ${dimensions.years}, domain ${dimensions.domain}, seniority ${dimensions.seniority}`,
        `- why: ${match.fit.why}`,
        `- gaps: ${gaps.length ? gaps.join('; ') : 'none named'}`,
        `- reviewer: ${review}. ${reviewer.note}`,
        '',
      );
    }
  }
  report.push('## Night run', ...run.lines.map((line) => `- ${line}`), '');
  return scrub(cfg, report.join('\n'));
}
