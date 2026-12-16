// ==============================================================================
// Shared Playwright SSRF & Outbound Request Interception Guard
// (worker/src/security/playwright-guard.ts)
// ==============================================================================

import type { BrowserContext, Page, Route } from 'playwright';
import {
  DnsLookupFn,
  isExplicitLoopbackUrl,
  validateTargetUrl,
  validateTargetUrlWithDns,
} from './ssrf';

export interface PlaywrightSsrfGuardOptions {
  allowLocalhost?: boolean;
  dnsLookup?: DnsLookupFn;
  onBlocked?: (event: { url: string; resourceType: string; reason: string }) => void;
}

const guardedTargets = new WeakSet<object>();

/**
 * Determines whether localhost/loopback targets should be allowed for a test context.
 * Strictly prohibits implicit localhost allowances in production mode.
 */
export function resolveSafeAllowLocalhost(
  explicitAllowLocalhost: boolean | undefined,
  targetUrl?: string
): boolean {
  if (explicitAllowLocalhost) {
    return true;
  }
  if (process.env.NODE_ENV === 'test' && targetUrl && isExplicitLoopbackUrl(targetUrl)) {
    return true;
  }
  return false;
}

/**
 * Validates an outbound Playwright request URL (navigation, redirect, fetch, XHR, subresource).
 */
export async function evaluatePlaywrightRequestUrl(
  rawUrl: string,
  options: PlaywrightSsrfGuardOptions = {}
): Promise<{ allowed: boolean; reason?: string }> {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { allowed: false, reason: 'Empty request URL.' };
  }

  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();

  // Safe browser-internal rendered payload URIs (already created inside sandboxed DOM)
  if (lower === 'about:blank' || lower.startsWith('data:') || lower.startsWith('blob:')) {
    return { allowed: true };
  }

  // Block dangerous local schemes strictly
  if (lower.startsWith('file:') || lower.startsWith('ftp:') || lower.startsWith('chrome:') || lower.startsWith('chrome-extension:')) {
    return { allowed: false, reason: `Prohibited scheme in request URL: ${lower.split(':')[0]}:` };
  }

  // Normalize WebSocket schemes to HTTP(S) for unified host/IP/DNS validation
  let httpNormalizedUrl = trimmed;
  if (lower.startsWith('ws://')) {
    httpNormalizedUrl = `http://${trimmed.slice(5)}`;
  } else if (lower.startsWith('wss://')) {
    httpNormalizedUrl = `https://${trimmed.slice(6)}`;
  }

  const lexical = validateTargetUrl(httpNormalizedUrl, {
    allowLocalhost: options.allowLocalhost,
  });
  if (!lexical.valid) {
    return { allowed: false, reason: lexical.error || 'Blocked by SSRF lexical policy.' };
  }

  const dnsResult = await validateTargetUrlWithDns(httpNormalizedUrl, {
    allowLocalhost: options.allowLocalhost,
    dnsLookup: options.dnsLookup,
  });
  if (!dnsResult.valid) {
    return { allowed: false, reason: dnsResult.error || 'Blocked by SSRF DNS resolution policy.' };
  }

  return { allowed: true };
}

/**
 * Attaches Playwright wildcard route interception to block SSRF across all
 * main-frame navigations, HTTP redirects, XHR/fetch calls, iframes, and subresources.
 * Idempotent per BrowserContext / Page and gracefully no-ops on unit mocks lacking `route`.
 */
export async function attachPlaywrightSsrfGuard(
  target: BrowserContext | Page | null | undefined,
  options: PlaywrightSsrfGuardOptions = {}
): Promise<void> {
  if (!target || typeof (target as any).route !== 'function') {
    return;
  }

  if (guardedTargets.has(target)) {
    return;
  }
  guardedTargets.add(target);

  await (target as any).route('**/*', async (route: Route) => {
    const req = route.request();
    const reqUrl = req.url();
    const resourceType = typeof req.resourceType === 'function' ? req.resourceType() : 'unknown';

    const initialCheck = await evaluatePlaywrightRequestUrl(reqUrl, options);
    if (!initialCheck.allowed) {
      options.onBlocked?.({
        url: reqUrl,
        resourceType,
        reason: initialCheck.reason || 'Blocked by SSRF policy',
      });
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }

    // Intercept HTTP(S) responses with manual redirect inspection so 301/302/307/308
    // redirects to internal/metadata destinations (e.g. 169.254.169.254) are blocked BEFORE dialing,
    // while safe redirects are fulfilled cleanly to Chromium so final URL, cookies, and re-entry work natively.
    const lowerUrl = reqUrl.toLowerCase();
    const isHttp = lowerUrl.startsWith('http://') || lowerUrl.startsWith('https://');
    if (isHttp && typeof (route as any).fetch === 'function') {
      try {
        const response = await route.fetch({ maxRedirects: 0 });
        const status = response.status();

        if (status >= 300 && status < 400) {
          const headers = response.headers();
          const location = headers['location'] || headers['Location'];
          if (location) {
            let nextUrl: string;
            try {
              nextUrl = new URL(location, reqUrl).toString();
            } catch {
              await response.dispose().catch(() => {});
              await route.abort('blockedbyclient').catch(() => {});
              return;
            }

            const hopCheck = await evaluatePlaywrightRequestUrl(nextUrl, options);
            if (!hopCheck.allowed) {
              options.onBlocked?.({
                url: nextUrl,
                resourceType,
                reason: hopCheck.reason || 'Redirect destination blocked by SSRF policy',
              });
              await response.dispose().catch(() => {});
              await route.abort('blockedbyclient').catch(() => {});
              return;
            }
          }
        }

        await route.fulfill({ response }).catch(() => {});
        return;
      } catch {
        await route.abort('failed').catch(() => {});
        return;
      }
    }

    await route.continue().catch(() => {});
  });
}
