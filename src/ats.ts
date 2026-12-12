import type { DatabaseSync } from 'node:sqlite';
import { workdayParts, type AtsBoard } from './boards.ts';
import type { Config } from './config.ts';
import { ENGINEERING, TOO_JUNIOR, TOO_SENIOR } from './gate.ts';
import { homeCountry } from './names.ts';

// Greenhouse, Lever and Workday boards, read through their public APIs. The shell cannot reach those APIs, so each
// board gets a script that the nightly skill runs in the built-in browser on the board's own page. The script only
// makes a coarse cut (title, place, age, already stored) to keep its output small; ingest and the gate re-check it all.

const PER_BOARD = 5; // new postings per board per night; the rest come the next night
const JD_MAX = 3500;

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
  known: string[]; // URLs already stored
  searches: string[]; // Workday search texts
  senior: string; // regex sources from gate.ts
  junior: string;
  engineering: string;
  perBoard: number;
  jdMax: number;
}

/** The page the browser opens before running the script, so the script's API calls are same-origin. */
function boardPage(board: AtsBoard): string {
  const token = encodeURIComponent(board.board);
  if (board.ats === 'greenhouse') return `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`;
  if (board.ats === 'lever') return `https://api.lever.co/v0/postings/${token}?mode=json&limit=1`;
  return board.board;
}

/**
 * Runs in the browser, not in Node: boardScript sends its source text, so it may only use its own parameter and browser
 * built-ins (fetch, DOMParser). Resolves to a JSON string holding the postings for `bin/jha ingest`.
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
  const wanted = (title: string, location: string | undefined, ageDays: number | null, url: string) =>
    titleOk(title) &&
    placeOk(location) &&
    !(ageDays !== null && ageDays > params.maxAgeDays) &&
    !params.known.includes(url);
  const daysSince = (iso: string | null) => (iso ? (params.now - Date.parse(iso)) / DAY_MS : null);

  const getJson = async (url: string, init?: RequestInit): Promise<any> => {
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`${url} ${response.status}`);
    return response.json();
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
      if (!wanted(job.title, location, daysSince(posted), url)) continue;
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
      if (!wanted(job.text, location, daysSince(posted), job.hostedUrl)) continue;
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
    // Six requests at a time: the browser tool stops a script after 45 seconds.
    const inChunks = async <T, R>(items: T[], fn: (item: T) => Promise<R>) => {
      const results: R[] = [];
      for (let i = 0; i < items.length; i += 6) results.push(...(await Promise.all(items.slice(i, i + 6).map(fn))));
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
      wanted(job.title, listedPlace(job), postedDaysAgo(job.postedOn), link(job)),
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

/** The browser script for one board: readBoard's source, called with this board's parameters. */
export function boardScript(cfg: Config, board: AtsBoard, known: string[], now = new Date()): string {
  const searchPlaces = [...cfg.search.cities, ...(cfg.search.include_remote ? ['remote'] : [])];
  const params: ScriptParams = {
    ...board,
    ...(board.ats === 'workday' ? workdayParts(board.board) : {}),
    places: [...cfg.search.cities, ...Object.keys(cfg.search.city_aliases)].map((place) => place.toLowerCase()),
    home: homeCountry(cfg).toLowerCase(),
    remote: cfg.search.include_remote,
    maxAgeDays: cfg.filters.max_age_days,
    now: now.getTime(),
    known,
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

/** Tonight's board list: the page to open and the script to run, with jobs already stored left out. */
export function atsPlan(cfg: Config, db: DatabaseSync, now = new Date()) {
  // shortcut: every stored URL of the board goes into its script; prune by age if a board ever holds thousands.
  const urlsOf = db.prepare('SELECT url FROM jobs WHERE source = ? AND url LIKE ?');
  return (cfg.search.ats_boards ?? []).map((board) => {
    const urlPart = board.ats === 'workday' ? (workdayParts(board.board)?.host ?? board.board) : `/${board.board}/`;
    const known = (urlsOf.all(board.ats, `%${urlPart}%`) as { url: string }[]).map((row) => row.url);
    return {
      company: board.company,
      ats: board.ats,
      page: boardPage(board),
      script: boardScript(cfg, board, known, now),
    };
  });
}
