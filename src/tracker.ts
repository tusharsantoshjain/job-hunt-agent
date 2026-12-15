import { DAY_MS } from './config.ts';
import { parsePosted } from './ingest.ts';

// Reads my pipeline tab and Referral Contacts tab (rows as the Sheets connector returns them) for the daily summary:
// follow-ups that are due, and on the weekly scorecard, how the campaign is going.

const PIPELINE = { company: 0, role: 2, appliedOn: 6, stage: 7, nextAction: 8, nextActionDate: 9 } as const;
const REFERRAL = { name: 0, company: 1, how: 2, askedOn: 5 } as const;
/** Stages where nothing is left to follow up. */
const CLOSED_STAGES = ['rejected', 'offer', 'closed', 'withdrawn', 'not a fit'];
/** My campaign target: 90+ applications from December to February. */
export const APPLICATION_TARGET = 90;

/** "22 Dec 2026" or "2026-12-22" -> "2026-12-22"; anything else -> null. */
const sheetDate = (text: string | undefined) => parsePosted(text?.trim() || null);
const cell = (row: string[], column: number) => (row[column] ?? '').trim();
const daysBefore = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);

export interface Nudge {
  row: number;
  company: string;
  role: string;
  action: string;
  due: string;
}

/** Rows whose Next action is due today or overdue, oldest first; `firstRow` is the sheet row of rows[0]. */
export function nudges(rows: string[][], firstRow: number, today: string): Nudge[] {
  return rows
    .map((row, index) => ({
      row: firstRow + index,
      company: cell(row, PIPELINE.company),
      role: cell(row, PIPELINE.role),
      action: cell(row, PIPELINE.nextAction),
      due: sheetDate(cell(row, PIPELINE.nextActionDate)) ?? '',
      stage: cell(row, PIPELINE.stage).toLowerCase(),
    }))
    .filter(
      (item) => item.company && item.action && item.due && item.due <= today && !CLOSED_STAGES.includes(item.stage),
    )
    .sort((a, b) => a.due.localeCompare(b.due))
    .map(({ stage: _stage, ...nudge }) => nudge);
}

/** The week ending today: applications, referrals asked, and where every row stands. */
export function scorecard(pipelineRows: string[][], referralRows: string[][], today: string) {
  const weekStart = daysBefore(today, 6);
  const inWeek = (text: string) => {
    const day = sheetDate(text);
    return day !== null && day >= weekStart && day <= today;
  };
  const appliedDays = pipelineRows.map((row) => cell(row, PIPELINE.appliedOn)).filter((text) => sheetDate(text));
  const stages: Record<string, number> = {};
  for (const row of pipelineRows) {
    const stage = cell(row, PIPELINE.stage);
    if (cell(row, PIPELINE.company) && stage) stages[stage] = (stages[stage] ?? 0) + 1;
  }
  return {
    week: `${weekStart} to ${today}`,
    appliedThisWeek: appliedDays.filter(inWeek).length,
    appliedTotal: appliedDays.length,
    target: APPLICATION_TARGET,
    referralsAskedThisWeek: referralRows.filter((row) => inWeek(cell(row, REFERRAL.askedOn))).length,
    stages,
  };
}

export interface Referral {
  name: string;
  company: string;
  how: string;
}

/** Referral Contacts rows -> contacts with a name and a company. */
export const referralsFrom = (rows: string[][]): Referral[] =>
  rows
    .map((row) => ({
      name: cell(row, REFERRAL.name),
      company: cell(row, REFERRAL.company),
      how: cell(row, REFERRAL.how),
    }))
    .filter((contact) => contact.name && contact.company);
