import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';

/** Newest note in the configured vault folders vs the profile: mtimes only, the vault is not read. */
export function profileStale(cfg: Config): boolean {
  if (!existsSync(cfg.profile_path)) return true;
  const profileTime = statSync(cfg.profile_path).mtimeMs;
  const hasNewerNote = (dir: string): boolean => {
    if (!existsSync(dir)) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const entryPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (hasNewerNote(entryPath)) return true;
      } else if (entry.name.endsWith('.md') && statSync(entryPath).mtimeMs > profileTime) return true;
    }
    return false;
  };
  return cfg.vault.folders.some((folder) => hasNewerNote(join(cfg.vault.root, folder)));
}

/** Setup problems that would make a run fail or mislead; empty when ready. */
export function doctorIssues(cfg: Config): string[] {
  const issues = [
    !existsSync(cfg.profile_path) && `missing ${cfg.profile_path}: run /job-hunt-agent:profile`,
    existsSync(cfg.profile_path) && profileStale(cfg) && 'career profile is older than vault notes',
    cfg.sheet.spreadsheet_id === 'your-sheet-id' && 'sheet.spreadsheet_id is still the example value',
    Number(process.versions.node.split('.')[0]) < 22 && `node ${process.versions.node} is too old (need 22.18+)`,
  ];
  return issues.filter((issue): issue is string => typeof issue === 'string');
}
