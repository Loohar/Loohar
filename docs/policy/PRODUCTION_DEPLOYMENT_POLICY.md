# Loohar production deployment policy

Owner: Loohar LLC. Applies to every production release. Version 1, 2026-12-03.

## 1. Source control
- Separate development, staging and production environments. Production deploys only from `main`.
- Work happens on isolated feature branches and worktrees. Never force-push `main`; never overwrite unrelated work.
- `main` accepts only commits whose GitHub CI run succeeded. Releases are identified by exact commit SHA.
- Commit messages are professional and describe the change. Git history is never rewritten to change authorship.
- Each release records its dependencies (migrations, environment variables, other services).

## 2. Engineering standards
Clean modular code, consistent naming, input validation, explicit error handling, secure configuration, automated tests, accurate documentation, accessible and responsive interfaces, reliable logging without sensitive data. Remove unused code, debug output, hard-coded credentials, placeholders, production mock data, unsupported claims and development-only routes from production builds.

## 3. Product voice
Source, interfaces, metadata and customer material use Loohar branding and professional terminology. They carry no tool branding, prompt fragments, transcripts or agent notes. Legally required attribution, third-party licences, genuine audit records and authorship history are preserved.

## 4. Security gates (all must pass; unresolved critical findings block release)
Authentication, authorization and role checks, multi-factor authentication, tenant isolation, least privilege, API security, sessions, input validation, rate limiting, dependency audit, secret scan, encryption, mobile credential storage, financial integrity, audit logging, sensitive-data handling. Guidance: OWASP, NIST, CIS Controls, PCI DSS responsibilities. No certification is claimed without evidence.

## 5. Database and migrations
Recovery assessment (required, recorded in the release record): list every table the release or its code touches. For each, count rows inserted, updated and deleted since the latest backup (created/updated timestamps, plus delete evidence from audit records, row counts compared with the backup, or application logs). A backup that predates changes to financial or customer tables is treated as stale and a fresh recovery point (manual backup, or a logical export of the affected tables) is taken before migrating. Verify the application rollback target still runs against the migrated schema (additive changes only, or a documented compatibility reason). A backup is never restored over newer transactions without separate approval.
Before any production migration: verify the project identity, review every migration, confirm a backup exists and record its timestamp, confirm point-in-time recovery state, assess compatibility and data loss, test on staging, document rollback. Destructive operations, account disabling, financial-history changes and privilege changes need separate written approval.

## 6. Financial and operational integrity
Cash, refunds, corrections, drawer, end of day, order changes, duplicate prevention, receipts, kitchen display, offline recovery, sync, reporting and tenant isolation are verified before release. Card processing and offline card payments are enabled only after verification. No unverified tax calculation is presented as accurate; paid tax integrations need approval.

## 7. Procedure
1. Verify scope and the candidate SHA. 2. Confirm CI, local gates and staging certification on that exact SHA. 3. Review migrations. 4. Verify and record backup and recovery. 5. Prepare release notes. 6. Confirm production configuration. 7. Assess operational impact; avoid restaurant peak hours. 8. Fast-forward `main`. 9. Deploy the SHA to the API. 10. Verify the deployed SHA. 11. Smoke-test health, database, authentication, authorization, tenant isolation, financial workflow, sitemap and search visibility. 12. Monitor errors and availability. 13. Record the outcome. 14. Roll back if acceptance criteria fail: redeploy the previous API SHA; use the hosting provider's instant rollback for the web.
A release is not successful until step 11 is complete.

## 8. Approvals
Separate explicit approval is required for: public App Store or Google Play release, destructive production SQL, new financial commitments or paid memberships, legal agreement acceptance, broad administrative permissions, destructive infrastructure changes. Internal testing distribution and staging work do not need it.

## 9. Mobile
Internal builds connect only to staging. Production builds use verified production configuration and contain no staging endpoints or credentials. Store declarations match actual behavior.
