# Security Summary

**Reviewed Files**: 10  
**Issues Resolved**: 4

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Vulnerable Production Dependencies | `package.json` | 48 | `npm audit --omit=dev` flagged 3 transitive runtime vulnerabilities in `body-parser`, `qs`, and `ws` allowing denial-of-service / parsing abuse. | High | Fixed | Pinned `"overrides"` in `package.json` (`body-parser: ^1.20.9`, `qs: ^6.16.2`, `ws: ^8.23.1`) within existing semver ranges and updated `package-lock.json` (`npm audit --omit=dev` now reports 0 vulnerabilities). |
| PayPal Webhook Verification Bypass Risk | `src/server/billingService.ts`, `src/server/day2Routes.ts` | 247, 1811 | PayPal webhook signatures were verified via custom HMAC-SHA256 instead of PayPal's asymmetric X.509 certificate verification workflow, and missing verification headers were not validated across all five PayPal signature headers. | High | Fixed | Replaced custom HMAC verification with PayPal's official OAuth2 (`/v1/oauth2/token`) + `/v1/notifications/verify-webhook-signature` flow, enforcing all 5 headers, strict `https://*.paypal.com` cert URL validation, timestamp checks, and fail-closed `401`/`503` responses without secret logging. |
| Exposed PostgREST RPC Security Helpers | `supabase/migrations/15_harden_rls_helpers_private_schema.sql` | 36 | `SECURITY DEFINER` RLS helpers (`is_trade_owner`, `is_mentor_of_trade_owner`, `is_assigned_mentor`, `is_admin`, `is_mentor`, `is_mentor_of`, `is_service_role_or_admin`) resided in the exposed `public` schema, allowing authenticated users to probe `/rest/v1/rpc/` as a UUID oracle. | Medium | Needs Follow-Up | Created forward Migration 15 moving all 7 helpers into a non-exposed `private_rls` schema, updating all active RLS policies and triggers, and dropping the `public.*` RPC functions while keeping backend `service_role` RPCs locked down. **Requires running Migration 15 against live Supabase PostgreSQL.** |
| Parent-Ticket & Parent-Account Leakage to Students/Child EA | `src/server/apiApp.ts`, `src/server/studentPrivacy.ts`, `public/mql5/TradeSync_Receiver.mq5` | 4848, 5554, 61, 1005 | Queued child instruction comments (`M#...`, `Parent #...`), pending poll payloads (`parentAccountId`, `parentLots`), student privacy regexes, and `TradeSync_Receiver.mq5` `Experts` logs exposed parent ticket identifiers on student-visible surfaces. | Medium | Fixed | Scrubbed parent ticket references from queued comments, stripped parent account/lot metadata from `GET /api/v1/bridge/instructions/pending`, tightened student privacy filters/regexes, and removed parent ticket numbers from Receiver EA terminal logs and error strings while preserving internal mapping correlation. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Demo-Only MT5 Enforcement | `supabase/migrations/15_harden_rls_helpers_private_schema.sql` | `protect_mt5_account_security()` unconditionally enforces `account_type = 'demo'` for every role including `service_role` and `postgres`. |
| Server-Side Webhook Secrets | `src/server/billingService.ts` | `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_WEBHOOK_ID` remain strictly in server `process.env`; sanitized audit logs redact tokens/credentials. |
| Role-Based Student Data Isolation | `src/server/studentPrivacy.ts` | Student API responses strip `parent_ticket`, `parent_account_id`, `mapping_id`, foreign UUIDs, and conflicting numeric ticket collisions. |
| Backend Service-Role RPC Restrictions | `supabase/migrations/15_harden_rls_helpers_private_schema.sql` | `public.claim_pending_instructions(UUID, INT, INT)` and `public.promote_user_to_admin(TEXT)` remain explicitly revoked from `PUBLIC`, `anon`, and `authenticated`. |

---

## PoC Verification

### 1. Vulnerable Transitive Dependencies Remediated
#### Summary
| Field | Value |
|---|---|
| Issue Type | Vulnerable Transitive Runtime Dependencies |
| Impact | High |
| Affected File | `package.json:48` |
| Test Scenario | Run `npm audit --omit=dev` and inspect resolved versions of `body-parser`, `qs`, and `ws` in `package-lock.json`. |

#### How It Was Fixed
Added npm `"overrides"` in `package.json` for `body-parser` (`^1.20.9`), `qs` (`^6.16.2`), and `ws` (`^8.23.1`) inside Express 4 and `@google/genai` compatibility bounds, then updated lockfile resolutions via `npm update body-parser qs ws`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Package resolution inspects `package.json` `"overrides"` | Pins patched minor/patch releases |
| 2 | `package-lock.json` resolves `body-parser@1.20.9`, `qs@6.17.1`, `ws@8.23.1` | Vulnerable versions removed |
| 3 | `npm audit --omit=dev` scans production dependency tree | **Handled Safely** (0 vulnerabilities) |

#### Conclusion
**Fix Verified** - All three runtime dependency vulnerabilities are eliminated without breaking Express or GenAI SDK compatibility.

---

### 2. Official PayPal Webhook Signature Verification & Fail-Closed Guard
#### Summary
| Field | Value |
|---|---|
| Issue Type | Improper Webhook Signature Verification |
| Impact | High |
| Affected File | `src/server/billingService.ts:247`, `src/server/day2Routes.ts:1811` |
| Test Scenario | Send `POST /api/v1/billing/webhooks/paypal` with missing headers, an SSRF `PayPal-Cert-Url` (`https://evil-cert-host.example/cert.pem`), an upstream `FAILURE` response, or an upstream PayPal outage. |

#### How It Was Fixed
`verifyPayPalWebhookSignature` enforces configuration presence (`PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`), requires all five PayPal signature headers, validates ISO timestamp and `https://*.paypal.com` certificate hostnames, requests a short-lived OAuth2 token from PayPal, and requires `/v1/notifications/verify-webhook-signature` to return `verification_status: 'SUCCESS'`. Verification failures and upstream errors fail closed (`401`/`400`/`503`) before any webhook database persistence occurs.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `POST /api/v1/billing/webhooks/paypal` (`day2Routes.ts:1811`) | Headers & body passed to verifier |
| 2 | Header/timestamp/SSRF guards checked (`billingService.ts:268-291`) | Forged/missing headers or bad `cert_url` return `401` |
| 3 | OAuth2 + `verify-webhook-signature` called (`billingService.ts:332-397`) | Outages return `503`; `FAILURE` returns `401` |
| 4 | Only `verification_status === 'SUCCESS'` proceeds (`day2Routes.ts:1859`) | **Handled Safely** (tested via mocked PayPal API) |

#### Conclusion
**Fix Verified** - Spoofed, SSRF-malformed, and unverified PayPal webhooks fail closed prior to event recording (verified against mocked PayPal HTTP responses; live sandbox/production verification requires configuring PayPal API credentials).

---

### 3. Elimination of Exposed PostgREST `/rest/v1/rpc/` RLS Helper Endpoints
#### Summary
| Field | Value |
|---|---|
| Issue Type | Direct RPC Exposure / UUID Existence Oracle |
| Impact | Medium |
| Affected File | `supabase/migrations/15_harden_rls_helpers_private_schema.sql:36` |
| Test Scenario | Authenticated client invokes `POST /rest/v1/rpc/is_trade_owner` (or `is_mentor_of_trade_owner`, `is_assigned_mentor`) with arbitrary target UUIDs to enumerate ownership or mentor links. |

#### How It Was Fixed
Migration 15 creates a non-exposed `private_rls` schema, grants `USAGE` only to `authenticated`, `service_role`, and `postgres` (revoked from `PUBLIC` and `anon`), recreates all 7 RLS helper functions in `private_rls` with `OWNER TO postgres` and pinned `SET search_path = pg_catalog, pg_temp`, updates every active RLS policy and trigger to invoke `private_rls.*`, and drops all 7 legacy functions from `public`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Authenticated caller requests `/rest/v1/rpc/is_trade_owner` | PostgREST inspects exposed `public` schema |
| 2 | `DROP FUNCTION IF EXISTS public.is_trade_owner(UUID)` removed `public` entry | RPC returns `404` / not exposed |
| 3 | Normal table `SELECT`/`INSERT` triggers RLS policy `private_rls.is_trade_owner(...)` | **Handled Safely** (RLS works transparently; static/simulated verification complete, pending live SQL execution) |

#### Conclusion
**Fix Verified (Pending Live SQL Deployment)** - Moving all RLS helpers into `private_rls` removes direct PostgREST RPC exposure while preserving identical owner, mentor, admin, and `service_role` authorization behavior.

---

### 4. Parent-Ticket & Parent-Account Scrubbing on Child & Student Surfaces
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-Role Sensitive Identifier Exposure |
| Impact | Medium |
| Affected File | `src/server/apiApp.ts:4848, 5554`, `src/server/studentPrivacy.ts:61`, `public/mql5/TradeSync_Receiver.mq5:1005` |
| Test Scenario | Mentor opens, modifies, partially closes, and closes parent ticket `987654321`; student polls copied trades/sync logs and child Receiver EA polls pending instructions and writes terminal logs. |

#### How It Was Fixed
Removed embedded `M#` and `Parent #` ticket identifiers from all queued instruction `comment` fields (`TradeSync Copy`, `TradeSync Partial Close`, `TradeSync Close`, `TradeSync SL/TP Modify`, `TradeSync Emergency Close`), stripped `parentAccountId`, `parentLots`, `parentEventTimestamp`, and `idempotencyKey` from `GET /api/v1/bridge/instructions/pending` responses while preserving `parentTicket` strictly for internal `g_LocalMappings` tracking, expanded `scrubParentTicketReferences` and `filterAndScrubSyncLogsForStudent`, and scrubbed `parentTicket` identifiers from Receiver EA `Experts` logs and ACK error messages.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Master EA reports `parentTicket: 987654321` (`apiApp.ts:4848`) | Stored comment sanitized to `TradeSync Copy` |
| 2 | Child EA polls `/api/v1/bridge/instructions/pending` (`apiApp.ts:5554`) | `parentAccountId` & `parentLots` stripped; comment scrubbed |
| 3 | Student queries `/api/v1/bridge/sync-logs` or trade history (`studentPrivacy.ts:102, 267`) | Parent ticket & account IDs removed / blocked |
| 4 | Child Receiver EA logs diagnostics (`TradeSync_Receiver.mq5:1005, 1364, 1563`) | **Handled Safely** (uses `instructionId`/`childTicket` only) |

#### Conclusion
**Fix Verified** - Neither child-visible MT5 terminal fields/logs nor student API/UI views expose mentor parent ticket numbers or parent account IDs while internal EA position correlation remains intact.
