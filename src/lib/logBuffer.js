// Pure helpers for sanitizing diagnostic payloads, keeping a rolling breadcrumb trail,
// and rate-limiting duplicate cloud error uploads so a tight loop cannot spam Supabase.

const SENSITIVE_KEY_RE = /^(password|token|access_token|refresh_token|api_?key|secret|authorization|mobile_?no|phone|customer_?name|email)$/i;

/** Sanitize a value for safe, bounded JSONB storage (redacts PII/secrets, caps depth/length). */
export function sanitizeLogValue(value, depth = 0) {
  if (value == null) return value;
  if (depth > 4) return '[Truncated]';

  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: String(value.message || '').slice(0, 500),
      stack: value.stack ? String(value.stack).slice(0, 1500) : undefined,
    };
  }

  if (typeof value === 'string') {
    return value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return Number.isNaN(value) ? null : value;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 25).map(item => sanitizeLogValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }

  return String(value).slice(0, 200);
}

/** Creates an in-memory rolling breadcrumb buffer and duplicate-event guard. */
export function createLogBuffer({ maxBreadcrumbs = 25, dedupWindowMs = 15000 } = {}) {
  const breadcrumbs = [];
  const recentSent = new Map();

  function addBreadcrumb(scope, message, data) {
    const entry = {
      t: new Date().toISOString(),
      scope: String(scope || 'app'),
      message: String(message || '').slice(0, 300),
    };
    if (data && typeof data === 'object' && Object.keys(data).length > 0) {
      entry.data = sanitizeLogValue(data);
    }
    breadcrumbs.push(entry);
    if (breadcrumbs.length > maxBreadcrumbs) {
      breadcrumbs.splice(0, breadcrumbs.length - maxBreadcrumbs);
    }
    return entry;
  }

  function getBreadcrumbs(limit = maxBreadcrumbs) {
    return breadcrumbs.slice(-limit);
  }

  function shouldSendCloud(level, scope, message, now = Date.now()) {
    const sig = `${level}:${scope}:${message}`;
    const last = recentSent.get(sig);
    if (last != null && now - last < dedupWindowMs) {
      return false;
    }
    recentSent.set(sig, now);
    if (recentSent.size > 100) {
      const oldestKey = recentSent.keys().next().value;
      if (oldestKey !== undefined) recentSent.delete(oldestKey);
    }
    return true;
  }

  return { addBreadcrumb, getBreadcrumbs, shouldSendCloud };
}
