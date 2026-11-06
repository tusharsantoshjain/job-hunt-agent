import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { workdayParts, type AtsBoard } from './boards.ts';
import { ENGINEERING, TOO_JUNIOR, TOO_SENIOR } from './gate.ts';
import { homeCountry } from './names.ts';

// Greenhouse, Lever and Workday boards (src/boards.ts) read through their public APIs.
// The APIs are blocked for the shell, so each board gets a script the nightly skill runs in the built-in browser.
// The script only does a coarse cut (title, place, age, already seen) to keep its output small; the gate re-checks everything.

const PER_BOARD = 5; // new postings per board per night; the rest come the next night
const JD_MAX = 3500;

/** The page the browser opens before running the script, so the script's API calls are same-origin. */
export function boardPage(b: AtsBoard): string {
  if (b.ats === 'greenhouse') return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(b.board)}/jobs`;
  if (b.ats === 'lever') return `https://api.lever.co/v0/postings/${encodeURIComponent(b.board)}?mode=json&limit=1`;
  return b.board;
}

/** Browser script for one board. It resolves to a JSON array of postings for `bin/jha ingest`. */
export function boardScript(cfg: Config, b: AtsBoard, known: string[], now = new Date()): string {
  const params = {
    ...b,
    ...(b.ats === 'workday' ? workdayParts(b.board) : {}),
    places: [...cfg.search.cities, ...Object.keys(cfg.search.city_aliases)].map((c) => c.toLowerCase()),
    home: homeCountry(cfg).toLowerCase(),
    remote: cfg.search.include_remote,
    maxAgeDays: cfg.filters.max_age_days,
    now: now.getTime(),
    known,
    // Workday ranks a whole company worldwide; naming the place in the search text keeps results local.
    searches: cfg.search.queries.flatMap((q) =>
      [...cfg.search.cities, ...(cfg.search.include_remote ? ['remote'] : [])].map((place) => `${q} ${place}`),
    ),
    senior: TOO_SENIOR.source,
    junior: TOO_JUNIOR.source,
    eng: ENGINEERING.source,
    perBoard: PER_BOARD,
    jdMax: JD_MAX,
  };
  return `(async () => {
const P = ${JSON.stringify(params)};
const rx = (s) => new RegExp(s, 'i'), senior = rx(P.senior), junior = rx(P.junior), eng = rx(P.eng);
const decode = (s) => new DOMParser().parseFromString(s, 'text/html').documentElement.textContent || '';
const toText = (html) => decode((html || '').replace(/<(br|\\/p|\\/li|\\/h\\d|\\/div|\\/ul)[^>]*>/gi, '\\n')).replace(/\\n\\s*\\n+/g, '\\n\\n').trim().slice(0, P.jdMax);
// Same rule as gate.ts remoteAbroad: remote counts only when the location names nowhere else, or names home.
const placeOk = (l) => { l = (l || '').toLowerCase(); if (P.places.some((c) => l.includes(c))) return true; const rest = l.replace(/\\bremote\\b/g, ' ').replace(/[^a-z]+/g, ' ').trim(); return P.remote && /\\bremote\\b/.test(l) && (rest === '' || rest.includes(P.home)); };
const wanted = (t, l, ageDays, url) => eng.test(t) && !senior.test(t) && !junior.test(t) && placeOk(l) && !(ageDays > P.maxAgeDays) && !P.known.includes(url);
const age = (iso) => (iso ? (P.now - Date.parse(iso)) / 864e5 : null);
const json = async (url, init) => { const r = await fetch(url, init); if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); };
const out = [];
const add = (p) => { if (out.length < P.perBoard) out.push({ source: P.ats, company: P.company, salaryText: null, remote: /\\bremote\\b/i.test(p.location), ...p }); };
if (P.ats === 'greenhouse') {
  const r = await json('https://boards-api.greenhouse.io/v1/boards/' + encodeURIComponent(P.board) + '/jobs?content=true');
  for (const j of r.jobs || []) {
    const url = 'https://boards.greenhouse.io/' + P.board + '/jobs/' + j.id, loc = (j.location && j.location.name) || '', posted = j.first_published || j.updated_at;
    if (wanted(j.title, loc, age(posted), url)) add({ url, title: j.title, location: loc, postedAt: posted ? posted.slice(0, 10) : null, jdText: toText(decode(j.content || '')) });
  }
} else if (P.ats === 'lever') {
  const r = await json('https://api.lever.co/v0/postings/' + encodeURIComponent(P.board) + '?mode=json');
  for (const j of r || []) {
    const c = j.categories || {}, loc = [...new Set([c.location, ...(c.allLocations || [])].filter(Boolean))].join(', ') + (j.workplaceType === 'remote' ? ', Remote' : ''), posted = j.createdAt ? new Date(j.createdAt).toISOString() : null;
    if (!wanted(j.text, loc, age(posted), j.hostedUrl)) continue;
    const jd = [j.descriptionPlain, ...(j.lists || []).map((l) => l.text + '\\n' + toText(l.content)), j.additionalPlain].filter(Boolean).join('\\n\\n').slice(0, P.jdMax);
    const s = j.salaryRange;
    add({ url: j.hostedUrl, title: j.text, location: loc, postedAt: posted && posted.slice(0, 10), jdText: jd, salaryText: s ? s.min + '-' + s.max + ' ' + s.currency + ' ' + (s.interval || '') : null });
  }
} else {
  const api = 'https://' + P.host + '/wday/cxs/' + P.tenant + '/' + P.site, seen = new Set(), list = [];
  const days = (t) => { t = (t || '').toLowerCase(); if (/today/.test(t)) return 0; if (/yesterday/.test(t)) return 1; const m = t.match(/(\\d+)(\\+?)\\s*days?/); return m ? +m[1] + (m[2] ? 1 : 0) : null; };
  const link = (j) => 'https://' + P.host + '/' + P.site + j.externalPath;
  // Six requests at a time, one page per search: the browser tool stops a script after 45 seconds.
  const inChunks = async (items, fn) => { const res = []; for (let i = 0; i < items.length; i += 6) res.push(...await Promise.all(items.slice(i, i + 6).map(fn))); return res; };
  const pages = await inChunks(P.searches, (q) => json(api + '/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: q }) }));
  for (const r of pages) for (const j of r.jobPostings || []) if (!seen.has(j.externalPath)) { seen.add(j.externalPath); list.push(j); }
  // "2 Locations" says nothing about the place: decide on the details instead.
  const picks = list.filter((j) => wanted(j.title, /^\\d+ locations?$/i.test(j.locationsText || '') ? P.places[0] : j.locationsText, days(j.postedOn), link(j)));
  for (const { j, d } of await inChunks(picks.slice(0, 2 * P.perBoard), async (j) => ({ j, d: (await json(api + j.externalPath)).jobPostingInfo || {} }))) {
    const all = [d.location, ...(d.additionalLocations || [])].filter(Boolean).join(', ') + (/remote/i.test(d.remoteType || '') ? ', Remote' : '');
    if (placeOk(all)) add({ url: link(j), title: d.title || j.title, location: all, postedAt: d.startDate || null, jdText: toText(d.jobDescription) });
  }
}
return JSON.stringify(out);
})()`;
}

/** Tonight's board list: the page to open and the script to run, with jobs already stored left out. */
export function atsPlan(cfg: Config, db: DatabaseSync, now = new Date()) {
  // shortcut: every stored URL of the board goes into its script; prune by age if a board ever holds thousands.
  const urlsOf = db.prepare('SELECT url FROM jobs WHERE source = ? AND url LIKE ?');
  return (cfg.search.ats_boards ?? []).map((b) => {
    const urlPart = b.ats === 'workday' ? (workdayParts(b.board)?.host ?? b.board) : `/${b.board}/`;
    const known = (urlsOf.all(b.ats, `%${urlPart}%`) as { url: string }[]).map((r) => r.url);
    return { company: b.company, ats: b.ats, page: boardPage(b), script: boardScript(cfg, b, known, now) };
  });
}
