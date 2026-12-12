// Company job boards read through their public APIs. No imports: config validation uses this too.

export const ATS_KINDS = ['greenhouse', 'lever', 'workday'] as const;
export type AtsKind = (typeof ATS_KINDS)[number];
/** `board` is the Greenhouse or Lever board token, or the Workday careers URL. */
export interface AtsBoard {
  company: string;
  ats: AtsKind;
  board: string;
}

/** Workday careers URL -> its host, tenant and site, e.g. https://acme.wd5.myworkdayjobs.com/en-US/AcmeCareers. */
export function workdayParts(url: string): { host: string; tenant: string; site: string } | null {
  const match = url.match(
    /^https:\/\/(([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com)\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)\/?$/,
  );
  return match ? { host: match[1]!, tenant: match[2]!, site: match[3]! } : null;
}

/** Why a configured board is unusable, or null. */
export function boardProblem(board: Partial<AtsBoard> | null | undefined): string | null {
  if (typeof board?.company !== 'string' || !board.company.trim()) return 'needs a company';
  if (!ATS_KINDS.includes(board.ats as AtsKind)) return `ats must be one of ${ATS_KINDS.join(', ')}`;
  if (board.ats === 'workday')
    return workdayParts(board.board ?? '')
      ? null
      : 'board must be a Workday careers URL like https://acme.wd5.myworkdayjobs.com/AcmeCareers';
  return /^[A-Za-z0-9_-]+$/.test(board.board ?? '') ? null : 'board must be the board token from the job board URL';
}
