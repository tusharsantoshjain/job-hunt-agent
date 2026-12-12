import type { Hit, RawPosting } from './ingest.ts';

// Indeed connector results, saved verbatim by the scout (raw markdown, or the {"result": "..."} wrapper).
const unwrap = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed?.result === 'string' ? parsed.result : raw;
  } catch {
    return raw;
  }
};
const field = (block: string, name: string) =>
  block.match(new RegExp(`\\*\\*${name}:\\*\\*\\s*(.*)`))?.[1]?.trim() ?? '';
const nullIfBlank = (value: string) => (!value || /^(n\/a|none|null)$/i.test(value) ? null : value);

/** search_jobs output -> hits. */
export function parseIndeedSearch(raw: string): Hit[] {
  return unwrap(raw)
    .split(/\*\*Job Title:\*\*/)
    .slice(1)
    .map((chunk) => {
      const block = `**Job Title:**${chunk}`;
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
    .filter((hit) => hit.title && hit.url && hit.company);
}

/** get_job_details output -> posting. The description is everything after the Compensation line. */
export function parseIndeedDetails(raw: string): RawPosting | null {
  const markdown = unwrap(raw);
  const title = markdown.match(/^\s*###\s*(.+)$/m)?.[1]?.trim() ?? '';
  const url = field(markdown, 'View Job URL');
  const compensation = markdown.match(/\*\*Compensation:\*\*[^\n]*\n([\s\S]*)$/);
  if (!title || !url || !compensation) return null;
  const jd = compensation[1]!.trim();
  return {
    source: 'indeed',
    title,
    url,
    externalId: field(markdown, 'Job Id') || null,
    company: field(markdown, 'Company'),
    location: field(markdown, 'Location'),
    postedAt: field(markdown, 'Posted on') || null,
    salaryText: nullIfBlank(field(markdown, 'Compensation')),
    jdText: jd,
    remote: /\bremote\b/i.test(field(markdown, 'Location')),
  };
}
