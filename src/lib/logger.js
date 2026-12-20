// Unified POS diagnostics logger:
//   1. Maintains an in-memory rolling breadcrumb trail (last 25 actions, 0 network cost).
//   2. Forwards log entries to Electron's main.log (surviving Vite's console stripping).
//   3. Uploads errors/warnings (and opted-in diagnostic events) with recent breadcrumbs to
//      Supabase `public.app_logs` so support can diagnose issues by timestamp alone.
import { supabase } from './supabase';
import { getDeviceId, getDeviceName } from './session';
import { createLogBuffer, sanitizeLogValue } from './logBuffer';

const buffer = createLogBuffer({ maxBreadcrumbs: 25, dedupWindowMs: 15000 });

let cachedDeviceId = null;
let cachedAppVersion = null;
let globalHandlersInstalled = false;

async function resolveMeta() {
  if (!cachedDeviceId) {
    try {
      cachedDeviceId = await getDeviceId();
    } catch {
      cachedDeviceId = null;
    }
  }
  if (!cachedAppVersion) {
    try {
      cachedAppVersion = (await window.electronAPI?.getAppVersion?.()) || null;
    } catch {
      cachedAppVersion = null;
    }
  }
  return {
    device_id: cachedDeviceId,
    device_name: getDeviceName(),
    app_version: cachedAppVersion,
  };
}

export function addBreadcrumb(scope, message, data) {
  return buffer.addBreadcrumb(scope, message, data);
}

export async function logEvent(
  level,
  scope,
  message,
  context = {},
  { cloud = level === 'error' || level === 'warn', includeBreadcrumbs = true } = {}
) {
  const safeLevel = level === 'error' || level === 'warn' ? level : 'info';
  const safeScope = String(scope || 'app');
  const safeMessage = String(message || 'Unknown event').slice(0, 500);

  const sanitizedContext = sanitizeLogValue(context || {});
  const fullContext = includeBreadcrumbs
    ? { ...sanitizedContext, breadcrumbs: buffer.getBreadcrumbs(15) }
    : sanitizedContext;

  // Always write locally to Electron's main.log when available
  try {
    window.electronAPI?.writeLog?.(safeLevel, safeScope, safeMessage, fullContext);
  } catch {
    // Ignore IPC write errors
  }

  if (!cloud) return;
  if (!buffer.shouldSendCloud(safeLevel, safeScope, safeMessage)) return;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;

    const meta = await resolveMeta();
    await supabase.from('app_logs').insert({
      ...meta,
      level: safeLevel,
      scope: safeScope,
      message: safeMessage,
      context: fullContext,
    });
  } catch {
    // Never let logging failures disrupt POS operations
  }
}

export const logError = (scope, message, context, opts) => logEvent('error', scope, message, context, opts);
export const logWarn = (scope, message, context, opts) => logEvent('warn', scope, message, context, opts);
export const logInfo = (scope, message, context, opts) => logEvent('info', scope, message, context, { cloud: false, ...opts });

export function initGlobalErrorLogging() {
  if (globalHandlersInstalled || typeof window === 'undefined') return;
  globalHandlersInstalled = true;

  window.addEventListener('error', (event) => {
    const msg = event?.message || 'Uncaught window error';
    logError('crash', msg, {
      filename: event?.filename,
      lineno: event?.lineno,
      colno: event?.colno,
      error: event?.error,
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    const msg = reason?.message || (typeof reason === 'string' ? reason : 'Unhandled promise rejection');
    logError('crash', msg, { reason });
  });
}
