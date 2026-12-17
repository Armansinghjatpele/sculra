// ==============================================================================
// Sculra Analytics Abstraction Layer (frontend/lib/analytics.ts)
// ==============================================================================
// Privacy-first PostHog telemetry wrapper:
// - Deduplicated single initialization per lifecycle
// - Respects DNT, Global Privacy Control (GPC), and explicit user consent opt-out
// - Scrubs PII/tokens/secrets from all tracked properties
// - Never identifies with raw emails/secrets and resets cleanly on sign-out

import { redactUnknown } from './observability/redact';

export const ANALYTICS_CONSENT_STORAGE_KEY = 'sculra_analytics_consent';

export type AnalyticsConsentState = 'granted' | 'denied';

export interface AnalyticsEvent {
  name: string;
  properties?: Record<string, any>;
}

export function isAnalyticsTrackingPermitted(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  try {
    const nav = window.navigator as Navigator & {
      globalPrivacyControl?: boolean;
      doNotTrack?: string | null;
      msDoNotTrack?: string | null;
    };

    if (
      nav?.globalPrivacyControl === true ||
      nav?.doNotTrack === '1' ||
      nav?.doNotTrack === 'yes' ||
      nav?.msDoNotTrack === '1' ||
      (window as any).doNotTrack === '1'
    ) {
      return false;
    }

    const storedConsent = window.localStorage?.getItem(ANALYTICS_CONSENT_STORAGE_KEY);
    if (storedConsent === 'denied') {
      return false;
    }
  } catch {
    return false;
  }

  return true;
}

class AnalyticsManager {
  private isInitialized = false;
  private initializingPromise: Promise<void> | null = null;
  private posthogInstance: any = null;
  private lastIdentifiedUserId: string | null = null;

  public async initAnalytics(): Promise<void> {
    if (typeof window === 'undefined') return;
    if (!isAnalyticsTrackingPermitted()) return;
    if (this.isInitialized) return;
    if (this.initializingPromise) {
      return this.initializingPromise;
    }

    this.initializingPromise = (async () => {
      const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
      const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com';

      if (!posthogKey) {
        this.isInitialized = true;
        return;
      }

      try {
        const posthogModule = await import('posthog-js');
        const client = posthogModule.default;
        client.init(posthogKey, {
          api_host: posthogHost,
          capture_pageview: false,
          autocapture: false,
          persistence: 'localStorage',
          person_profiles: 'identified_only',
          mask_all_text: true,
          mask_all_element_attributes: true,
          respect_dnt: true,
          sanitize_properties: (props: Record<string, any>) =>
            (redactUnknown(props) as Record<string, any>) || {},
        });
        this.posthogInstance = client;
        this.isInitialized = true;
      } catch {
        // Telemetry failure must never break UI initialization
      } finally {
        this.initializingPromise = null;
      }
    })();

    return this.initializingPromise;
  }

  public setAnalyticsConsent(consent: AnalyticsConsentState): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage?.setItem(ANALYTICS_CONSENT_STORAGE_KEY, consent);
    } catch {
      // ignore storage errors
    }

    if (consent === 'denied') {
      if (this.posthogInstance) {
        try {
          this.posthogInstance.opt_out_capturing?.();
          this.posthogInstance.reset?.();
        } catch {
          // ignore
        }
      }
      this.lastIdentifiedUserId = null;
      this.isInitialized = false;
      return;
    }

    this.initAnalytics().then(() => {
      try {
        this.posthogInstance?.opt_in_capturing?.();
      } catch {
        // ignore
      }
    });
  }

  public trackEvent(name: string, properties?: Record<string, any>): void {
    if (typeof window === 'undefined' || !isAnalyticsTrackingPermitted()) {
      return;
    }

    if (!this.isInitialized) {
      this.initAnalytics().then(() => {
        if (this.isInitialized) {
          this.trackEvent(name, properties);
        }
      });
      return;
    }

    const sanitizedProps = properties
      ? (redactUnknown(properties) as Record<string, any>)
      : undefined;

    if (this.posthogInstance) {
      this.posthogInstance.capture(name, sanitizedProps);
    }
  }

  public identifyUser(userId: string, userProperties?: Record<string, any>): void {
    if (typeof window === 'undefined' || !isAnalyticsTrackingPermitted() || !userId) {
      return;
    }
    if (!this.isInitialized || !this.posthogInstance) {
      return;
    }
    if (this.lastIdentifiedUserId === userId && !userProperties) {
      return;
    }

    // Pass opaque userId only by default; strip email/phone/tokens from any extra props
    const sanitizedProps = userProperties
      ? (redactUnknown(userProperties) as Record<string, any>)
      : undefined;
    this.posthogInstance.identify(userId, sanitizedProps);
    this.lastIdentifiedUserId = userId;
  }

  public resetAnalytics(): void {
    this.lastIdentifiedUserId = null;
    if (this.posthogInstance) {
      try {
        this.posthogInstance.reset();
      } catch {
        // ignore
      }
    }
  }

  public isReady(): boolean {
    return this.isInitialized;
  }

  public resetForTests(): void {
    this.isInitialized = false;
    this.initializingPromise = null;
    this.posthogInstance = null;
    this.lastIdentifiedUserId = null;
  }
}

export const analytics = new AnalyticsManager();
export default analytics;
