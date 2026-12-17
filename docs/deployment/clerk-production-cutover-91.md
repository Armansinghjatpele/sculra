# Prompt 91 Phase B — Clerk Production Identity & Custom Domain Cutover Plan

**Date:** 2026-12-17  
**Baseline Commit:** `4895316668de6022f944b2ae745488d627bf1a8b` (`main`)  
**Current Live Blocker:** Vercel production HTML currently embeds a Clerk **Development** publishable key (`pk_test_` decoding to `full-lamprey-2789.clerk.accounts.dev`), `https://sculra.com/` fails DNS resolution (`NXDOMAIN`), and [supabase/config.toml](../../supabase/config.toml) pins `domain = "full-lamprey-2789.clerk.accounts.dev"`.

---

## 1. Current Clerk Architecture Audit (Verified in Repository)

1. **Middleware & Layout:**
   - [frontend/app/layout.tsx](../../frontend/app/layout.tsx) wraps the app in `<ClerkProvider>` without custom domain overrides, relying on `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` to resolve the Clerk Frontend API host.
   - [frontend/proxy.ts](../../frontend/proxy.ts) enforces `await auth.protect()` across 16 protected application routes while excluding `/api(.*)` so each API handler authenticates explicitly via `auth()` / `getAuthContext()`.
   - [frontend/next.config.ts](../../frontend/next.config.ts) sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`, **without** a `Content-Security-Policy` header (none blocking Clerk scripts, though adding a Clerk-compatible CSP is recommended post-cutover).
2. **OAuth-Only Sign-In & Sign-Up UI:**
   - [frontend/app/sign-in/[[...sign-in]]/page.tsx](../../frontend/app/sign-in/[[...sign-in]]/page.tsx#L51-L65) and [frontend/app/sign-up/[[...sign-up]]/page.tsx](../../frontend/app/sign-up/[[...sign-up]]/page.tsx#L51-L65) explicitly pass `form: 'hidden'`, `dividerRow: 'hidden'`, and `footer: 'hidden'` to `<SignIn />` / `<SignUp />`.
   - **Operational Consequence:** Users **cannot** sign up or sign in with email/password on Sculra's auth pages; production login depends 100% on configured Clerk **OAuth SSO connections** (e.g., GitHub / Google). Clerk Development shared OAuth keys do not carry over to Clerk Production — dedicated Production OAuth apps must be configured.
3. **Clerk Webhook Handler (Prompt 90 Hardened):**
   - [frontend/app/api/webhooks/clerk/route.ts](../../frontend/app/api/webhooks/clerk/route.ts#L49-L300) reads exact raw body via `await req.text()`, verifies `svix-id`/`svix-timestamp`/`svix-signature` via `svix` `Webhook`, deduplicates/locks deliveries in `public.clerk_webhook_events`, upserts `profiles` / `organizations` / `organization_memberships`, revokes memberships on `user.deleted`, deletes `organizations` on `organization.deleted`, and returns `503` (`RetryableWebhookSyncError`) if an `organizationMembership.*` arrives before its parent organization exists.
4. **Supabase JWT Integration & Membership Verification:**
   - [frontend/lib/supabase.ts](../../frontend/lib/supabase.ts#L15-L34) sends Clerk's session JWT via `createClient(..., { accessToken })`.
   - PostgreSQL uses Supabase Third-Party Auth for Clerk (`[auth.third_party.clerk]` in `supabase/config.toml`), and helpers `public.clerk_user_id()`, `public.is_org_member()`, `public.get_org_role()`, and `public.is_org_owner_or_admin()` (`20260917000000`) verify active status (`status = 'active'`) in `public.organization_memberships`.
   - App-layer `resolveAuthContext()` / `verifyActiveOrganizationMembership()` ([frontend/lib/authz/organization-access.ts](../../frontend/lib/authz/organization-access.ts#L30-L88)) independently queries `organizations` and `organization_memberships` for `status = 'ACTIVE'` and derives the user's Sculra role from the DB row.
5. **Known Remaining Team Management Sync Gap:**
   - `inviteOrganizationMember()` (`frontend/services/db.ts#L3293-L3350`), role updates, and member removal endpoints mutate `public.organization_memberships` locally (generating `usr_inv_*` placeholder IDs on invite) and do **not** call Clerk's Backend API (`clerkClient().organizations.*`). Organization invitations and removals initiated through Clerk's `<OrganizationSwitcher />` ([frontend/components/WorkspaceSwitcher.tsx](../../frontend/components/WorkspaceSwitcher.tsx)) sync cleanly **inbound** via webhooks once the Production webhook is connected, whereas custom `/settings/team` invites do not create real Clerk invitations unless wired to Clerk Backend API in a future release.

---

## 2. Required Production Environment Variables (Names Only)

> **Security Rule:** Do NOT copy `pk_test_`, `sk_test_`, or development webhook secrets into Vercel Production. Never commit secrets to Git.

### Vercel Production Environment
| Variable Name | Purpose | Required Source |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Canonical production base URL (`https://sculra.com`) | Operator config (`[RETRIEVE/SET IN VERCEL]`) |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk Production publishable key (`pk_live_...`, bound to `sculra.com`) | `[RETRIEVE FROM CLERK PRODUCTION DASHBOARD -> API Keys]` |
| `CLERK_SECRET_KEY` | Clerk Production secret key (`sk_live_...`) | `[RETRIEVE FROM CLERK PRODUCTION DASHBOARD -> API Keys]` |
| `CLERK_WEBHOOK_SECRET` | Svix signing secret for production webhook endpoint (`whsec_...`) | `[RETRIEVE FROM CLERK PRODUCTION DASHBOARD -> Webhooks]` |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | Optional explicit route (`/sign-in`) if configured | `/sign-in` |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | Optional explicit route (`/sign-up`) if configured | `/sign-up` |
| `NEXT_PUBLIC_SUPABASE_URL` | Production Supabase API URL (`https://vycrimzpywqyjhtvvuax.supabase.co`) | Supabase Dashboard |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Production Supabase `anon` key (used with Clerk JWT `accessToken`) | Supabase Dashboard |
| `SUPABASE_SERVICE_ROLE_KEY` | Production Supabase `service_role` key (webhooks & server credential vault only) | Supabase Dashboard |
| `SCULRA_VAULT_ENCRYPTION_KEY` | Production AES-256 vault master key (`v1`, >= 32 bytes / 64-char hex) | Operator secret manager |

---

## 3. Domain, DNS & Certificate Verification Steps

1. **Primary Application Domain (`sculra.com`) on Vercel:**
   - Add `sculra.com` (and optionally `www.sculra.com` redirecting to apex `sculra.com`) in **Vercel Dashboard -> Project -> Settings -> Domains**.
   - Configure exact apex `A` record / `ALIAS` and `www` `CNAME` values at your DNS provider: `[RETRIEVE EXACT VALUES FROM VERCEL DASHBOARD -> Domains]`.
   - Wait for DNS propagation and Vercel TLS certificate issuance (`https://sculra.com/` returns HTTP `200`).
2. **Clerk Production Instance & Custom Frontend API Domain:**
   - In Clerk Dashboard, clone or create the **Production** instance attached to primary domain `sculra.com`.
   - Clerk will require DNS verification records (CNAMEs for Clerk Frontend API `clerk.sculra.com`, Accounts portal `accounts.sculra.com` if enabled, and email/DKIM records `clkmail` / `clk._domainkey` / `clk2._domainkey`): `[RETRIEVE EXACT HOST/VALUE PAIRS FROM CLERK DASHBOARD -> Domains]`.
   - Confirm all Clerk domain DNS checks show **Verified** and SSL certificates are **Active** before flipping Vercel env vars.
3. **Update Supabase Clerk Third-Party Auth Domain:**
   - In **Supabase Dashboard (`vycrimzpywqyjhtvvuax`) -> Authentication -> Sign In / Providers -> Third-Party Auth (Clerk)**, add/update the production Clerk Frontend API issuer domain (`https://clerk.sculra.com`, matching the `iss` claim in production Clerk JWTs). Do not leave only `full-lamprey-2789.clerk.accounts.dev` in production.
   - Coordinate updating `supabase/config.toml` (`[auth.third_party.clerk] domain`) or maintaining environment-specific dev/prod issuer alignment via documented configuration so local dev tests are not broken.

---

## 4. OAuth Provider & Redirect Configuration

Because `<SignIn />` and `<SignUp />` hide password inputs (`form: 'hidden'`), every enabled OAuth provider **must** have production credentials:

1. In **Clerk Production Dashboard -> SSO Connections**:
   - Enable the intended OAuth providers (e.g., **GitHub**, **Google**) using **Custom Credentials** (Clerk prohibits shared development credentials in Production).
   - Register the Clerk Production OAuth callback URL shown in the dashboard (`[RETRIEVE EXACT CALLBACK URL FROM CLERK DASHBOARD -> SSO Connections]`, typically `https://clerk.sculra.com/v1/oauth_callback`) in each upstream provider console (GitHub OAuth App / Google Cloud OAuth Client).
2. In **Clerk Production Dashboard -> Paths / Redirects**:
   - Set Sign-in URL: `/sign-in`
   - Set Sign-up URL: `/sign-up`
   - Set fallback post-auth redirect URL: `/dashboard`
   - Verify `<OrganizationSwitcher>` redirect props (`afterCreateOrganizationUrl="/dashboard"`, `afterLeaveOrganizationUrl="/"`, `afterSelectOrganizationUrl="/dashboard"`) match allowed Clerk origins (`https://sculra.com`).

---

## 5. Production Webhook Endpoint & Event Subscriptions

1. **Endpoint URL:** `https://sculra.com/api/webhooks/clerk`
2. **Required Subscribed Events (All 8 Implemented Handlers in `frontend/app/api/webhooks/clerk/route.ts`):**
   - `user.created`
   - `user.updated`
   - `user.deleted`
   - `organization.created`
   - `organization.updated`
   - `organization.deleted`
   - `organizationMembership.created`
   - `organizationMembership.updated`
   - `organizationMembership.deleted`
3. **Precondition:** Migration #31 (`20261216000000_webhook_idempotency_and_signal_dedup_scoping.sql`, creating `public.clerk_webhook_events`) **must** be applied to production Supabase **before** enabling Clerk webhook traffic; otherwise `route.ts:96-98` returns `503 Webhook delivery ledger unavailable`.
4. **Secret Wiring:** Copy the Production Webhook Signing Secret (`whsec_...`) from Clerk Dashboard -> Webhooks into Vercel Production `CLERK_WEBHOOK_SECRET` and redeploy.

---

## 6. Post-Cutover Membership Lifecycle Validation Plan

Execute these checks using isolated test accounts against staging/cutover verification (checking Supabase `organizations`, `organization_memberships`, and `clerk_webhook_events`):

| Membership State | Action Taken | Expected Webhook & DB State | Expected Runtime Behavior |
|---|---|---|---|
| **Active (`active`)** | User A accepts Clerk org invite / creates org via UI (`OrganizationSwitcher`) | `organization.created` + `organizationMembership.created` return `200`; `clerk_webhook_events.status = 'PROCESSED'`; `organization_memberships.status = 'active'` | `GET /api/projects` and project-scoped endpoints return `200`; RLS `is_org_member(org_id)` returns `true`. |
| **Invited (`invited`)** | Invite sent (row exists with `status = 'invited'`) before acceptance | Membership record holds `status = 'invited'` (or Clerk creates active row only on acceptance) | `verifyActiveOrganizationMembership()` throws `403 OrgAccessDeniedError ("INVITED")`; PG `is_org_member()` returns `false`. |
| **Suspended (`suspended`)** | Membership `status` updated to `'suspended'` in DB (or org access paused) | `organization_memberships.status = 'suspended'` | `verifyActiveOrganizationMembership()` immediately blocks API routes (`403`, even before JWT expiry); PG `is_org_member()` returns `false`. |
| **Removed (`removed`)** | Member removed in Clerk Dashboard / Organization UI | `organizationMembership.deleted` upserts `status = 'removed'` | All authenticated API requests return `403`; RLS denies all org table access (`[]` / `42501`). |
| **User Deleted** | Test user deleted in Clerk | `user.deleted` revokes all `organization_memberships` (`status = 'removed'`) and deletes `profiles` row | Any remaining session/API token fails membership verification and RLS checks. |

---

## 7. Preventing Accidental Development / Production Identity Mixing

1. **Key Prefix Verification in CI/Release Gate:**
   - Never inject `pk_live_` or `sk_live_` into GitHub Actions CI or local `.env*` files.
   - Verify before production promotion that Vercel Production `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` starts with `pk_live_` and `CLERK_SECRET_KEY` starts with `sk_live_` (never `pk_test_` / `sk_test_`), and that HTML served at `https://sculra.com/` contains zero references to `clerk.accounts.dev`.
2. **Webhook Secret Isolation:**
   - Development/Staging and Production Clerk instances emit distinct Svix signatures; cross-wired `CLERK_WEBHOOK_SECRET` values fail `wh.verify()` with HTTP `400`, preventing dev events from mutating production `profiles`/`organizations`.
3. **Supabase JWT Issuer Separation:**
   - Configure Production Supabase Third-Party Auth exclusively for the production Clerk domain (`clerk.sculra.com`) during production cutover (or keep dev test projects strictly separate from `vycrimzpywqyjhtvvuax`), so JWTs minted by `full-lamprey-2789.clerk.accounts.dev` are rejected by production Supabase (`401`).
4. **Startup Fail-Fast Recommendation (Future Code Hardening):**
   - Currently `frontend/lib/env.ts` checks presence of `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY`, and `validateEnv()` is only self-invoked when the module is imported (only `frontend/tests/` imports `env.ts` or wait—`env.ts:97` runs at module load if imported, though app routes do not import `lib/env.ts` directly). Adding an explicit Vercel Production boot/build assertion rejecting `pk_test_` / `sk_test_` when `VERCEL_ENV === 'production'` is recommended before public launch.
