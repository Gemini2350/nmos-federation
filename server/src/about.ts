import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Which build is running, for the GUI's About page and for a bug report. */
export interface About {
  /** The version in `server/package.json` — the one place it is kept. */
  version: string;
  /** Short git commit the build was made from; null when nobody told the build. */
  commit: string | null;
  /** When the image was built (ISO 8601); null for a checkout run with `npm run dev`. */
  built: string | null;
  /** When this process started (ISO 8601). */
  started: string;
  host: string;
  node: string;
}

const here = dirname(fileURLToPath(import.meta.url));
const started = new Date().toISOString();

/** `src/about.ts` and `dist/about.js` both sit one level below package.json. */
function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The image carries no `.git` (see .dockerignore), so its commit comes in as a build
 * argument. A checkout asks git, and says so when it runs changes that are not committed.
 */
function commit(): string | null {
  const baked = process.env['BUILD_COMMIT']?.trim();
  if (baked) return baked;
  if (process.env['NODE_ENV'] === 'production') return null;
  try {
    const out = execFileSync('git', ['describe', '--always', '--dirty', '--exclude', '*'], { cwd: here, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
    return out.toString().trim() || null;
  } catch {
    return null;
  }
}

function built(): string | null {
  const at = Date.parse(process.env['BUILD_DATE']?.trim() ?? '');
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

// Nothing of this changes while the process runs, and git is not asked per request.
const fixed = { version: packageVersion(), commit: commit(), built: built() };

export const about = (): About => ({ ...fixed, started, host: hostname(), node: process.version });
