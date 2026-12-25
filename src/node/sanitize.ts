const SAFE_TOKEN_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/i;
const SAFE_VERSION_PATTERN = /^v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]{1,32})?$/i;

export function sanitizeToken(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!SAFE_TOKEN_PATTERN.test(normalized)) {
    return undefined;
  }
  return normalized;
}

export function sanitizeVersion(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!SAFE_VERSION_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
