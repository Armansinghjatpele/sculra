import * as React from 'react';
import { Metadata } from 'next';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Container, Section, Stack } from '@/components/LayoutPrimitives';

export const metadata: Metadata = {
  title: 'Privacy Policy - Sculra',
  description:
    'Learn how Sculra encrypts integration credentials, secures private test-evidence storage, handles telemetry, and processes project or account deletions.',
};

export default function PrivacyPage() {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <Navbar />

      <main className="flex-grow">
        <Section className="py-16">
          <Container className="max-w-3xl">
            <Stack spacing={24}>
              <h1 className="text-3xl font-extrabold tracking-tight">Privacy Policy</h1>
              <p className="text-xs text-muted-foreground">Effective Date: December 17, 2026</p>

              <div className="space-y-4 text-sm text-foreground/80 leading-relaxed">
                <p>
                  At Sculra, we value your privacy and data security. This policy explains how we store credentials, test evidence, application telemetry, and how self-service deletion works.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  1. Credential Encryption & Private Evidence Storage
                </h3>
                <p>
                  Stored integration secrets, API tokens, and test credentials are encrypted at rest with AES-256-GCM using versioned vault keys managed exclusively server-side. Captured browser screenshots and diagnostics are stored in a private Supabase Storage bucket (<code>test-evidence</code>) scoped by organization or personal workspace prefix, protected by Row-Level Security (RLS) policies, and served to authorized sessions exclusively via short-lived (5-minute) signed URLs. In production, unbounded inline binary fallbacks into PostgreSQL are disabled.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  2. Subprocessors & AI QA Analysis
                </h3>
                <p>
                  Sculra uses Clerk for authentication and organization memberships, Supabase for PostgreSQL and private object storage, Sentry (with automated header, cookie, and token redaction) for operational error monitoring, and PostHog for anonymized product telemetry. Analytics honors browser Do Not Track (DNT), Global Privacy Control (GPC), and explicit opt-out preferences, identifies sessions using opaque user IDs without raw email/secret payloads, and resets state on sign-out. When AI QA planning or root-cause analysis is enabled for a run, sanitized non-secret page summaries and test metadata are sent under bounded token and spend limits to configured OpenAI inference APIs.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  3. Data Retention & Self-Service Deletion
                </h3>
                <p>
                  You can delete any individual project via <code>DELETE /api/projects/[id]</code> (with explicit confirmation), which cancels active executions, deletes stored vault credentials and relational run records, and purges associated private binaries in <code>test-evidence</code>. You can delete your user account via <code>DELETE /api/account</code> (with explicit confirmation), which removes your personal workspace projects, private storage binaries, notifications, profile, and upstream authentication identity. To prevent orphaned organizations, account deletion is blocked until you transfer ownership or delete any organization for which you are the sole active owner. Privacy inquiries and assistance requests can also be sent to{' '}
                  <a href="mailto:privacy@sculra.com" className="underline">
                    privacy@sculra.com
                  </a>
                  .
                </p>
              </div>
            </Stack>
          </Container>
        </Section>
      </main>

      <Footer />
    </div>
  );
}
