import type { DatabaseSync } from 'node:sqlite';
import { DAY_MS, type Config } from './config.ts';
import { getCompany, type CompanyRow, type JobRow } from './db.ts';
import { salaryMaxLpa, SALARY_NOT_FOUND, SHORT_JD } from './gate.ts';
import { pendingMatches, type FitResult } from './fit.ts';
import { companyType, manualPayLpa, TYPE_TIER } from './companies.ts';
import { companyKey, homeCountry } from './names.ts';
import { scrub } from './scrub.ts';
import type { Referral } from './tracker.ts';

// Columns of the pipeline tab (sheet.tab), A..L. Stage and Source values must exist in the tab's dropdowns.
const COL = {
  company: 0,
  tier: 1,
  role: 2,
  location: 3,
  source: 4,
  stage: 7,
  nextAction: 8,
  notes: 10,
  payBand: 11,
} as const;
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
  cutshort: 'Cutshort',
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
/** Stage of a job the run writes: I move it to "To apply" or delete the row. */
export const REVIEW_STAGE = 'To review';
/** Next action on a row the run writes, due the day after the run. */
export const REVIEW_ACTION = 'Review; ask for a referral';
/** A date the way the Sheet writes them, e.g. "17 Dec 2026", in the configured timezone. */
export const sheetDate = (cfg: Pick<Config, 'timezone'>, date: Date) =>
  new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: cfg.timezone }).format(
    date,
  );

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

const escapeQuotes = (text: string) => text.replace(/"/g, '""');
const hyperlink = (url: string, label: string) => `=HYPERLINK("${escapeQuotes(url)}","${escapeQuotes(label)}")`;
/** The tab name as a range prefix, quoted for Sheets. */
const quotedTab = (cfg: Config) => `'${cfg.sheet.tab.replace(/'/g, "''")}'`;
/** Scraped text goes in with USER_ENTERED; a leading = + - @ would run as a formula, so it is written as plain text. */
export const plain = (text: string) => (/^[=+\-@]/.test(text) ? `'${text}` : text);
export const roleCell = (job: Pick<JobRow, 'url' | 'title'>) => hyperlink(job.url, job.title);
/** Every Role cell must link somewhere I can apply; a job without a usable URL never reaches the Sheet. */
const hasLink = (url: string | null | undefined) => /^https?:\/\/\S+$/.test(url ?? '');
/** Label of the company-wide search link put in Role cells that have no specific posting yet. */
export const FIND_ROLES = 'Find open roles (LinkedIn)';
/** LinkedIn guest search for one company's entry and associate roles in my country, last 30 days. */
export const companyJobsUrl = (cfg: Pick<Config, 'search'>, company: string) =>
  `https://www.linkedin.com/jobs/search?keywords=${encodeURIComponent(`${company} software engineer`)}&location=${encodeURIComponent(homeCountry(cfg))}&f_E=2%2C3&f_TPR=r2592000`;
/** A Role cell is free for a new job when it is empty or holds only the company-wide search link. */
const openSlot = (row: string[]) => {
  const role = (row[COL.role] ?? '').trim();
  return !role || role === FIND_ROLES;
};

function notesFor(cfg: Config, job: JobRow, contacts: Referral[]): string {
  const fit = job.fit_json ? (JSON.parse(job.fit_json) as FitResult) : null;
  const flags = JSON.parse(job.flags) as string[];
  const parts = [
    `Job id ${job.id}.`,
    fit ? `Fit ${job.fit_score}.` : '',
    fit?.gaps.length ? `Gaps: ${fit.gaps.join('; ')}.` : '',
    fit?.leadWith?.length ? `Lead with: ${fit.leadWith.join('; ')}.` : '',
    contacts.length
      ? `Referral: ${contacts.map((contact) => `${contact.name} (${contact.how || 'contact'})`).join(', ')}.`
      : '',
    flags.includes(SALARY_NOT_FOUND) || flags.includes('salary unverified') ? 'Salary not found.' : '',
    flags.includes(SHORT_JD) ? 'Only part of the JD was read: check the posting.' : '',
    job.posted_at ? `Posted ${job.posted_at}.` : '',
  ];
  return scrub(cfg, parts.filter(Boolean).join(' '));
}

/** Column L, Pay band: the pay evidence the gate used, so the number is at hand before a recruiter asks. */
export function payBand(cfg: Config, job: Pick<JobRow, 'salary_text'>, company: CompanyRow | undefined): string {
  const note = company ? manualPayLpa(cfg, company.name) : null;
  if (note !== null) return `${note} LPA at 2 years (my note)`;
  if (salaryMaxLpa(job.salary_text) !== null) return `${job.salary_text} (posted)`;
  if (company?.sde_salary_high != null) {
    const site = company.sde_salary_source
      ? new URL(company.sde_salary_source).hostname.replace(/^www\./, '')
      : 'lookup';
    return `${company.sde_salary_low}-${company.sde_salary_high} LPA for 1-3 years (${site})`;
  }
  return 'not found';
}

/**
 * Plans writes for tonight's matches (best first, at most fit.max_matches_per_night) against a snapshot of the tab
 * (rows from first_data_row, columns A..L), each with Stage "To review".
 * A company row with an empty Role, or only the company-wide search link, is filled in place; its Stage becomes
 * "To review" only while it is blank or "To apply" (a placeholder I have not acted on). Otherwise a new row goes after
 * the last one. Jobs without a usable URL are left out (noLink) and stay matches.
 * Pure apart from reading jobs: the skill applies the ops, then `sheet-ack` marks the jobs synced.
 */
export function planSheet(
  cfg: Config,
  db: DatabaseSync,
  rows: string[][],
  now = new Date(),
  referrals: Referral[] = [],
): SheetPlan {
  const tab = quotedTab(cfg);
  const firstRow = cfg.sheet.first_data_row;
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
  const actionDate = sheetDate(cfg, new Date(now.getTime() + DAY_MS));
  const usedRows = new Set<number>();
  const keyOf = (row: string[]) => companyKey(cfg, row[COL.company] ?? '');
  let nextRow = firstRow + rows.length;
  for (const job of pendingMatches(cfg, db)) {
    if (!hasLink(job.url)) {
      plan.noLink.push(job.id);
      continue;
    }
    const jobCompanyKey = companyKey(cfg, job.company);
    const title = job.title.trim().toLowerCase();
    if (rows.some((row) => keyOf(row) === jobCompanyKey && (row[COL.role] ?? '').trim().toLowerCase() === title)) {
      plan.alreadyThere.push(job.id);
      continue;
    }
    const contacts = referrals.filter((contact) => companyKey(cfg, contact.company) === jobCompanyKey);
    const notes = notesFor(cfg, job, contacts);
    // A contact at the company turns the next step into asking that person.
    const action = contacts.length ? `Ask ${contacts[0]!.name} for a referral` : REVIEW_ACTION;
    const source = sourceName(job.source);
    if (!plan.sources.includes(source)) plan.sources.push(source);
    const slot = rows.findIndex((row, index) => !usedRows.has(index) && keyOf(row) === jobCompanyKey && openSlot(row));
    const company = getCompany(db, job.company_key);
    if (slot >= 0) {
      usedRows.add(slot);
      const rowNumber = firstRow + slot;
      const oldNotes = rows[slot]![COL.notes]?.trim();
      plan.ops.push({ range: `${tab}!C${rowNumber}`, values: [[roleCell(job)]] });
      plan.ops.push({ range: `${tab}!E${rowNumber}`, values: [[source]] });
      if (['', 'To apply'].includes((rows[slot]![COL.stage] ?? '').trim()))
        plan.ops.push({ range: `${tab}!H${rowNumber}`, values: [[REVIEW_STAGE]] });
      if (!(rows[slot]![COL.nextAction] ?? '').trim())
        plan.ops.push({ range: `${tab}!I${rowNumber}:J${rowNumber}`, values: [[plain(action), actionDate]] });
      const separator = oldNotes && !/[.!?]$/.test(oldNotes) ? '. ' : ' ';
      const mergedNotes = oldNotes ? `${oldNotes}${separator}${notes}` : notes;
      plan.ops.push({ range: `${tab}!K${rowNumber}`, values: [[plain(mergedNotes)]] });
      if (!(rows[slot]![COL.payBand] ?? '').trim())
        plan.ops.push({ range: `${tab}!L${rowNumber}`, values: [[plain(payBand(cfg, job, company))]] });
    } else {
      const type = company ? companyType(cfg, company) : null;
      const tier = company?.tier ?? (type ? TYPE_TIER[type] : undefined) ?? '';
      plan.ops.push({
        range: `${tab}!A${nextRow}:L${nextRow}`,
        values: [
          [
            plain(job.company),
            plain(tier),
            roleCell(job),
            plain(job.location),
            source,
            '',
            '',
            REVIEW_STAGE,
            plain(action),
            actionDate,
            plain(notes),
            plain(payBand(cfg, job, company)),
          ],
        ],
      });
      nextRow++;
    }
    plan.jobIds.push(job.id);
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
    .filter((cell) => cell.company.trim() && !hasLink(cell.link))
    .map((cell) => ({
      range: `${tab}!C${cell.row}`,
      values: [[hyperlink(companyJobsUrl(cfg, cell.company.trim()), cell.role.trim() || FIND_ROLES)]],
    }));
}

/** Marks the plan's jobs synced once the skill has written them; returns how many changed. */
export function ackSheet(db: DatabaseSync, plan: Pick<SheetPlan, 'jobIds' | 'alreadyThere'>, now = new Date()): number {
  const markSynced = db.prepare("UPDATE jobs SET status = 'synced', updated_at = ? WHERE id = ? AND status = 'match'");
  let synced = 0;
  for (const id of [...plan.jobIds, ...plan.alreadyThere])
    synced += Number(markSynced.run(now.toISOString(), id).changes);
  return synced;
}

export const sheetCompanies = (rows: string[][]) =>
  rows
    .filter((row) => (row[COL.company] ?? '').trim())
    .map((row) => ({ company: row[COL.company]!, tier: row[COL.tier] ?? '' }));
