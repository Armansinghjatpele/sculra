// ==============================================================================
// Sculra Worker Security & SSRF Protection (worker/src/security/ssrf.ts)
// ==============================================================================
// Validates target URLs against private network address spaces, CGNAT/reserved IPs,
// cloud metadata endpoints, DNS rebinding resolution, and prohibited schemes.

import dns from 'dns';
import net from 'net';

export interface UrlValidationResult {
  valid: boolean;
  sanitizedUrl?: string;
  error?: string;
  resolvedIps?: string[];
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family?: number }>>;

export interface SecurityOptions {
  allowLocalhost?: boolean;
  allowUnresolvedHostname?: boolean;
  dnsLookup?: DnsLookupFn;
}

function normalizeHostInput(hostname: string): string {
  let host = hostname.toLowerCase().trim();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1).trim();
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx);
  }
  return host.replace(/\.+$/, '');
}

/**
 * Returns true ONLY for explicit loopback hostnames/addresses (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`).
 * Never returns true for cloud metadata IPs or RFC 1918 private LAN addresses.
 */
export function isExplicitLoopbackHost(hostname: string): boolean {
  const host = normalizeHostInput(hostname);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') {
    return true;
  }
  if (/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(host)) {
    const parts = host.split('.').map((n) => parseInt(n, 10));
    return parts.every((n) => n >= 0 && n <= 255);
  }
  if (host.startsWith('::ffff:')) {
    return isExplicitLoopbackHost(host.slice(7));
  }
  return false;
}

export function isExplicitLoopbackUrl(urlInput: string): boolean {
  try {
    const parsed = new URL(urlInput);
    return isExplicitLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = normalizeHostInput(hostname);
  if (!host) return true;

  // 1. Loopback domain names & internal/local TLDs (zero .internal carveouts)
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'local' ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.corp') ||
    host.endsWith('.arpa') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }

  // 2. Cloud metadata endpoints
  if (
    host === '169.254.169.254' ||
    host === 'instance-data' ||
    host.endsWith('.instance-data') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata' ||
    host === '100.100.100.200' ||
    host.startsWith('169.254.')
  ) {
    return true;
  }

  // 3. IPv4-mapped / IPv4-compatible / NAT64 IPv6
  if (host.startsWith('::ffff:') || host.startsWith('64:ff9b::') || host.startsWith('64:ff9b:1::')) {
    const rest = host.split('::').pop() || '';
    if (rest.includes('.')) {
      return isPrivateOrBlockedHost(rest);
    }
    const parts = rest.split(':');
    if (parts.length === 2) {
      const high = parseInt(parts[0], 16);
      const low = parseInt(parts[1], 16);
      if (!isNaN(high) && !isNaN(low)) {
        const decodedIpv4 = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
        return isPrivateOrBlockedHost(decodedIpv4);
      }
    }
    return true;
  }

  // 4. IPv6 Private, Link-Local, Discard & Multicast Ranges
  if (/^fe[89ab][0-9a-f]/i.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || host.startsWith('fc00') || host.startsWith('fd00')) return true;
  if (/^ff[0-9a-f]{2}:/i.test(host)) return true;
  if (host.startsWith('100::')) return true;

  // 5. IPv4 Private, Loopback, Link-Local, CGNAT, Benchmark, Multicast & Reserved Ranges
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octet1 = parseInt(ipv4Match[1], 10);
    const octet2 = parseInt(ipv4Match[2], 10);
    const octet3 = parseInt(ipv4Match[3], 10);
    const octet4 = parseInt(ipv4Match[4], 10);

    if (octet1 > 255 || octet2 > 255 || octet3 > 255 || octet4 > 255) {
      return true;
    }

    if (octet1 === 0) return true;
    if (octet1 === 127) return true;
    if (octet1 === 10) return true;
    if (octet1 === 100 && octet2 >= 64 && octet2 <= 127) return true;
    if (octet1 === 169 && octet2 === 254) return true;
    if (octet1 === 172 && octet2 >= 16 && octet2 <= 31) return true;
    if (octet1 === 192 && octet2 === 0 && octet3 === 0) return true;
    if (octet1 === 192 && octet2 === 168) return true;
    if (octet1 === 198 && (octet2 === 18 || octet2 === 19)) return true;
    if (octet1 >= 224) return true;
  }

  // 6. Hex / Decimal obfuscated IP representations
  if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
    return true;
  }

  return false;
}

export function validateTargetUrl(
  urlInput: string,
  options: SecurityOptions = {}
): UrlValidationResult {
  if (!urlInput || typeof urlInput !== 'string') {
    return { valid: false, error: 'Target URL is required.' };
  }

  const trimmed = urlInput.trim();
  const lower = trimmed.toLowerCase();

  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('about:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('ftp:')
  ) {
    return {
      valid: false,
      error: 'Forbidden protocol scheme. Only HTTP and HTTPS URLs are permitted.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format. Must be a valid absolute HTTP or HTTPS URL.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `Invalid protocol: ${parsed.protocol} is not supported. Use http:// or https://.`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'URLs containing embedded basic authentication credentials are not permitted.',
    };
  }

  const hostname = parsed.hostname;
  if (!hostname) {
    return { valid: false, error: 'Invalid host name in target URL.' };
  }

  const isBlocked = isPrivateOrBlockedHost(hostname);
  if (isBlocked) {
    const allowedLoopback = Boolean(options.allowLocalhost) && isExplicitLoopbackHost(hostname);
    if (!allowedLoopback) {
      return {
        valid: false,
        error: `Access to private or internal target host "${hostname}" is restricted for security.`,
      };
    }
  }

  return {
    valid: true,
    sanitizedUrl: parsed.toString(),
  };
}

/**
 * Validates target URL lexically AND resolves DNS to guard against DNS rebinding
 * into private, loopback, CGNAT, or cloud metadata IP addresses.
 */
export async function validateTargetUrlWithDns(
  urlInput: string,
  options: SecurityOptions = {}
): Promise<UrlValidationResult> {
  const lexical = validateTargetUrl(urlInput, options);
  if (!lexical.valid || !lexical.sanitizedUrl) {
    return lexical;
  }

  const parsed = new URL(lexical.sanitizedUrl);
  const host = normalizeHostInput(parsed.hostname);

  // Explicit loopback allowed only when explicitly requested
  if (options.allowLocalhost && isExplicitLoopbackHost(host)) {
    return { ...lexical, resolvedIps: [host] };
  }

  // IP literal already verified by lexical check above
  if (net.isIP(host) !== 0) {
    return { ...lexical, resolvedIps: [host] };
  }

  const usingDefaultDns = !options.dnsLookup;
  const allowUnresolvedFallback =
    options.allowUnresolvedHostname ??
    (usingDefaultDns && process.env.NODE_ENV === 'test');

  const lookup =
    options.dnsLookup ||
    ((h: string) => dns.promises.lookup(h, { all: true }));

  let records: Array<{ address: string; family?: number }>;
  try {
    records = await lookup(host);
  } catch (err: any) {
    if (allowUnresolvedFallback) {
      return lexical;
    }
    return {
      valid: false,
      error: `DNS resolution failed safely for target host "${host}": ${err?.code || err?.message || 'UNRESOLVED'}`,
    };
  }

  if (!records || records.length === 0) {
    if (allowUnresolvedFallback) {
      return lexical;
    }
    return {
      valid: false,
      error: `DNS resolution returned no addresses for target host "${host}".`,
    };
  }

  const resolvedIps = records.map((r) => r.address);
  for (const ip of resolvedIps) {
    if (isPrivateOrBlockedHost(ip)) {
      const allowedLoopback = Boolean(options.allowLocalhost) && isExplicitLoopbackHost(ip);
      if (!allowedLoopback) {
        return {
          valid: false,
          resolvedIps,
          error: `DNS rebinding SSRF blocked: host "${host}" resolved to restricted address "${ip}".`,
        };
      }
    }
  }

  return {
    ...lexical,
    resolvedIps,
  };
}
