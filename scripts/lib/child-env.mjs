// Minimal environment allowlists for child processes. Anything not listed here
// (and not passed explicitly as an addition) is dropped, so tokens such as
// GITHUB_TOKEN, NVD_API_KEY and DSH_TOKEN never reach third-party scripts or DSH.

const SAFE_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USER',
  'LOGNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'RUNNER_TEMP',
  'RUNNER_TOOL_CACHE',
  'RUNNER_OS',
  'CI',
  'GITHUB_ACTIONS',
  'OS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'NO_COLOR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'DSH_HOME',
  'DSH_PROFILE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

/**
 * Build an environment containing only non-secret runtime variables plus the
 * caller's explicit additions. `source` defaults to process.env.
 */
export function buildSafeEnv(source = process.env, additions = {}) {
  const env = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = source?.[key];
    if (typeof value === 'string' && value.length > 0) env[key] = value;
  }
  for (const [key, value] of Object.entries(additions || {})) {
    if (value === undefined || value === null || value === '') continue;
    env[key] = String(value);
  }
  return env;
}

// Deliberately narrow patterns: report text often contains prose that merely
// resembles a token prefix, so the audit should not fail on those. Exact secret
// values are also redacted separately when known.
const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/gi,
];

/** Replace all known secret values and token-like patterns in `text`. */
export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    const value = String(secret ?? '');
    if (value.length >= 8) output = output.split(value).join('[REDACTED]');
  }
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, '[REDACTED]');
  return output;
}

/** Token-like strings found in report/log text (deduplicated, first 50). */
export function findTokenLikeStrings(text, limit = 50) {
  const found = new Set();
  const source = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const match of source.matchAll(regex)) {
      const value = match[0];
      if (value.startsWith('-----BEGIN')) {
        found.add('-----BEGIN PRIVATE KEY-----');
      } else if (/^Bearer\s+/i.test(value)) {
        found.add('Bearer <token>');
      } else {
        found.add(value.slice(0, 24));
      }
      if (found.size >= limit) return [...found];
    }
  }
  return [...found];
}
