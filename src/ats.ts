import { workdayParts, type AtsBoard } from './boards.ts';
import type { Config } from './config.ts';
import { ENGINEERING, TOO_JUNIOR, TOO_SENIOR } from './gate.ts';
import { homeCountry } from './names.ts';

// Greenhouse, Lever and Workday boards, read through their public APIs by `bin/jha boards` on my Mac (launchd,
// bin/boards-schedule): the Cowork shells cannot reach those APIs, the Mac's own network can, and no page text passes
// through the model. The script makes a coarse cut (title, place, age); ingest dedupes and the gate re-checks it all.

const PER_BOARD = 50;
const JD_MAX = 6000; // what the fit judge reads (fit.ts)
const BOARD_TIMEOUT_MS = 90_000;

/** Everything the browser script needs, passed in as JSON. */
interface ScriptParams extends AtsBoard {
  host?: string; // Workday only
  tenant?: string;
  site?: string;
  places: string[]; // lowercase cities and aliases
  home: string; // lowercase home country name
  remote: boolean;
  maxAgeDays: number;
  now: number;
  searches: string[]; // Workday search texts
  senior: string; // regex sources from gate.ts
  junior: string;
  engineering: string;
  perBoard: number;
  jdMax: number;
}

/**
 * Self-contained (boardScript sends its source text), so it may only use its own parameter and built-ins: fetch, and
 * DOMParser (readBoards gives Node one). Resolves to a JSON string holding the postings for `bin/jha ingest`.
 */
async function readBoard(params: ScriptParams): Promise<string> {
  const DAY_MS = 86_400_000; // same as config.ts's DAY_MS: this function cannot import
  const senior = new RegExp(params.senior, 'i');
  const junior = new RegExp(params.junior, 'i');
  const engineering = new RegExp(params.engineering, 'i');

  const decode = (s: string) => new DOMParser().parseFromString(s, 'text/html').documentElement.textContent ?? '';
  const toText = (html: string | undefined) =>
    decode((html ?? '').replace(/<(br|\/p|\/li|\/h\d|\/div|\/ul)[^>]*>/gi, '\n'))
      .replace(/\n\s*\n+/g, '\n\n')
      .trim()
      .slice(0, params.jdMax);

  // Same rule as remoteAbroad in gate.ts: one of my places, or remote that names nowhere else but my country.
  const placeOk = (location: string | undefined) => {
    const lowered = (location ?? '').toLowerCase();
    if (params.places.some((place) => lowered.includes(place))) return true;
    const rest = lowered
      .replace(/\bremote\b/g, ' ')
      .replace(/[^a-z]+/g, ' ')
      .trim();
    return params.remote && /\bremote\b/.test(lowered) && (rest === '' || ` ${rest} `.includes(` ${params.home} `));
  };
  const titleOk = (title: string) => engineering.test(title) && !senior.test(title) && !junior.test(title);
  const wanted = (title: string, location: string | undefined, ageDays: number | null) =>
    titleOk(title) && placeOk(location) && !(ageDays !== null && ageDays > params.maxAgeDays);
  const daysSince = (iso: string | null) => (iso ? (params.now - Date.parse(iso)) / DAY_MS : null);

  // A 429 (Workday throttles bursts) waits Retry-After, or 2, 4 then 6 seconds, and tries again, three times at most.
  const getJson = async (url: string, init?: RequestInit): Promise<any> => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(url, init);
      if (response.status === 429 && attempt <= 3) {
        const after = response.headers?.get('retry-after');
        await new Promise((done) => setTimeout(done, after != null ? Number(after) * 1000 : 2000 * attempt));
        continue;
      }
      if (!response.ok) throw new Error(`${url} ${response.status}`);
      return response.json();
    }
  };

  const out: object[] = [];
  const add = (posting: {
    url: string;
    title: string;
    location: string;
    postedAt: string | null;
    jdText: string;
    salaryText?: string | null;
  }) => {
    if (out.length >= params.perBoard) return;
    out.push({
      source: params.ats,
      company: params.company,
      salaryText: null,
      remote: /\bremote\b/i.test(posting.location),
      ...posting,
    });
  };

  if (params.ats === 'greenhouse') {
    const board = await getJson(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(params.board)}/jobs?content=true`,
    );
    for (const job of board.jobs ?? []) {
      const url = `https://boards.greenhouse.io/${params.board}/jobs/${job.id}`;
      const location = job.location?.name ?? '';
      const posted = job.first_published ?? job.updated_at ?? null;
      if (!wanted(job.title, location, daysSince(posted))) continue;
      // Greenhouse escapes its HTML once more, so it is decoded before turning it into text.
      add({
        url,
        title: job.title,
        location,
        postedAt: posted?.slice(0, 10) ?? null,
        jdText: toText(decode(job.content ?? '')),
      });
    }
  }

  if (params.ats === 'lever') {
    const jobs = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(params.board)}?mode=json`);
    for (const job of jobs ?? []) {
      const categories = job.categories ?? {};
      const places = [...new Set([categories.location, ...(categories.allLocations ?? [])].filter(Boolean))];
      const location = places.join(', ') + (job.workplaceType === 'remote' ? ', Remote' : '');
      const posted = job.createdAt ? new Date(job.createdAt).toISOString() : null;
      if (!wanted(job.text, location, daysSince(posted))) continue;
      const lists = (job.lists ?? []).map((list: any) => `${list.text}\n${toText(list.content)}`);
      const jdText = [job.descriptionPlain, ...lists, job.additionalPlain]
        .filter(Boolean)
        .join('\n\n')
        .slice(0, params.jdMax);
      const pay = job.salaryRange;
      const salaryText = pay ? `${pay.min}-${pay.max} ${pay.currency} ${pay.interval ?? ''}` : null;
      add({
        url: job.hostedUrl,
        title: job.text,
        location,
        postedAt: posted?.slice(0, 10) ?? null,
        jdText,
        salaryText,
      });
    }
  }

  if (params.ats === 'workday') {
    const api = `https://${params.host}/wday/cxs/${params.tenant}/${params.site}`;
    const link = (job: any) => `https://${params.host}/${params.site}${job.externalPath}`;
    const postedDaysAgo = (text: string | undefined) => {
      const lowered = (text ?? '').toLowerCase();
      if (lowered.includes('today')) return 0;
      if (lowered.includes('yesterday')) return 1;
      const match = lowered.match(/(\d+)(\+?)\s*days?/); // "30+ Days Ago" is more than 30
      return match ? Number(match[1]) + (match[2] ? 1 : 0) : null;
    };
    // Three requests at a time: Workday answers bursts with 429.
    const inChunks = async <T, R>(items: T[], fn: (item: T) => Promise<R>) => {
      const results: R[] = [];
      for (let i = 0; i < items.length; i += 3) results.push(...(await Promise.all(items.slice(i, i + 3).map(fn))));
      return results;
    };

    const search = (searchText: string) =>
      getJson(`${api}/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText }),
      });
    const listed = new Map<string, any>();
    for (const page of await inChunks(params.searches, search)) {
      for (const job of page.jobPostings ?? []) listed.set(job.externalPath, job);
    }

    // "2 Locations" names no place, so those are decided on the details instead.
    const listedPlace = (job: any) =>
      /^\d+ locations?$/i.test(job.locationsText ?? '') ? params.places[0] : job.locationsText;
    const picks = [...listed.values()].filter((job) =>
      wanted(job.title, listedPlace(job), postedDaysAgo(job.postedOn)),
    );
    const details = await inChunks(picks.slice(0, 2 * params.perBoard), async (job) => ({
      job,
      info: (await getJson(api + job.externalPath)).jobPostingInfo ?? {},
    }));
    for (const { job, info } of details) {
      const remote = /remote/i.test(info.remoteType ?? '') ? ', Remote' : '';
      const location = [info.location, ...(info.additionalLocations ?? [])].filter(Boolean).join(', ') + remote;
      if (!placeOk(location)) continue;
      add({
        url: link(job),
        title: info.title ?? job.title,
        location,
        postedAt: info.startDate ?? null,
        jdText: toText(info.jobDescription),
      });
    }
  }

  return JSON.stringify(out);
}

/** The script for one board: readBoard's source, called with this board's parameters. */
export function boardScript(cfg: Config, board: AtsBoard, now = new Date()): string {
  const searchPlaces = [...cfg.search.cities, ...(cfg.search.include_remote ? ['remote'] : [])];
  const params: ScriptParams = {
    ...board,
    ...(board.ats === 'workday' ? workdayParts(board.board) : {}),
    places: [...cfg.search.cities, ...Object.keys(cfg.search.city_aliases)].map((place) => place.toLowerCase()),
    home: homeCountry(cfg).toLowerCase(),
    remote: cfg.search.include_remote,
    maxAgeDays: cfg.filters.max_age_days,
    now: now.getTime(),
    // Workday ranks a company's jobs worldwide; naming the place in the search text keeps the results local.
    searches: cfg.search.queries.flatMap((query) => searchPlaces.map((place) => `${query} ${place}`)),
    senior: TOO_SENIOR.source,
    junior: TOO_JUNIOR.source,
    engineering: ENGINEERING.source,
    perBoard: PER_BOARD,
    jdMax: JD_MAX,
  };
  return `(${readBoard.toString()})(${JSON.stringify(params)})`;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** A page's text as the browser's DOMParser gives it: tags dropped, entities decoded once. */
export const htmlText = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) =>
      name[0] === '#'
        ? String.fromCodePoint(Number(name.slice(1).replace(/^x/i, '0x')))
        : (ENTITIES[name.toLowerCase()] ?? entity),
    );

/** Runs every board's script in Node. A board that fails or hangs is reported and skipped; the rest still count. */
export async function readBoards(cfg: Config, now = new Date()) {
  (globalThis as any).DOMParser ??= class {
    parseFromString(html: string) {
      return { documentElement: { textContent: htmlText(html) } };
    }
  };
  const postings: object[] = [];
  const errors: string[] = [];
  for (const board of cfg.search.ats_boards ?? []) {
    try {
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`no answer in ${BOARD_TIMEOUT_MS / 1000}s`)), BOARD_TIMEOUT_MS).unref(),
      );
      postings.push(...JSON.parse(await Promise.race([(0, eval)(boardScript(cfg, board, now)), timeout])));
    } catch (error) {
      errors.push(`${board.company}: ${(error as Error).message}`);
    }
  }
  return { postings, errors };
}
