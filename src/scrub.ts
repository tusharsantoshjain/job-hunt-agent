import type { Config } from './config.ts';

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces employer-internal terms (config.redact_terms) before text reaches the report, the Sheet or logs. */
export function scrub(cfg: Pick<Config, 'redact_terms'>, text: string): string {
  const terms = cfg.redact_terms.filter((t) => t.trim());
  if (!terms.length || !text) return text;
  // A term ending in "-" (like "TICKET-") also swallows the id after it.
  const re = new RegExp(terms.map((t) => (t.endsWith('-') ? `${esc(t)}\\w*` : `\\b${esc(t)}\\b`)).join('|'), 'gi');
  return text.replace(re, '[internal]');
}
