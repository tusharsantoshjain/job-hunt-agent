import type { Config } from './config.ts';

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces employer-internal terms (config.redact_terms) before text reaches the report, the Sheet or logs. */
export function scrub(cfg: Pick<Config, 'redact_terms'>, text: string): string {
  const terms = cfg.redact_terms.filter((term) => term.trim());
  if (!terms.length || !text) return text;
  // A term ending in "-" (like "TICKET-") also swallows the id after it.
  const pattern = new RegExp(
    terms.map((term) => (term.endsWith('-') ? `${escapeRegex(term)}\\w*` : `\\b${escapeRegex(term)}\\b`)).join('|'),
    'gi',
  );
  return text.replace(pattern, '[internal]');
}
