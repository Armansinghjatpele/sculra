// ==============================================================================
// Canonical Campaign Domain Normalization & Validation
// (frontend/lib/campaigns/domains.ts)
// ==============================================================================

export const CANONICAL_CAMPAIGN_DOMAINS = [
  'DISCOVERY',
  'PRODUCT',
  'FUNCTIONAL',
  'JOURNEY',
  'API',
  'SECURITY',
  'AUTHORIZATION',
  'ACCESSIBILITY',
  'VISUAL',
  'RESPONSIVE',
  'PERFORMANCE',
  'RELIABILITY',
  'HISTORICAL',
  'RELEASE',
] as const;

export type CanonicalCampaignDomain = (typeof CANONICAL_CAMPAIGN_DOMAINS)[number];

export const DEFAULT_CANONICAL_CAMPAIGN_DOMAINS: readonly CanonicalCampaignDomain[] = [
  'DISCOVERY',
  'PRODUCT',
  'FUNCTIONAL',
  'JOURNEY',
  'API',
  'SECURITY',
  'AUTHORIZATION',
  'ACCESSIBILITY',
  'VISUAL',
  'RESPONSIVE',
  'PERFORMANCE',
  'RELIABILITY',
  'HISTORICAL',
  'RELEASE',
];

const CANONICAL_SET = new Set<string>(CANONICAL_CAMPAIGN_DOMAINS);

const DOMAIN_ALIASES: Record<string, CanonicalCampaignDomain> = {
  AUTH: 'AUTHORIZATION',
  RBAC: 'AUTHORIZATION',
  STRATEGY: 'FUNCTIONAL',
  JOURNEYS: 'JOURNEY',
  API_QA: 'API',
  A11Y: 'ACCESSIBILITY',
};

export class CampaignDomainValidationError extends Error {
  public readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'CampaignDomainValidationError';
  }
}

/**
 * Normalizes and strictly validates campaign domain identifiers into canonical
 * uppercase worker `CampaignDomain` values. Rejects explicit empty arrays and
 * unknown domain names instead of allowing silent 0-task plans.
 */
export function normalizeCampaignDomains(
  domains?: unknown,
  options: { allowUndefinedDefault?: boolean } = { allowUndefinedDefault: true }
): CanonicalCampaignDomain[] {
  if (domains === undefined || domains === null) {
    if (options.allowUndefinedDefault === false) {
      throw new CampaignDomainValidationError('At least one valid QA campaign domain must be enabled.');
    }
    return [...DEFAULT_CANONICAL_CAMPAIGN_DOMAINS];
  }

  if (!Array.isArray(domains)) {
    throw new CampaignDomainValidationError('Campaign domains must be provided as a non-empty array.');
  }

  if (domains.length === 0) {
    throw new CampaignDomainValidationError('At least one valid QA campaign domain must be enabled.');
  }

  const normalized: CanonicalCampaignDomain[] = [];
  const seen = new Set<CanonicalCampaignDomain>();

  for (const raw of domains) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new CampaignDomainValidationError('Campaign domain entries must be non-empty strings.');
    }
    const upper = raw.trim().toUpperCase().replace(/-/g, '_');
    const canonical = CANONICAL_SET.has(upper)
      ? (upper as CanonicalCampaignDomain)
      : DOMAIN_ALIASES[upper];
    if (!canonical) {
      throw new CampaignDomainValidationError(
        `Unsupported campaign domain "${raw}". Supported domains: ${CANONICAL_CAMPAIGN_DOMAINS.join(', ')}.`
      );
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      normalized.push(canonical);
    }
  }

  return normalized;
}
