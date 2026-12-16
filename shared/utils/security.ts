// ==============================================================================
// Sculra Security & SSRF Protection Utilities (shared/utils/security.ts)
// ==============================================================================
// Validates target URLs before browser navigation to eliminate SSRF vectors.
// Restricts protocols, detects loopback/private/CGNAT/reserved IP ranges, and blocks cloud metadata.

export interface UrlValidationResult {
  valid: boolean;
  sanitizedUrl?: string;
  normalizedUrl?: string;
  error?: string;
}

export interface SecurityOptions {
  allowLocalhost?: boolean;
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

/**
 * Checks if a hostname or IPv4/IPv6 address falls into a private, loopback, CGNAT, reserved, or cloud-metadata network.
 */
export function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = normalizeHostInput(hostname);
  if (!host) return true;

  // 1. Loopback domain names & internal/reserved TLDs (no .internal carveouts)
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

  // 2. Cloud metadata endpoints (AWS, GCP, Azure, DigitalOcean, Alibaba, Oracle, etc.)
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

  // 3. IPv4-mapped / IPv4-compatible / NAT64 IPv6 forms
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
  if (/^fe[89ab][0-9a-f]/i.test(host)) return true; // fe80::/10 link-local
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || host.startsWith('fc00') || host.startsWith('fd00')) return true; // fc00::/7 ULA
  if (/^ff[0-9a-f]{2}:/i.test(host)) return true; // ff00::/8 multicast
  if (host.startsWith('100::')) return true; // 100::/64 discard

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
    if (octet1 === 0) return true; // 0.0.0.0/8
    if (octet1 === 127) return true; // 127.0.0.0/8 loopback
    if (octet1 === 10) return true; // 10.0.0.0/8 private
    if (octet1 === 100 && octet2 >= 64 && octet2 <= 127) return true; // 100.64.0.0/10 CGNAT (incl. 100.100.100.200)
    if (octet1 === 169 && octet2 === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (octet1 === 172 && octet2 >= 16 && octet2 <= 31) return true; // 172.16.0.0/12 private
    if (octet1 === 192 && octet2 === 0 && octet3 === 0) return true; // 192.0.0.0/24
    if (octet1 === 192 && octet2 === 168) return true; // 192.168.0.0/16 private
    if (octet1 === 198 && (octet2 === 18 || octet2 === 19)) return true; // 198.18.0.0/15 benchmarking
    if (octet1 >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  }

  // 6. Hexadecimal / Octal / Decimal single-integer IP representations
  if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
    return true;
  }

  return false;
}

/**
 * Validates a target URL against SSRF and protocol policies.
 * Even when `allowLocalhost` is true, only explicit loopback hosts are permitted;
 * cloud metadata and private RFC1918/CGNAT ranges remain blocked.
 */
export function validateTestUrl(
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
    normalizedUrl: parsed.toString(),
  };
}

/**
 * Sanitizes headers, error messages, and payload logs to prevent secret / credential leaks.
 */
export function sanitizeLogData(data: Record<string, any>): Record<string, any> {
  const SENSITIVE_KEYS = new Set([
    'authorization',
    'cookie',
    'set-cookie',
    'password',
    'secret',
    'token',
    'api_key',
    'apikey',
    'access_token',
    'refresh_token',
    'clerk_secret_key',
    'supabase_service_role_key',
  ]);

  const sanitized: Record<string, any> = {};

  for (const [key, val] of Object.entries(data)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      sanitized[key] = '[REDACTED]';
    } else if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      sanitized[key] = sanitizeLogData(val);
    } else {
      sanitized[key] = val;
    }
  }

  return sanitized;
}
