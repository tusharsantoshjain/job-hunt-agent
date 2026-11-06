import type { Hit, RawPosting } from './ingest.ts';

// Indeed connector results, saved verbatim by the scout (raw markdown, or the {"result": "..."} wrapper).
const unwrap = (raw: string): string => {
  try {
    const j = JSON.parse(raw);
    return typeof j?.result === 'string' ? j.result : raw;
  } catch {
    return raw;
  }
};
const field = (block: string, name: string) =>
  block.match(new RegExp(`\\*\\*${name}:\\*\\*\\s*(.*)`))?.[1]?.trim() ?? '';
const nullIfBlank = (v: string) => (!v || /^(n\/a|none|null)$/i.test(v) ? null : v);

/** search_jobs output -> hits. */
export function parseIndeedSearch(raw: string): Hit[] {
  return unwrap(raw)
    .split(/\*\*Job Title:\*\*/)
    .slice(1)
    .map((b) => {
      const block = `**Job Title:**${b}`;
      return {
        source: 'indeed',
        title: field(block, 'Job Title'),
        externalId: field(block, 'Job Id'),
        company: field(block, 'Company'),
        location: field(block, 'Location'),
        postedAt: field(block, 'Posted on') || null,
        url: field(block, 'View Job URL'),
      };
    })
    .filter((h) => h.title && h.url && h.company);
}

/** get_job_details output -> posting. The description is everything after the Compensation line. */
export function parseIndeedDetails(raw: string): RawPosting | null {
  const md = unwrap(raw);
  const title = md.match(/^\s*###\s*(.+)$/m)?.[1]?.trim() ?? '';
  const url = field(md, 'View Job URL');
  const comp = md.match(/\*\*Compensation:\*\*[^\n]*\n([\s\S]*)$/);
  if (!title || !url || !comp) return null;
  const jd = comp[1]!.trim();
  return {
    source: 'indeed',
    title,
    url,
    externalId: field(md, 'Job Id') || null,
    company: field(md, 'Company'),
    location: field(md, 'Location'),
    postedAt: field(md, 'Posted on') || null,
    salaryText: nullIfBlank(field(md, 'Compensation')),
    jdText: jd,
    remote: /\bremote\b/i.test(field(md, 'Location')),
  };
}
