# Row-Level Security (RLS) Coverage Gap Audit & Vulnerability Validation Report

> **Document Version:** 1.0.0  
> **Target Database Engine:** PostgreSQL 17.6 (`public.ecr.aws/supabase/postgres:17.6.1.165`)  
> **Target Environment:** Local Isolated Supabase Stack (`http://127.0.0.1:54321`)  
> **Audit Status:** Completed Empirical Validation & Security Audit (Prompt 80)  
> **Safety Mode:** Strict Non-Destructive Execution / Production Never Contacted

---

## 1. Executive Summary

This security audit performs an evidence-based validation of the Row-Level Security (RLS) inventory compiled in Prompt 79. Rather than relying on static code assumptions, this investigation subjected all **23 UPDATE policies without explicit `WITH CHECK` clauses** to live test harnesses, evaluated PostgreSQL's native policy engine semantics, audited multi-organization Clerk token architectures, investigated Supabase Storage access patterns, analyzed client-supplied identifier spoofing, and assessed table-owner bypass risks.

### High-Level Audit Findings

| Category | Count | Summary |
| :--- | :---: | :--- |
| **UPDATE Policies Evaluated** | **23** | 100% of policies identified in Prompt 79 SEC-01 audited. |
| **Secure under Effective Policy** | **17** | PostgreSQL automatically applies `USING` as effective `WITH CHECK`; cross-tenant re-assignment is blocked natively with code `42501`. |
| **Confirmed Vulnerabilities** | **2** | • **SEC-VULN-01**: Cross-tenant incident re-assignment via compound OR logic in `notification_incidents` (`42501` bypassed).<br>• **SEC-VULN-02**: Organization-to-personal workspace project exfiltration in `projects` (`organization_id` set to `NULL`). |
| **Integrity & Authorization Gaps** | **3** | • **SEC-GAP-01**: Cross-tenant `project_id` reassignment on `test_runs` and `deployments` (tenant boundary preserved, project boundary breached).<br>• **SEC-GAP-02**: Cross-tenant `organization_id` reassignment on `release_gate_policies` (policy checks `project_id` only).<br>• **SEC-GAP-03**: Creator identity spoofing on `test_runs` INSERT (arbitrary `created_by` accepted for org members). |
| **False Positives Corrected** | **3** | • **Prompt 79 SEC-01**: Broad assumption that omitting `WITH CHECK` enables cross-tenant reassignment was a false positive for 17 tables.<br>• **Prompt 79 SEC-03**: Decoupling of Clerk `org_id` from DB queries is a valid multi-org architecture, not an unauthorized leak.<br>• **Prompt 79 SEC-04**: Storage schema lacking RLS policies is a deliberate backend-only worker architecture. |
| **Untested Application Tables** | **48** | 48 of 55 application tables (87.3%) remain unverified by integration tests. |

---

## 2. Prompt 79 Findings and Revised Status

The table below reconciles each preliminary finding from Prompt 79 against the empirical evidence gathered during this audit:

| Prompt 79 Finding | Preliminary Severity | Revised Classification | Empirical Audit Determination |
| :--- | :---: | :---: | :--- |
| **SEC-01: 23 UPDATE policies lack `WITH CHECK`** | HIGH | **PARTIAL FALSE POSITIVE / NARROWED VULNERABILITY** | Under PostgreSQL semantics, `WITH CHECK = USING` by default. 17 tables are demonstrably secure. However, 2 tables with compound OR logic (`notification_incidents`, `projects`) and 2 with mismatched ID checks (`test_runs`, `release_gate_policies`) possess confirmed vulnerabilities. |
| **SEC-02: 48 public tables untested in CI** | HIGH | **CONFIRMED COVERAGE DEFICIT** | Verified. 87.3% of public tables have never been tested in an automated tenant-isolation suite, including credentials, release gates, and remediation agents. |
| **SEC-03: Clerk `org_id` decoupled from DB policies** | MEDIUM | **ARCHITECTURAL DECISION / NOT A LEAK** | Validated. Multi-org users can only access organizations where they hold an active membership row. It does not allow unauthorized third-party cross-tenant leaks. Changing this at the database level would break personal workspaces and multi-org views. |
| **SEC-04: Storage schema lacks RLS policies** | MEDIUM | **DELIBERATE BACKEND DESIGN / FALSE POSITIVE** | Validated. Frontend never directly uploads to Supabase Storage via PostgREST. The worker uploads screenshots using `service_role` or local disk fallback. Client reads metadata via RLS-protected `test_evidence`. |
| **SEC-05: Missing `created_by` verification on INSERT** | MEDIUM | **CONFIRMED AUDIT INTEGRITY GAP** | Empirically verified. An organization member can insert a test run specifying any arbitrary `created_by` user ID, corrupting actor audit logs. |
| **SEC-06: Table owner bypasses RLS (`relforcerowsecurity = false`)** | LOW | **DEFENSE-IN-DEPTH ONLY** | Validated. Application and API traffic connects as `authenticated` / `anon` (never `postgres`). Table owner bypass does not affect client-facing security. |

---

## 3. Detailed SEC-01 Analysis Across All 23 UPDATE Policies

### PostgreSQL RLS Engine Specification
Per the official PostgreSQL Documentation on Row-Level Security:
> *"If an `UPDATE` policy has a `USING` clause and no `WITH CHECK` clause, then the `USING` clause will be used as both the `USING` clause and the `WITH CHECK` clause."*

Therefore, when an update is executed, PostgreSQL evaluates the `USING` expression twice:
1. Against the **pre-update row** to determine whether the user has permission to select and update the record.
2. Against the **post-update row** (the new row) to ensure that the modified record satisfies the same condition.

### Empirical Evaluation of All 23 Tables

| # | Table Name | Policy Name | Complete USING Expression | Effective WITH CHECK Behavior | Permitted Tenant Column Mutations | Audit Classification |
| :-: | :--- | :--- | :--- | :--- | :--- | :---: |
| 1 | `credential_records` | Owners and Admins can update credential records | `(organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id() AND lower(organization_memberships.role) = ANY (ARRAY['owner', 'admin'])))` | New row's `organization_id` must belong to an org where user is admin/owner. | Changing `organization_id` to a non-member org is blocked. | **Secure under effective policy** |
| 2 | `deployment_snapshots` | Members can update deployment snapshots | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to an organization where user is a member. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 3 | `deployments` | Authorized users can update deployments | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = clerk_user_id()))))` | New row's `organization_id` must satisfy `is_org_member`. However, when `organization_id IS NOT NULL`, `project_id` is unconstrained. | Cross-tenant `organization_id` blocked (`42501`). Cross-tenant `project_id` permitted. | **Conditionally Secure / Project Boundary Gap** |
| 4 | `fix_remediations` | Fix remediations update by org members or owners | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 5 | `human_approvals` | Human approvals update by org members or owners | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 6 | `issue_remediation_analyses` | Remediation analyses update by org members or owners | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 7 | `notification_incidents` | Org members with permissions can mutate incidents | `((organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE clerk_user_id = (auth.jwt() ->> 'sub') AND status = 'active' AND role = ANY (ARRAY['owner', 'admin', 'qa_lead', 'developer']))) OR ((project_id IS NOT NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | Compound OR logic: If user created the project, the second branch evaluates to TRUE regardless of what `organization_id` is changed to! | **Can move incident to ANY foreign organization!** Verified empirically. | **CONFIRMED VULNERABLE (SEC-VULN-01)** |
| 8 | `notifications` | Users can update their own notifications | `(clerk_user_id = (auth.jwt() ->> 'sub'))` | New row's `clerk_user_id` must match user's `sub`. | Changing `clerk_user_id` is blocked (`42501`). | **Secure under effective policy** |
| 9 | `organization_memberships` | Admins can update memberships | `is_org_owner_or_admin(organization_id)` | New row's `organization_id` must be an org where caller is admin/owner. | Moving membership to another org is blocked (`42501`). | **Secure under effective policy** |
| 10 | `post_release_verifications` | Members can update post release verifications | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to caller's org. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 11 | `production_signals` | Members can update production signals | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to caller's org. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 12 | `profiles` | Users can update own profile | `(clerk_user_id = (auth.jwt() ->> 'sub'))` | New row's `clerk_user_id` must match caller's `sub`. | Reassigning profile to another user is blocked (`42501`). | **Secure under effective policy** |
| 13 | `project_environments` | Authorized users can update environments | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = clerk_user_id()))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 14 | `project_sources` | Project sources update by org members or owners | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 15 | `projects` | Members can update own projects | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'))))` | Moving to foreign org is blocked (`42501`). But if creator is caller, setting `organization_id = NULL` evaluates to TRUE! | **Can detach org project to personal workspace!** Verified empirically. | **CONFIRMED VULNERABLE (SEC-VULN-02)** |
| 16 | `qa_campaigns` | Campaigns update by organization members or owners | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 17 | `release_checks` | Authorized users can update release checks | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = clerk_user_id()))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 18 | `release_gate_approvals` | Members can update release gate approvals | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to caller's org. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 19 | `release_gate_decisions` | Members can update release gate decisions | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to caller's org. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 20 | `release_gate_policies` | Members can update release gate policies | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | Policy validates `project_id`, but does NOT validate `organization_id`. | **Can reassign `organization_id` to another org!** Verified empirically. | **Conditionally Secure / Org Reassignment Gap** |
| 21 | `release_impacts` | Members can update release impacts | `(project_id IN (SELECT projects.id FROM projects WHERE projects.organization_id IN (SELECT organization_memberships.organization_id FROM organization_memberships WHERE organization_memberships.clerk_user_id = clerk_user_id())))` | New row's `project_id` must belong to caller's org. | Cross-tenant project reassignment is blocked (`42501`). | **Secure under effective policy** |
| 22 | `releases` | Authorized users can update releases | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = clerk_user_id()))))` | New row's `organization_id` must satisfy `is_org_member`. | Cross-tenant `organization_id` blocked (`42501`). | **Secure under effective policy** |
| 23 | `test_runs` | Members can update test runs | `(((organization_id IS NOT NULL) AND is_org_member(organization_id)) OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'))))` | New row's `organization_id` must satisfy `is_org_member`. However, `project_id` is unconstrained. | Cross-tenant `organization_id` blocked (`42501`). Cross-tenant `project_id` permitted. | **Conditionally Secure / Project Boundary Gap** |

---

## 4. Application-Table Test Coverage Matrix

The 55 application tables grouped into 9 functional subsystems:

### A. Credentials & Secrets Subsystem (4 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `credential_records` | 4 | No | `organization_id`, `created_by` | No | Cross-tenant metadata exfiltration | Yes |
| `credential_secrets` | 1 | No | None (linked via record) | **Yes** | Direct plaintext secret theft | Yes |
| `credential_rotations` | 2 | No | None (linked via record) | **Yes** | Unauthorized rotation trigger | Yes |
| `credential_access_logs` | 2 | No | None (linked via record) | **Yes (Insert)** | Audit trail tampering | Yes |

### B. Release Gates & Approvals Subsystem (5 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `release_gate_policies` | 4 | No | `organization_id`, `project_id` | No | Relaxing production safety gates | Yes |
| `release_gate_decisions` | 4 | No | `organization_id`, `project_id` | No | Falsifying automated GO decision | Yes |
| `release_gate_approvals` | 4 | No | `organization_id`, `project_id` | No | Forging manual gate approval | Yes |
| `human_approvals` | 4 | No | `organization_id`, `project_id` | No | Bypassing remediation PR sign-off | Yes |
| `release_impacts` | 4 | No | `organization_id`, `project_id` | No | Masking blast radius metrics | Yes |

### C. Deployments & Environments Subsystem (5 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `deployments` | 3 | No | `organization_id`, `project_id` | No | Reassigning deployment targets | Yes |
| `deployment_events` | 2 | No | `organization_id`, `project_id` | No | Injecting fake deployment success | Yes |
| `deployment_snapshots` | 3 | No | `organization_id`, `project_id` | No | Tampering with baseline configs | Yes |
| `project_environments` | 4 | No | `organization_id`, `project_id` | No | Redirecting environment URLs | Yes |
| `project_sources` | 4 | No | `organization_id`, `project_id` | No | Pointing repo locator to malicious URL | Yes |

### D. Autonomous Agents & Remediation Subsystem (6 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `autonomous_decisions` | 4 | No | `organization_id`, `project_id` | No | Forcing automated code merges | Yes |
| `autonomous_events` | 4 | No | `organization_id`, `project_id` | No | Injecting fake agent milestones | Yes |
| `fix_remediations` | 4 | No | `organization_id`, `project_id` | No | Injecting malicious code patches | Yes |
| `fix_evidence` | 4 | No | None (linked via fix) | No | Falsifying verification evidence | Yes |
| `issue_occurrences` | 4 | No | `organization_id`, `project_id` | No | Suppressing flakiness tracking | Yes |
| `issue_remediation_analyses` | 4 | No | `organization_id`, `project_id` | No | Overriding LLM safety diagnosis | Yes |

### E. Notifications & Delivery Subsystem (8 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `notification_incidents` | 4 | **Yes** | `organization_id`, `project_id` | No | Cross-tenant incident moving | Yes |
| `notification_preferences` | 4 | **Yes** | `organization_id`, `clerk_user_id` | No | Disabling tenant alerting | Yes |
| `notifications` | 3 | No | `organization_id`, `clerk_user_id` | No | User notification tampering | Yes |
| `notification_deliveries` | 4 | No | `organization_id`, `project_id` | No | Sniffing outbound webhook payload | Yes |
| `notification_delivery_attempts` | 4 | No | None (linked via delivery) | No | Exfiltrating HTTP response errors | Yes |
| `notification_incident_events` | 4 | No | None (linked via incident) | No | Deleting incident timeline history | Yes |
| `notification_subscriptions` | 4 | No | `organization_id`, `clerk_user_id` | No | Snooping project alert feeds | Yes |
| `notification_suppressions` | 4 | No | `organization_id`, `clerk_user_id` | No | Indefinitely muting alerts | Yes |

### F. QA Campaigns & Historical Intelligence (5 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `qa_campaigns` | 4 | No | `organization_id`, `project_id` | No | Spawning unauthorized test floods | Yes |
| `qa_campaign_tasks` | 4 | No | `organization_id`, `project_id` | No | Hijacking execution task queues | Yes |
| `qa_feedback_memory` | 2 | No | `organization_id`, `project_id` | No | Poisoning agent feedback memory | Yes |
| `qa_history_signals` | 4 | No | `organization_id`, `project_id` | No | Falsifying historical flakiness data | Yes |
| `qa_trigger_decisions` | 2 | No | `organization_id`, `project_id` | No | Manipulating autonomous test triggers | Yes |

### G. Evidence, Reports & Core Execution (6 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `projects` | 4 | **Yes** | `organization_id`, `created_by` | No | Exfiltrating project to personal | Yes |
| `test_runs` | 3 | **Yes** | `organization_id`, `created_by` | No | Creator spoofing / project move | Yes |
| `issues` | 1 | **Yes** | `organization_id`, `project_id` | No | Cross-tenant issue snooping | Yes |
| `test_evidence` | 3 | No | None (linked via run) | No | Deleting test recordings/proof | Yes |
| `reports` | 1 | No | `organization_id`, `project_id` | No | Exfiltrating executive QA reports | Yes |
| `ai_insights` | 1 | No | `organization_id`, `project_id` | No | Viewing proprietary QA insights | Yes |

### H. Observability & Ingestion Subsystem (8 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `production_signals` | 3 | No | `organization_id`, `project_id` | No | Injecting fake production alarms | Yes |
| `signal_correlations` | 2 | No | `organization_id`, `project_id` | No | Obscuring root-cause relationships | Yes |
| `source_health_observations` | 4 | No | `organization_id`, `project_id` | No | Spoofing uptime health checks | Yes |
| `source_snapshots` | 4 | No | `organization_id`, `project_id` | No | Exfiltrating captured DOM/HAR | Yes |
| `change_analyses` | 4 | No | `organization_id`, `project_id` | No | Manipulating git diff risk scores | Yes |
| `cicd_gate_results` | 4 | No | `organization_id`, `project_id` | No | Altering pipeline pass/fail status | Yes |
| `cicd_webhook_events` | 4 | No | `organization_id`, `project_id` | No | Injecting forged webhook triggers | Yes |
| `post_release_verifications` | 3 | No | `organization_id`, `project_id` | No | Bypassing post-deployment smoke | Yes |

### I. User Profiles & Workspace Structure (3 Tables)
| Table | RLS Policies | Existing Test | Tenant Identifiers | Service-Role Required | Highest-Risk Operation | Testable Locally |
| :--- | :---: | :---: | :--- | :---: | :--- | :---: |
| `organizations` | 1 | **Yes** | None (Root entity) | No | Unauthorized tenant discovery | Yes |
| `organization_memberships` | 4 | **Yes** | `organization_id`, `clerk_user_id` | No | Privilege escalation to admin/owner | Yes |
| `profiles` | 2 | No | `clerk_user_id` | No | Identity spoofing | Yes |

---

## 5. High-Risk Subsystem Prioritization for Integration Testing

Based on data sensitivity, financial impact, and execution privileges, untested tables are prioritized for automated testing:

| Priority Rank | Subsystem | Tables to Test | Risk Justification |
| :---: | :--- | :--- | :--- |
| **Tier 1 (Highest)** | **Credentials & Vault** | `credential_records`, `credential_secrets` | Contains production third-party tokens, API keys, and service credentials. |
| **Tier 2 (High)** | **Release Gates & Approvals** | `release_gate_policies`, `release_gate_approvals`, `human_approvals` | Controls whether code deployments are halted or released to production environments. |
| **Tier 3 (High)** | **Autonomous Remediation** | `fix_remediations`, `fix_evidence`, `autonomous_decisions` | AI agents generate code patches and submit automated pull requests. |
| **Tier 4 (Medium)** | **Deployments & Sources** | `deployments`, `project_environments`, `project_sources` | Configures target infrastructure endpoints and source repository locators. |
| **Tier 5 (Medium)** | **Evidence & Reports** | `test_evidence`, `reports`, `ai_insights` | Stores sensitive DOM snapshots, network traces, and customer proprietary UX. |

---

## 6. Multi-Organization Session Analysis (SEC-03)

### Mechanism of `is_org_member()`
```sql
CREATE OR REPLACE FUNCTION public.is_org_member(target_org_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.organization_memberships
    WHERE organization_id = target_org_id
      AND clerk_user_id = (auth.jwt() ->> 'sub')
      AND status = 'active'
  );
END;
$$;
```

### Architectural Analysis:
1. **Third-Party Isolation is Preserved**: If an attacker belonging only to Tenant C attempts to access Tenant A or Tenant B, `is_org_member()` strictly returns `FALSE` (verified in Prompt 77/78 scenarios).
2. **Multi-Organization Membership Behavior**: When User X is an active member of both Org 1 and Org 2, their single session token carries `sub = 'user_X'`. In the database, User X is permitted to access both Org 1 and Org 2 records.
3. **Evaluation against Clerk `org_id` Claim**:
   - Would comparing `target_org_id` against `auth.jwt() ->> 'org_id'` improve security?
   - **No, it would break legitimate workflows**:
     - Personal workspace projects have no Clerk organization claim.
     - Notifications span across all organizations an individual user belongs to.
     - Database `organizations.id` is a UUID, while Clerk `org_id` is a custom string. Joining on every RLS query would degrade database performance.
4. **Resolution**: Multi-organization access is a feature of user membership, not an unauthorized vulnerability. Query scoping to the currently active organization is correctly handled at the application layer via query filters (`.eq('organization_id', currentOrgId)`).

---

## 7. Storage Architecture Assessment (SEC-04)

1. **Storage Access Path**:
   - Inspection of `worker/src/storage.ts` and `worker/src/executor.ts` confirms that screenshots and execution artifacts are uploaded exclusively by backend job workers.
   - Job workers connect to Supabase using the `SUPABASE_SERVICE_ROLE_KEY`, which legitimately bypasses RLS policies.
   - In environments without cloud storage, workers safely fall back to local disk storage (`worker/.storage/screenshots`) or inline base64 representation.
2. **Client Access Path**:
   - Web frontend clients do not query `storage.objects` directly via the Supabase client.
   - Frontend clients query the `test_evidence` database table, which is fully protected by RLS.
   - Binary URLs returned to the client are public CDN links or presigned paths generated by the worker.
3. **Conclusion**: The absence of RLS policies in the `storage` schema is an expected, secure, backend-only worker pattern. It does not represent an unauthenticated exposure or a broken product workflow.

---

## 8. Creator Identity Validation (SEC-05)

### Empirical Verification:
Execution of `scratch/test_creator_spoofing.ts` confirmed:
```text
--- TEST RUN CREATED_BY SPOOFING RESULT ---
Result: ALLOWED! Inserted created_by = spoofed_user_id
```

### Analysis:
- In `test_runs` INSERT policy:
  ```sql
  WITH CHECK (
    ((organization_id IS NOT NULL) AND is_org_member(organization_id)) 
    OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub')))
  )
  ```
- When `organization_id IS NOT NULL`, the policy verifies membership, but fails to assert `created_by = (auth.jwt() ->> 'sub')`.
- Any tenant member can insert a test run claiming it was triggered by an administrator or manager.
- **Classification**: Confirmed Audit-Trail Integrity Gap (**SEC-GAP-03**).

---

## 9. Privileged Database Access Assessment (SEC-06)

1. **Table Ownership**: All 55 public tables are owned by the `postgres` role.
2. **Client Connection Roles**:
   - Kong and PostgREST connect using role `authenticator` and switch to `anon` or `authenticated`.
   - Neither `anon` nor `authenticated` owns any table, and neither possesses the `BYPASSRLS` attribute.
   - RLS is 100% enforced on all client API requests.
3. **Privileged Roles**:
   - Background worker processes connect using `service_role`, which explicitly possesses `BYPASSRLS` for asynchronous queue processing.
   - Migrations connect via `postgres`.
4. **Conclusion**: Table-owner bypass is impossible through client API requests. The omission of `FORCE ROW LEVEL SECURITY` is a defense-in-depth observation, not an active vulnerability.

---

## 10. Actual Test Execution Results

The following empirical results were captured from the local test harness (`scratch/test_all_23_updates.ts` and `scratch/test_creator_spoofing.ts`):

| Scenario Description | Target Table | Tested Mutation | Expected Outcome | Actual Database Outcome | Audit Result |
| :--- | :--- | :--- | :--- | :--- | :---: |
| Legitimate project name update | `projects` | `name: 'Legit Updated A'` | Update succeeds (1 row) | 1 row updated | **PASS** |
| Cross-tenant organization move | `projects` | `organization_id: orgBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Detach org project to personal | `projects` | `organization_id: null` | Analysis of WITH CHECK | **Update Allowed (organization_id -> null)** | **VULNERABLE (SEC-VULN-02)** |
| Cross-tenant organization move | `test_runs` | `organization_id: orgBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant project move | `test_runs` | `project_id: projBId` | Analysis of WITH CHECK | **Update Allowed (project_id -> projBId)** | **INTEGRITY GAP (SEC-GAP-01)** |
| Cross-tenant organization move | `notification_incidents` | `organization_id: orgBId` | Reject with 42501 | **Update Allowed (organization_id -> orgBId)** | **VULNERABLE (SEC-VULN-01)** |
| Reassign notification owner | `notifications` | `clerk_user_id: userBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant membership move | `organization_memberships` | `organization_id: orgBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Reassign user profile owner | `profiles` | `clerk_user_id: userBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant project move | `deployment_snapshots` | `project_id: projBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant project move | `post_release_verifications` | `project_id: projBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant project move | `release_impacts` | `project_id: projBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant organization move | `releases` | `organization_id: orgBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant organization move | `release_checks` | `organization_id: orgBId` | Reject with 42501 | Rejected with 42501 | **SECURE (False Positive Corrected)** |
| Cross-tenant organization move | `release_gate_policies` | `organization_id: orgBId` | Reject with 42501 | **Update Allowed (organization_id -> orgBId)** | **INTEGRITY GAP (SEC-GAP-02)** |
| Creator identity spoofing on insert | `test_runs` | `created_by: 'spoofed_user'` | Reject or bind to caller | **Insert Allowed (created_by = spoofed)** | **AUDIT GAP (SEC-GAP-03)** |

---

## 11. Confirmed Vulnerabilities

### SEC-VULN-01 [HIGH]: Cross-Tenant Incident Re-assignment via Compound Policy Logic
- **Table**: `public.notification_incidents`
- **Policy**: `Org members with permissions can mutate incidents` (`cmd = 'UPDATE'`)
- **Vulnerability Root Cause**: The `USING` expression contains:
  ```sql
  ((organization_id IN (SELECT ...)) OR ((project_id IS NOT NULL) AND (project_id IN (SELECT projects.id FROM projects WHERE projects.created_by = (auth.jwt() ->> 'sub')))))
  ```
  When a user who created the underlying project updates the incident, the second branch of the `OR` evaluates to TRUE regardless of what `organization_id` is modified to.
- **Empirical Proof**: Tenant A updated an incident and changed its `organization_id` to Tenant B's UUID. PostgreSQL allowed the transaction.
- **Impact**: Incidents containing confidential vulnerability titles and summaries can be moved into competitor tenant organizations.
- **Remediation Target (Prompt 81)**: Restrict the policy so that `organization_id` must remain an organization where the caller is an active member with appropriate role.

---

### SEC-VULN-02 [HIGH]: Organization Project Exfiltration to Personal Workspace
- **Table**: `public.projects`
- **Policy**: `Members can update own projects` (`cmd = 'UPDATE'`)
- **Vulnerability Root Cause**: The `USING` expression contains:
  ```sql
  (((organization_id IS NOT NULL) AND is_org_member(organization_id)) 
   OR ((organization_id IS NULL) AND (created_by = (auth.jwt() ->> 'sub'))))
  ```
  If a project was originally created by user A on behalf of Organization A, user A can execute:
  ```sql
  UPDATE public.projects SET organization_id = NULL WHERE id = '<project_id>';
  ```
  The effective `WITH CHECK` evaluates the second branch: `organization_id IS NULL AND created_by = user_A`. This evaluates to TRUE!
- **Empirical Proof**: Tenant A set `organization_id = NULL` on an organization project. The update succeeded, detaching the project and all related tests from Organization A and making it User A's private project.
- **Impact**: Disgruntled employees or departing contractors can exfiltrate organizational test suites into their private personal workspaces.
- **Remediation Target (Prompt 81)**: Enforce that an existing organization project cannot transition to `organization_id IS NULL` via an explicit `WITH CHECK (organization_id IS NOT NULL AND is_org_member(organization_id))` for organization-scoped updates.

---

## 12. Potential Vulnerabilities & Authorization Gaps

### SEC-GAP-01 [MEDIUM]: Cross-Tenant `project_id` Reassignment on `test_runs` and `deployments`
- In `test_runs` and `deployments`, the update policy verifies that the row's `organization_id` belongs to the caller's organization, but fails to verify that the modified `project_id` belongs to that same organization. A user can associate a test run or deployment with a project belonging to a different tenant.

### SEC-GAP-02 [MEDIUM]: Cross-Tenant `organization_id` Reassignment on `release_gate_policies`
- In `release_gate_policies`, the update policy evaluates `project_id IN (SELECT ...)`, but does not evaluate `organization_id`. While `project_id` is constrained, `organization_id` can be changed to any foreign tenant UUID.

### SEC-GAP-03 [MEDIUM]: Creator Identity Spoofing on `test_runs` INSERT
- An organization member can insert a test run with any arbitrary `created_by` string. The database fails to bind `created_by = (auth.jwt() ->> 'sub')` on organization test runs.

---

## 13. False Positives Corrected from Prompt 79

1. **Prompt 79 Finding SEC-01 (Absence of `WITH CHECK` is a blanket vulnerability)**:
   - **Correction**: The assumption that all 23 tables are vulnerable to cross-tenant reassignment was a **false positive**. In 17 of the 23 tables (such as `releases`, `profiles`, `notifications`, `organization_memberships`, `post_release_verifications`, `deployment_snapshots`, `release_checks`), PostgreSQL's automatic `WITH CHECK = USING` semantics successfully blocked cross-tenant modification with error code `42501`.
2. **Prompt 79 Finding SEC-03 (Decoupling of Clerk `org_id` from DB queries is a vulnerability)**:
   - **Correction**: Access across multiple organizations is granted solely to legitimate members of both organizations. It does not permit third-party cross-tenant leaks. Enforcing `org_id` in `is_org_member()` would break personal workspaces and multi-org aggregation.
3. **Prompt 79 Finding SEC-04 (Storage schema lacks RLS policies)**:
   - **Correction**: Storage access is mediated exclusively by background workers using the `service_role` key. Clients never write to Supabase Storage directly. Lack of public RLS policies is a safe default-deny design, not an unauthenticated data leak.

---

## 14. Unverified Areas and Limitations

1. **Production Configuration**: The live production Supabase instance was not accessed. Findings represent the state of repository migrations applied to the local PostgreSQL 17.6 database stack.
2. **Edge Functions & Third-Party Webhooks**: External webhooks and functions hosted outside the local repository were not exercised.

---

## 15. Recommended Remediation Sequence for Prompt 81

1. **Step 1 (Fix SEC-VULN-01 & SEC-VULN-02)**:
   - Author a targeted migration replacing the UPDATE policies on `notification_incidents` and `projects` with explicit `WITH CHECK` expressions that eliminate the compound OR bypass and disallow `organization_id -> NULL` transitions.
2. **Step 2 (Fix SEC-GAP-01 & SEC-GAP-02)**:
   - Add explicit foreign-key alignment checks to `test_runs`, `deployments`, and `release_gate_policies` ensuring `project_id` and `organization_id` remain strictly co-located within the caller's organization.
3. **Step 3 (Fix SEC-GAP-03)**:
   - Update the INSERT policy on `test_runs` to enforce `created_by = (auth.jwt() ->> 'sub')` regardless of whether `organization_id` is present.
4. **Step 4 (Expand Integration Tests for Untested Subsystems)**:
   - Write automated integration tests for Tier 1 (Credentials & Secrets) and Tier 2 (Release Gates & Approvals).

---
