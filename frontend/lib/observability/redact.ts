const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]'],
  [/(sb_secret_|sb_publishable_|sk_live_|sk_test_|pk_live_|pk_test_|whsec_|ghp_|gho_|ghs_|github_pat_)[A-Za-z0-9_=-]+/g, '$1[REDACTED]'],
  [/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, 'sk-[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\b/g, '[REDACTED_JWT]'],
  [/((?:postgres|postgresql|redis|rediss):\/\/[^:\s/]+:)([^@\s]+)(@)/gi, '$1[REDACTED]$3'],
  [/([?&](?:token|access_token|refresh_token|code|key|api_key|apikey|secret|password|sig|signature|authorization)=)[^&\s#]+/gi, '$1[REDACTED]'],
];

const SENSITIVE_KEY_FRAGMENTS = [
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'service_role',
  'private_key',
  'encryption_key',
  'vault_key',
  'credential',
  'encrypted_payload',
  'ciphertext',
  'auth_tag',
  'raw_payload',
  'signing_secret',
  'webhook_secret',
  'session',
  'email',
  'phone',
];

export function isSensitiveFieldKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (lower === 'iv' || lower === 'auth' || lower === 'x-api-key' || lower === 'x-clerk-auth') {
    return true;
  }
  return SENSITIVE_KEY_FRAGMENTS.some((frag) => lower.includes(frag));
}

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactUnknown(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveFieldKey(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactUnknown(entry, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function scrubSentryEvent<T extends Record<string, any>>(event: T): T {
  const scrubbed: Record<string, any> = { ...event };

  if (typeof scrubbed.message === 'string') {
    scrubbed.message = redactSensitiveText(scrubbed.message);
  }

  if (scrubbed.user && typeof scrubbed.user === 'object') {
    scrubbed.user = scrubbed.user.id ? { id: String(scrubbed.user.id) } : undefined;
  }

  if (scrubbed.request && typeof scrubbed.request === 'object') {
    const reqCopy: Record<string, any> = { ...scrubbed.request };
    if (reqCopy.cookies) {
      reqCopy.cookies = '[REDACTED]';
    }
    if (reqCopy.data !== undefined) {
      reqCopy.data = '[REDACTED]';
    }
    if (typeof reqCopy.url === 'string') {
      reqCopy.url = redactSensitiveText(reqCopy.url);
    }
    if (typeof reqCopy.query_string === 'string') {
      reqCopy.query_string = redactSensitiveText(`?${reqCopy.query_string}`).replace(/^\?/, '');
    } else if (reqCopy.query_string && typeof reqCopy.query_string === 'object') {
      reqCopy.query_string = redactUnknown(reqCopy.query_string);
    }
    if (reqCopy.headers && typeof reqCopy.headers === 'object') {
      reqCopy.headers = redactUnknown(reqCopy.headers);
    }
    scrubbed.request = reqCopy;
  }

  if (scrubbed.exception?.values && Array.isArray(scrubbed.exception.values)) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: scrubbed.exception.values.map((ex: any) => ({
        ...ex,
        value: typeof ex?.value === 'string' ? redactSensitiveText(ex.value) : ex?.value,
      })),
    };
  }

  if (scrubbed.extra) {
    scrubbed.extra = redactUnknown(scrubbed.extra);
  }
  if (scrubbed.contexts) {
    scrubbed.contexts = redactUnknown(scrubbed.contexts);
  }
  if (scrubbed.tags) {
    scrubbed.tags = redactUnknown(scrubbed.tags);
  }
  if (Array.isArray(scrubbed.breadcrumbs)) {
    scrubbed.breadcrumbs = scrubbed.breadcrumbs.map((crumb: any) => scrubSentryBreadcrumb(crumb));
  }

  return scrubbed as T;
}

export function scrubSentryBreadcrumb<T extends Record<string, any>>(breadcrumb: T): T {
  const copy: Record<string, any> = { ...breadcrumb };
  if (typeof copy.message === 'string') {
    copy.message = redactSensitiveText(copy.message);
  }
  if (copy.data) {
    copy.data = redactUnknown(copy.data);
  }
  return copy as T;
}
