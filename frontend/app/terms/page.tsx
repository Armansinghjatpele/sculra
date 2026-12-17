import * as React from 'react';
import { Metadata } from 'next';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Container, Section, Stack } from '@/components/LayoutPrimitives';

export const metadata: Metadata = {
  title: 'Terms of Service - Sculra',
  description:
    'Terms of Service covering authorized QA targets, rate limits, AI spend ceilings, and workspace/account termination.',
};

export default function TermsPage() {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <Navbar />

      <main className="flex-grow">
        <Section className="py-16">
          <Container className="max-w-3xl">
            <Stack spacing={24}>
              <h1 className="text-3xl font-extrabold tracking-tight">Terms of Service</h1>
              <p className="text-xs text-muted-foreground">Effective Date: December 17, 2026</p>

              <div className="space-y-4 text-sm text-foreground/80 leading-relaxed">
                <p>
                  Welcome to Sculra. These Terms of Service govern your access to and use of the Sculra web dashboard, API routes, background Playwright runners, and AI QA analysis services.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  1. Authorized Testing Targets Only
                </h3>
                <p>
                  You agree to run Sculra inspections, connection probes, and autonomous QA campaigns strictly against applications, repositories, and API endpoints that you own or have explicit written authorization to test. Scanning unauthorized third-party infrastructure is strictly prohibited.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  2. Execution Quotas, Concurrency & Cost Protection
                </h3>
                <p>
                  To protect platform stability for all tenants, Sculra enforces server-side rate limits (HTTP 429), active concurrent run and campaign caps per user and project, maximum campaign duration and task ceilings, object size and MIME limits in private storage, and per-run AI token/spend budgets. Requests exceeding configured bounds are rejected or halted with <code>BUDGET_EXHAUSTED</code> states.
                </p>

                <h3 className="text-base font-semibold text-foreground mt-6">
                  3. Account, Project Deletion & Retention
                </h3>
                <p>
                  Organization owners and administrators may delete projects at any time via authenticated API controls, removing stored credentials, execution history, and private Storage artifacts. Individual users may delete their own accounts via <code>DELETE /api/account</code>, provided they are not the sole active owner of an existing organization; sole owners must transfer ownership or remove the organization before closing their account.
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
