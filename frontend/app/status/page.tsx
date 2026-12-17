import * as React from 'react';
import { Metadata } from 'next';
import { Navbar } from '@/components/Navbar';
import { Footer } from '@/components/Footer';
import { Container, Section, Stack, Grid } from '@/components/LayoutPrimitives';
import { StatusCardWidget } from '@/components/DashboardWidgets';
import { getPlatformHealthStatus, ComponentHealthState } from '@/lib/observability/health';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'System Uptime Status - Sculra',
  description: 'Live health checks for Sculra web API, database connectivity, and background QA workers.',
};

function mapHealthToCardStatus(
  state: ComponentHealthState | 'configured'
): 'operational' | 'degraded' | 'failed' | 'unconfigured' {
  switch (state) {
    case 'ok':
    case 'configured':
      return 'operational';
    case 'degraded':
      return 'degraded';
    case 'unavailable':
      return 'failed';
    case 'unconfigured':
    default:
      return 'unconfigured';
  }
}

export default async function StatusPage() {
  const health = await getPlatformHealthStatus();

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <Navbar />

      <main className="flex-grow">
        <Section className="py-20">
          <Container className="max-w-2xl">
            <Stack spacing={32}>
              <div>
                <h1 className="text-3xl font-extrabold tracking-tight">System Status</h1>
                <p className="text-sm text-muted-foreground mt-2">
                  Live dependency checks measured at {new Date(health.timestamp).toUTCString()}.
                </p>
              </div>

              <Grid cols={1} gap={16}>
                <StatusCardWidget
                  title="Web Application & API Routes (Next.js App Router)"
                  status={mapHealthToCardStatus(health.checks.api)}
                />
                <StatusCardWidget
                  title="Supabase PostgreSQL & Private Evidence Storage"
                  status={mapHealthToCardStatus(health.checks.database)}
                />
                <StatusCardWidget
                  title="Playwright Background Execution Worker (/ready)"
                  status={mapHealthToCardStatus(health.checks.worker)}
                />
                <StatusCardWidget
                  title="Error Monitoring & Telemetry Pipeline (Sentry)"
                  status={mapHealthToCardStatus(health.checks.telemetry)}
                />
              </Grid>
            </Stack>
          </Container>
        </Section>
      </main>

      <Footer />
    </div>
  );
}
