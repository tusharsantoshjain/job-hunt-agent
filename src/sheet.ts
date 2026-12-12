import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { getCompany, type JobRow } from './db.ts';
import { pendingMatches, type FitResult } from './fit.ts';
import { companyType, TYPE_TIER } from './companies.ts';
import { companyKey, homeCountry } from './names.ts';
import { scrub } from './scrub.ts';

// Columns of the "MNC Pipeline" tab, A..K. Stage and Source values must exist in the tab's dropdowns.
const COL = { company: 0, tier: 1, role: 2, location: 3, source: 4, stage: 7, notes: 10 } as const;
/**
 * Sheet Source value for each job source: always the site's own name. "Career page" is only for jobs read straight off a
 * company's own careers site (source "careers"); every other site, including a new one, gets its specific name.
 */
export const SOURCE: Record<string, string> = {
  indeed: 'Indeed',
  naukri: 'Naukri',
  linkedin: 'LinkedIn',
  instahyre: 'Instahyre',
  wellfound: 'Wellfound',
  foundit: 'foundit',
  hirist: 'Hirist',
  dice: 'Dice',
  ziprecruiter: 'ZipRecruiter',
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  workday: 'Workday',
  careers: 'Career page',
};
/** The Source value for a job; a source not listed yet gets its own name ("ashby" -> "Ashby"), never a blank or "Career page". */
export const sourceName = (source: string) => SOURCE[source] ?? source.charAt(0).toUpperCase() + source.slice(1);

export interface SheetOp {
  range: string;
  values: string[][];
}
/** Stage of a job the nightly run writes: I move it to "To apply" or delete the row. */
export const REVIEW_STAGE = 'To review';

/**
 * `sources` and `stages`: the Source and Stage values this plan writes; the nightly skill adds any missing one to the
 * tab's dropdown first.
 */
export interface SheetPlan {
  spreadsheetId: string;
  valueInputOption: 'USER_ENTERED';
  ops: SheetOp[];
  jobIds: number[];
  alreadyThere: number[];
  noLink: number[];
  sources: string[];
  stages: string[];
}

const escapeQuotes = (s: string) => s.replace(/"/g, '""');
const hyperlink = (url: string, label: string) => `=HYPERLINK("${escapeQuotes(url)}","${escapeQuotes(label)}")`;
/** The tab name as a range prefix, quoted for Sheets. */
const quotedTab = (cfg: Config) => `'${cfg.sheet.tab.replace(/'/g, "''")}'`;
/** Scraped text goes in with USER_ENTERED; a leading = + - @ would run as a formula, so it is written as plain text. */
export const plain = (s: string) => (/^[=+\-@]/.test(s) ? `'${s}` : s);
export const roleCell = (j: Pick<JobRow, 'url' | 'title'>) => hyperlink(j.url, j.title);
/** Every Role cell must link somewhere I can apply; a job without a usable URL never reaches the Sheet. */
const hasLink = (url: string | null | undefined) => /^https?:\/\/\S+$/.test(url ?? '');
/** Label of the company-wide search link put in Role cells that have no specific posting yet. */
export const FIND_ROLES = 'Find open roles (LinkedIn)';
/** LinkedIn guest search for one company's entry and associate roles in my country, last 30 days. */
export const companyJobsUrl = (cfg: Pick<Config, 'search'>, company: string) =>
  `https://www.linkedin.com/jobs/search?keywords=${encodeURIComponent(`${company} software engineer`)}&location=${encodeURIComponent(homeCountry(cfg))}&f_E=2%2C3&f_TPR=r2592000`;
/** A Role cell is free for a new job when it is empty or holds only the company-wide search link. */
const openSlot = (r: string[]) => {
  const role = (r[COL.role] ?? '').trim();
  return !role || role === FIND_ROLES;
};

function notesFor(cfg: Config, j: JobRow): string {
  const fit = j.fit_json ? (JSON.parse(j.fit_json) as FitResult) : null;
  const flags = JSON.parse(j.flags) as string[];
  const parts = [
    `Job id ${j.id}.`,
    fit ? `Fit ${j.fit_score}.` : '',
    fit?.gaps.length ? `Gaps: ${fit.gaps.join('; ')}.` : '',
    flags.includes('salary unverified') ? 'Salary unverified.' : '',
    j.posted_at ? `Posted ${j.posted_at}.` : '',
  ];
  return scrub(cfg, parts.filter(Boolean).join(' '));
}

/**
 * Plans writes for tonight's matches (best first, at most fit.max_matches_per_night) against a snapshot of the tab
 * (rows from first_data_row, columns A..K), each with Stage "To review".
 * A company row with an empty Role, or only the company-wide search link, is filled in place; its Stage becomes
 * "To review" only while it is blank or "To apply" (a placeholder I have not acted on). Otherwise a new row goes after
 * the last one. Jobs without a usable URL are left out (noLink) and stay matches.
 * Pure apart from reading jobs: the skill applies the ops, then `sheet-ack` marks the jobs synced.
 */
export function planSheet(cfg: Config, db: DatabaseSync, rows: string[][]): SheetPlan {
  const tab = quotedTab(cfg);
  const first = cfg.sheet.first_data_row;
  const plan: SheetPlan = {
    spreadsheetId: cfg.sheet.spreadsheet_id,
    valueInputOption: 'USER_ENTERED',
    ops: [],
    jobIds: [],
    alreadyThere: [],
    noLink: [],
    sources: [],
    stages: [],
  };
  const used = new Set<number>();
  const keyOf = (r: string[]) => companyKey(cfg, r[COL.company] ?? '');
  let next = first + rows.length;
  for (const j of pendingMatches(cfg, db)) {
    if (!hasLink(j.url)) {
      plan.noLink.push(j.id);
      continue;
    }
    const ck = companyKey(cfg, j.company);
    const title = j.title.trim().toLowerCase();
    if (rows.some((r) => keyOf(r) === ck && (r[COL.role] ?? '').trim().toLowerCase() === title)) {
      plan.alreadyThere.push(j.id);
      continue;
    }
    const notes = notesFor(cfg, j);
    const source = sourceName(j.source);
    if (!plan.sources.includes(source)) plan.sources.push(source);
    const slot = rows.findIndex((r, i) => !used.has(i) && keyOf(r) === ck && openSlot(r));
    if (slot >= 0) {
      used.add(slot);
      const n = first + slot;
      const old = rows[slot]![COL.notes]?.trim();
      plan.ops.push({ range: `${tab}!C${n}`, values: [[roleCell(j)]] });
      plan.ops.push({ range: `${tab}!E${n}`, values: [[source]] });
      if (['', 'To apply'].includes((rows[slot]![COL.stage] ?? '').trim()))
        plan.ops.push({ range: `${tab}!H${n}`, values: [[REVIEW_STAGE]] });
      const sep = old && !/[.!?]$/.test(old) ? '. ' : ' ';
      plan.ops.push({ range: `${tab}!K${n}`, values: [[plain(old ? `${old}${sep}${notes}` : notes)]] });
    } else {
      const co = getCompany(db, j.company_key);
      const type = co ? companyType(cfg, co) : null;
      const tier = co?.tier ?? (type ? TYPE_TIER[type] : undefined) ?? '';
      plan.ops.push({
        range: `${tab}!A${next}:K${next}`,
        values: [
          [
            plain(j.company),
            plain(tier),
            roleCell(j),
            plain(j.location),
            source,
            '',
            '',
            REVIEW_STAGE,
            '',
            '',
            plain(notes),
          ],
        ],
      });
      next++;
    }
    plan.jobIds.push(j.id);
  }
  if (plan.jobIds.length) plan.stages.push(REVIEW_STAGE);
  return plan;
}

/** One Role cell as read from the tab: its row number, company, shown text and hyperlink (if any). */
export interface RoleCell {
  row: number;
  company: string;
  role: string;
  link: string | null;
}

/**
 * Every row with a company must have a link in Role. A row without one gets the company-wide search link;
 * text already in the cell stays as the label, so nothing I typed is lost.
 */
export function linkFixOps(cfg: Config, cells: RoleCell[]): SheetOp[] {
  const tab = quotedTab(cfg);
  return cells
    .filter((c) => c.company.trim() && !hasLink(c.link))
    .map((c) => ({
      range: `${tab}!C${c.row}`,
      values: [[hyperlink(companyJobsUrl(cfg, c.company.trim()), c.role.trim() || FIND_ROLES)]],
    }));
}

export function ackSheet(db: DatabaseSync, plan: Pick<SheetPlan, 'jobIds' | 'alreadyThere'>): number {
  const upd = db.prepare("UPDATE jobs SET status = 'synced', updated_at = ? WHERE id = ? AND status = 'match'");
  let n = 0;
  for (const id of [...plan.jobIds, ...plan.alreadyThere]) n += Number(upd.run(new Date().toISOString(), id).changes);
  return n;
}

export const sheetCompanies = (rows: string[][]) =>
  rows.filter((r) => (r[COL.company] ?? '').trim()).map((r) => ({ company: r[COL.company]!, tier: r[COL.tier] ?? '' }));
