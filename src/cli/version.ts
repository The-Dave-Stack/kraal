import { readFileSync } from 'node:fs';

interface PackageJson {
  version?: unknown;
}

let cachedVersion: string | undefined;

export function getPackageVersion(): string {
  if (cachedVersion !== undefined) {
    return cachedVersion;
  }

  const pkgUrl = new URL('../../package.json', import.meta.url);
  const raw = readFileSync(pkgUrl, 'utf8');
  const parsed = JSON.parse(raw) as PackageJson;

  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('package.json is missing a valid "version" string.');
  }

  cachedVersion = parsed.version;
  return cachedVersion;
}
