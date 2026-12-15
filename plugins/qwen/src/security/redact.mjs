// @ts-check
// Every string that may reach a log, job record, error message or stdout goes
// through redact(). Known secrets are registered at runtime; well-known token
// shapes are masked as a second line of defence.

const secrets = new Set();

export function registerSecret(value) {
  if (typeof value === "string" && value.length >= 4) secrets.add(value);
}

export function clearSecrets() {
  secrets.clear();
}

const MASK = "[REDACTED]";
const SECRET_KEY_RE = /^(authorization|x-api-key|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|QWEN_GATEWAY_API_KEY)$/i;

// Separators may carry (escaped) JSON quotes. Values never match quotes or
// backslashes, so masking JSON text keeps it parseable.
/** @type {Array<[RegExp, string]>} */
const PATTERNS = [
  [/(authorization\\*["']?\s*[:=]\s*\\*["']?(?:(?:bearer|basic|digest|token)\s+)?)[^\s"',\\]+/gi, `$1${MASK}`],
  [/(x-api-key\\*["']?\s*[:=]\s*\\*["']?)[^\s"',\\]+/gi, `$1${MASK}`],
  [/((?:ANTHROPIC_(?:AUTH_TOKEN|API_KEY)|QWEN_GATEWAY_API_KEY)\\*["']?\s*[:=]\s*\\*["']?)[^\s"',\\]+/g, `$1${MASK}`],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
  [/(https?:\/\/)[^\s/@:"'\\]+:[^\s/@"'\\]+@/gi, `$1${MASK}@`],
];

function redactString(input) {
  let out = input;
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join(MASK);
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/**
 * Objects are walked structurally, never via their serialised text.
 * @param {any} input
 * @returns {any}
 */
export function redact(input) {
  if (typeof input === "string") return redactString(input);
  if (Array.isArray(input)) return input.map(redact);
  if (input && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" && SECRET_KEY_RE.test(k) ? MASK : redact(v)]));
  }
  return input;
}
