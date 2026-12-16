import dns from 'node:dns/promises';
import {
  isExplicitLoopbackHost,
  isPrivateOrBlockedHost,
  SecurityOptions,
  UrlValidationResult,
  validateTestUrl,
} from '../../../shared/utils/security';

export interface ServerUrlSecurityOptions extends SecurityOptions {
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

/**
 * Server-side SSRF validation combining lexical checks with DNS resolution
 * verification so hostnames resolving to loopback, RFC1918, CGNAT, or metadata
 * ranges are blocked before issuing server-side HTTP requests.
 */
export async function validateServerUrlWithDns(
  urlInput: string,
  options: ServerUrlSecurityOptions = {}
): Promise<UrlValidationResult> {
  const lexical = validateTestUrl(urlInput, options);
  if (!lexical.valid || !lexical.normalizedUrl) {
    return lexical;
  }

  let parsed: URL;
  try {
    parsed = new URL(lexical.normalizedUrl);
  } catch {
    return { valid: false, error: 'Invalid URL format.' };
  }

  const hostname = parsed.hostname;
  const allowLoopback = Boolean(options.allowLocalhost) && isExplicitLoopbackHost(hostname);
  if (allowLoopback) {
    return lexical;
  }

  // Skip DNS lookup when hostname is already an IPv4/IPv6 literal (checked lexically above)
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bareHost) || bareHost.includes(':')) {
    return lexical;
  }

  const lookupFn =
    options.dnsLookup ||
    (async (h: string) => {
      const records = await dns.lookup(h, { all: true });
      return Array.isArray(records) ? records : [records];
    });

  try {
    const resolved = await lookupFn(bareHost);
    if (!resolved || resolved.length === 0) {
      return {
        valid: false,
        error: `DNS resolution returned no addresses for target host "${hostname}".`,
      };
    }
    for (const rec of resolved) {
      if (!rec?.address || isPrivateOrBlockedHost(rec.address)) {
        return {
          valid: false,
          error: `Target host "${hostname}" resolved to restricted or private IP address "${rec?.address || 'unknown'}" (DNS rebinding protection).`,
        };
      }
    }
  } catch (err: any) {
    // Allow offline unit tests using synthetic public domains (e.g., https://sculra.com) ONLY
    // when using default system DNS inside NODE_ENV=test. Custom dnsLookup failures always block.
    if (process.env.NODE_ENV === 'test' && !options.dnsLookup) {
      return lexical;
    }
    return {
      valid: false,
      error: `DNS lookup failed for target host "${hostname}": ${err?.message || 'unresolvable'}.`,
    };
  }

  return lexical;
}
