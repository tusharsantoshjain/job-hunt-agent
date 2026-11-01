import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { getCompany, jobsWithStatus, type JobRow } from './db.ts';
import type { FitResult } from './fit.ts';
import { companyType, TYPE_TIER } from './companies.ts';
import { companyKey } from './names.ts';
import { scrub } from './scrub.ts';

// Columns of the "MNC Pipeline" tab, A..K. Stage and Source must match the tab's dropdowns.
const COL = { company: 0, tier: 1, role: 2, location: 3, source: 4, stage: 7, notes: 10 } as const;
const SOURCE: Record<string, string> = { indeed: 'Indeed', careers: 'Career page', naukri: 'Naukri', linkedin: 'LinkedIn', instahyre: 'Instahyre', dice: 'Dice', ziprecruiter: 'ZipRecruiter' };

export interface SheetOp { range: string; values: string[][] }
export interface SheetPlan { spreadsheetId: string; valueInputOption: 'USER_ENTERED'; ops: SheetOp[]; jobIds: number[]; alreadyThere: number[] }

const escapeQuotes = (s: string) => s.replace(/"/g, '""');
/** Scraped text goes in with USER_ENTERED; a leading = + - @ would run as a formula, so it is written as plain text. */
export const plain = (s: string) => (/^[=+\-@]/.test(s) ? `'${s}` : s);
export const roleCell = (j: Pick<JobRow, 'url' | 'title'>) => `=HYPERLINK("${escapeQuotes(j.url)}","${escapeQuotes(j.title)}")`;

export function notesFor(cfg: Config, j: JobRow): string {
  const fit = j.fit_json ? (JSON.parse(j.fit_json) as FitResult) : null;
  const flags = JSON.parse(j.flags) as string[];
  const parts = [
    fit ? `Fit ${j.fit_score}.` : '',
    fit?.gaps.length ? `Gaps: ${fit.gaps.join('; ')}.` : '',
    flags.includes('salary unverified') ? 'Salary unverified.' : '',
    j.posted_at ? `Posted ${j.posted_at}.` : '',
  ];
  return scrub(cfg, parts.filter(Boolean).join(' '));
}

/**
 * Plans writes for approved jobs against a snapshot of the tab (rows from first_data_row, columns A..K).
 * A company row with an empty Role is filled in place; otherwise a new row goes after the last one.
 * Pure apart from reading jobs: the skill applies the ops, then `sheet-ack` marks the jobs synced.
 */
export function planSheet(cfg: Config, db: DatabaseSync, rows: string[][]): SheetPlan {
  const tab = `'${cfg.sheet.tab.replace(/'/g, "''")}'`;
  const first = cfg.sheet.first_data_row;
  const plan: SheetPlan = { spreadsheetId: cfg.sheet.spreadsheet_id, valueInputOption: 'USER_ENTERED', ops: [], jobIds: [], alreadyThere: [] };
  const used = new Set<number>();
  const keyOf = (r: string[]) => companyKey(cfg, r[COL.company] ?? '');
  let next = first + rows.length;
  for (const j of jobsWithStatus(db, 'approved')) {
    const ck = companyKey(cfg, j.company);
    const title = j.title.trim().toLowerCase();
    if (rows.some((r) => keyOf(r) === ck && (r[COL.role] ?? '').trim().toLowerCase() === title)) { plan.alreadyThere.push(j.id); continue; }
    const notes = notesFor(cfg, j);
    const source = SOURCE[j.source] ?? '';
    const slot = rows.findIndex((r, i) => !used.has(i) && keyOf(r) === ck && !(r[COL.role] ?? '').trim());
    if (slot >= 0) {
      used.add(slot);
      const n = first + slot;
      const old = rows[slot]![COL.notes]?.trim();
      plan.ops.push({ range: `${tab}!C${n}`, values: [[roleCell(j)]] });
      plan.ops.push({ range: `${tab}!E${n}`, values: [[source]] });
      plan.ops.push({ range: `${tab}!K${n}`, values: [[plain(old ? `${old} ${notes}` : notes)]] });
    } else {
      const co = getCompany(db, j.company_key);
      const type = co ? companyType(cfg, co) : null;
      const tier = co?.tier ?? (type ? TYPE_TIER[type] : undefined) ?? '';
      plan.ops.push({ range: `${tab}!A${next}:K${next}`, values: [[plain(j.company), plain(tier), roleCell(j), plain(j.location), source, '', '', 'To apply', '', '', plain(notes)]] });
      next++;
    }
    plan.jobIds.push(j.id);
  }
  return plan;
}

export function ackSheet(db: DatabaseSync, plan: Pick<SheetPlan, 'jobIds' | 'alreadyThere'>): number {
  const upd = db.prepare("UPDATE jobs SET status = 'synced', updated_at = ? WHERE id = ? AND status = 'approved'");
  let n = 0;
  for (const id of [...plan.jobIds, ...plan.alreadyThere]) n += Number(upd.run(new Date().toISOString(), id).changes);
  return n;
}

export const sheetCompanies = (rows: string[][]) =>
  rows.filter((r) => (r[COL.company] ?? '').trim()).map((r) => ({ company: r[COL.company]!, tier: r[COL.tier] ?? '' }));
