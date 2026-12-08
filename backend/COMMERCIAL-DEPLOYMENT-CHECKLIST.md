# Commercial Air Ambulance (Stretcher / Wheelchair): deployment checklist

**Status: NOT approved for deployment. One launch blocker is open.**

- Completing this checklist is **not** deployment approval. Approval is a separate, explicit decision.
- No live integration (Bitrix24, Razorpay) and no production behaviour has been verified. The statements below come from the code and from tests that use no real database or outside service.

## Scope

In scope: Commercial Air Ambulance, Stretcher and Wheelchair travel types.

Out of scope: Vendor Portal, Corporate Medical Escort Lead, and any change to Private Charter.

## 1. Open launch blocker: production sharing of Commercial documents

- [ ] **Decision recorded:** how Commercial medical reports reach the Bitrix24 Deal in production, or whether launch proceeds without that.

What the code does today:

- Automatic sharing (`DOCUMENT_AUTO_SHARE`) **refuses to run under `NODE_ENV=production`**. Setting it does not enable production sharing.
- A SEPARATE, production-capable mechanism now exists for Commercial Stretcher only: `BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED` /
  `BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID` (see `.env.example`, `modules/bitrix/deal-document-auto-share.js`). It never checks
  `NODE_ENV` or `DATABASE_URL`, is OFF by default, and is hard-scoped to `commercialair_stretcher` (Wheelchair and Private Charter are untouched by
  it). It shares through the same `authorizeShare` as every other path here, so ownership, clean-scan, checksum, actual-Deal-link and
  duplicate-content rules are unchanged; it is recorded as the SYSTEM (audit `actorType: "system"`, `source: "document_auto_share"`), under the
  designated Admin account named by its own `ADMIN_ID` setting (re-verified on every run), never as an ordinary Admin-authorized share.
  **Turning it on is still a separate decision from completing this checklist**: it answers "how", it does not itself constitute the "decision
  recorded" checkbox above.
- An equivalent, fully INDEPENDENT mechanism exists for Commercial Wheelchair only: `BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ENABLED` /
  `BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ADMIN_ID`. Same rules as above, hard-scoped to `commercialair_wheelchair`; each mechanism's switch
  and Admin are separate, so one being off never affects the other. See "Wheelchair document auto-share activation" below.
- A manual Admin API route exists (`POST /admin/requests/:id/documents/:docId/share`; for Commercial, `:docId` is the Case document id). It needs `BITRIX_COMMERCIAL_DOCUMENTS_ENABLED=true`.
- **The Admin Portal has no screen for sharing Commercial documents.**

So an Admin has no supported way in the portal to share a Commercial medical report in production. The automatic mechanism above is the proposed
workaround for Stretcher; it is not approved by this document until the decision above is recorded and checked.

## 2. Database migrations

Two migrations, in this order:

1. `20261126100000_documents_uploaded_by_user`: adds the nullable column `documents.uploaded_by_user_id`. Existing rows stay `NULL`; a document with no recorded uploader is never shared.
2. `20261126100100_bitrix_deal_documents_case_source`: lets a Deal document share have a Case document as its source.

**Backups and separate approval are required before applying either of them.**

- [ ] A backup of the target database has been taken and verified.
- [ ] Separate approval to apply the migrations has been given.
- [ ] Pending migrations have been reviewed: `prisma migrate deploy` applies **every** pending migration, not only these two.
- [ ] The API and all workers are stopped while the second migration runs.
- [ ] The failure notes at the top of its `migration.sql` have been read. It is not transactional across statements: if a statement fails, stop and recover from that state.
- [ ] The migrations are applied before the new code serves traffic.
- [ ] The rollback has been read (`down.sql` in each migration folder). It is run by hand, after the code is rolled back. Dropping the column loses the recorded uploaders, and the second rollback cannot run while a share has a Case document as its source.

## 3. Production configuration

Names only. Real values go in the deployment secret store or the server's environment, never in the repository. The Commercial settings are described in `.env.example`.

### Base

- [ ] `NODE_ENV=production`
- [ ] `DATABASE_URL` names the production database (`humancare_production`, never `humancare_dev`, `humancare_worldwide_dev`, or `humancare_test`).
- [ ] Document storage: `STORAGE_PROVIDER`; for S3 also `AWS_REGION` and `AWS_S3_BUCKET` (see `STORAGE-MIGRATION.md`).
- [ ] Malware scanning: ClamAV is running with fresh signatures; `CLAMAV_HOST`, `CLAMAV_PORT` (see `CLAMAV-HARDENING.md`). Uploads that are not scanned clean stay unusable.

### Bitrix24 (shared with other services)

- [ ] `BITRIX_SYNC_ENABLED=true`. This also affects the existing Lead sync of other services.
- [ ] `BITRIX_DEAL_PROFILE=actual` (Category 0). There is one profile for all Deal services, so confirm the effect on Private Charter.
- [ ] `BITRIX24_WEBHOOK_URL`
- [ ] `BITRIX_ALLOWED_PORTAL_HOST` equals the webhook's host. It is optional outside tests, but set it.
- [ ] `BITRIX_INBOUND_APPLICATION_TOKEN` (at least 16 characters).
- [ ] The Bitrix24 Deal update event (`ONCRMDEALUPDATE`) is directed to `POST /integrations/bitrix/deal-stage`.
- [ ] `BITRIX_PRODUCTION_DATA_ENABLED=true`. Without it only `E2E-TEST` records are processed for Commercial.

### Commercial switches (each is on only when exactly `true`)

| Setting | Turns on |
|---|---|
| `BITRIX_COMMERCIAL_STRETCHER_DEAL_ENABLED` | Stretcher Deal creation |
| `BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED` | Wheelchair Deal creation |
| `BITRIX_COMMERCIAL_DOCUMENTS_ENABLED` | Document sharing (see the blocker in section 1) |
| `BITRIX_COMMERCIAL_STAGE_SYNC_ENABLED` | Processing of inbound Deal events and the reconciliation sweep |
| `BITRIX_COMMERCIAL_QUOTATION_ENABLED` | Quotation processing |
| `BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ENABLED` (needs `BITRIX_COMMERCIAL_STRETCHER_DOCUMENT_AUTO_SHARE_ADMIN_ID` too) | Automatic Stretcher-only document sharing in production (see section 1); a SEPARATE switch from `DOCUMENT_AUTO_SHARE` |
| `BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ENABLED` | Wheelchair Medical Report auto-sharing only. It does NOT enable Deal creation (that is `BITRIX_COMMERCIAL_WHEELCHAIR_DEAL_ENABLED`) |
| `BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ADMIN_ID` | The designated Admin the automatic Wheelchair sharing acts under (a number, not a switch; required together with the switch above) |

- [ ] The backlog has been reviewed before a Deal switch is turned on. Commercial Deal events are recorded when a request is saved even while the switch is off, and the waiting ones are sent afterwards.
- [ ] Automatic quotation detection is planned with **both** `STAGE_SYNC` and `QUOTATION` on: detection happens while inbound Deal events are processed.
- [ ] The start-up log shows no `[ALERT] Bitrix24 ... configuration` line. A bad Commercial setting disables that service or capability without stopping the process.
- [ ] `BITRIX_COMMERCIAL_STRETCHER_LIVE_FROM`: Stretcher only, separate from the Wheelchair cutoff. In production-data mode it controls BOTH new
  Stretcher Deal creation AND automatic Stretcher medical report sharing: each applies only to a request whose `created_at` is on/after this instant.
  It turns neither of them on; their own switches are still needed. If production already has a value, leave it unchanged. Otherwise do not set it
  until the business owner has confirmed the exact activation time, and confirm every request that must stay untouched has an earlier `created_at`.
  - Exact format: `YYYY-MM-DDTHH:mm:ss.sssZ`, for example (shape only) `2030-01-31T09:30:00.000Z`. UTC with a capital `Z`, and exactly three
    millisecond digits. No offset such as `+05:30`, no spaces, and the date and time must exist.
  - Missing or invalid FAILS CLOSED: no new Stretcher Deal is created and no Stretcher report is shared automatically. The API and worker still
    start and log an `[ALERT] Bitrix24 Commercial configuration` line naming the variable.
  - It does not stop the lookup of an already-ambiguous Deal creation, does not restrict manual Admin document sharing, and does not withdraw
    existing shares.

### Wheelchair document auto-share activation

Both switches default to off. Wheelchair Deal creation and Wheelchair document auto-sharing are SEPARATE: turning on one never turns on the other.

- [ ] An actual Bitrix24 Deal link with a Deal ID already exists for the request (sharing only ever considers such requests; with Wheelchair Deal creation off there are none to share).
- [ ] `BITRIX_COMMERCIAL_DOCUMENTS_ENABLED=true` (shared with Stretcher: turning it on affects both), `BITRIX_SYNC_ENABLED=true` and `BITRIX_DEAL_PROFILE=actual`.
- [ ] `BITRIX_PRODUCTION_DATA_ENABLED=true` (with `NODE_ENV=production` and a non-development database); without it only `E2E-TEST` records are processed.
- [ ] The designated Admin exists, has role `admin` and status `active`, and is neither disabled nor locked (checked read-only; it is re-checked on every sweep).
- [ ] `BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM` holds a valid activation cutoff (format under "Wheelchair activation cutoff" below). In production-data mode, automatic sharing considers only requests whose `created_at` is on/after it; while it is missing or invalid, nothing is shared automatically.
- [ ] The backlog of eligible, unshared Wheelchair Medical Reports (clean scan, patient upload, open request and Case with an actual Deal, request created on/after the cutoff) has been inspected BEFORE activation. The first sweeps share every such report, up to 20 per 30-second pass.
- [ ] A staging test with a synthetic (`E2E-TEST`) Wheelchair request passed: one clean report shared once, a revoked share not recreated, Stretcher unaffected.
- [ ] Only then set the two Wheelchair variables above (approval required).
- **Rollback:** set `BITRIX_COMMERCIAL_WHEELCHAIR_DOCUMENT_AUTO_SHARE_ENABLED` to anything other than `true` and restart only the relevant worker, after approval. Shares already created stay; revoke them through the Admin route if needed.

### Wheelchair activation cutoff

- [ ] `BITRIX_COMMERCIAL_WHEELCHAIR_LIVE_FROM`: required in production for new Wheelchair Deal creation and for Wheelchair document auto-sharing. It is separate from the Stretcher cutoff. If production already has a value, leave it unchanged; otherwise the business owner confirms the activation time before it is set.
  - Exact format: `YYYY-MM-DDTHH:mm:ss.sssZ`, for example (shape only) `2030-01-31T09:30:00.000Z`. UTC with a capital `Z`, and exactly three millisecond digits. No offset such as `+05:30`, no spaces, and the date and time must exist.
  - It is compared with the request's `created_at`: on/after is eligible, earlier is not.
  - Missing or invalid FAILS CLOSED: no new Wheelchair Deal is created and no Wheelchair report is shared automatically. The API and worker still start and log an `[ALERT] Bitrix24 Commercial configuration` line naming the variable.
  - It does not stop the lookup of an already-ambiguous Deal creation, does not restrict manual Admin document sharing, and does not withdraw existing shares.

### Private Charter Deal switches

These share the server's environment with Commercial. Each is on only when exactly `true`.

| Setting | Turns on |
|---|---|
| `PRIVATE_CHARTER_REVIEW_WORKFLOW` | The Admin review workflow; approval opens the Case and queues the Deal |
| `BITRIX_PRIVATE_CHARTER_DEAL_ENABLED` | Private Charter Deal processing. Needs `BITRIX_SYNC_ENABLED=true` and the review workflow. While it is on, Private Charter creates no Bitrix24 Lead |
| `BITRIX_QUOTATION_SYNC_ENABLED` | Private Charter quotation synchronization (stored as unpublished drafts). Needs the Deal switch above |

- [ ] The values match what is intended for Private Charter. The API and the worker **refuse to start** if the Deal switch is on without `BITRIX_SYNC_ENABLED=true` and the review workflow, or if quotation synchronization is on without the Deal switch.
- [ ] `BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED` stays unset or `false` until manual live end-to-end verification of Private Charter has succeeded (business decision).
- [ ] Test accounts (optional): in production-data mode a request needs a signed Run ID binding only if its owner's user id is listed in `BITRIX_PRIVATE_CHARTER_TEST_OWNER_IDS` (comma separated; a list with an invalid entry refuses **every** unbound request). A binding needs the same `BITRIX_PRIVATE_CHARTER_RUN_SECRET` (32 characters or more) in the API and the worker. See `.env.example`.

### Case numbering

This applies to new `CASE-` references: Private Charter approval and corporate submission. Commercial requests are not affected; their Cases copy the request's `REQ-` reference.

- [ ] `NON_PRODUCTION_CASE_REFERENCE_BASE` is **unset** in production. With any non-blank value, new `CASE-` Cases are refused (`case_reference_base_forbidden_in_production`).
- [ ] Production numbering (`CASE-<1000 + case id>`) is in effect: `NODE_ENV=production`, `BITRIX_PRODUCTION_DATA_ENABLED=true`, and `DATABASE_URL` names a database that is not marked as development, test, staging, QA or E2E. Without these, production numbers are not used, and `humancare_production` refuses new `CASE-` Cases.
- [ ] The API start-up log shows no `[ALERT] Case creation is refused` line.

### Quotation configuration

**Business requirement:** a Commercial quotation is published automatically after Operations upload it and it has been synchronized, scanned and validated. An Admin or Superadmin does not have to view, confirm or publish it.

The switch is still off by default. **While it is off, or its configuration is wrong, Commercial quotations stay drafts** until an Admin confirms and publishes them by hand.

- [ ] `QUOTATION_AUTO_PUBLISH=true`
- [ ] `QUOTATION_AUTO_PUBLISH_FROM`: ISO 8601 UTC cutoff; older quotations are never touched.
- [ ] `QUOTATION_AUTO_PUBLISH_ADMIN_ID`: an existing, active account of role `admin` (not `superadmin`). Automatic publication is recorded as the system acting under this account. If the account stops being usable, nothing is published.
- [ ] `QUOTATION_AUTO_PUBLISH_SETTLE_SECONDS` (optional; default and minimum 120).
- [ ] In production it also needs `NODE_ENV=production`, `BITRIX_PRODUCTION_DATA_ENABLED=true` and a non-development database. Private Charter is auto-published in production only with its own switch, `BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_ENABLED` (off by default), and its own cutoff, `BITRIX_PRIVATE_CHARTER_AUTO_PUBLISH_FROM`. It also requires `BITRIX_PRODUCTION_DATABASE_NAME` (no default), which `DATABASE_URL` and `SELECT DATABASE()` must both match exactly; Commercial does not use it. It likewise requires `BITRIX_PRODUCTION_DATABASE_HOST=<production-database-hostname>` (bare hostname, no default). Configure the real hostname directly in the production server's environment, never in Git; it must match the host in `DATABASE_URL`. This checks the configured connection target, not the server reached over the network. A refusal is logged as `Private Charter automatic publication refused: <code>`. See `.env.example`.

**What is checked before a Commercial quotation is published automatically**

- The newest version, with a clean malware scan, a valid amount and currency, and a stored PDF that still matches its SHA-256.
- An open Case that is not under Deal review, has no accepted quotation and has no invoice.
- A live read of the Deal: Category 0, this Case's reference, the travel type's Required Service, stage "Quoted", and the same file ID, amount and currency as stored.

The Case and Deal checks run before confirmation **and again immediately before publication**. A version that changed in between is not published.

**Manual publication** of a Commercial quotation stays optional and makes the same live Deal check and Deal review check. It needs the API process to have the Bitrix24 settings and `BITRIX_COMMERCIAL_QUOTATION_ENABLED`; without them, or while Bitrix24 cannot be read, it is refused.

**Accepted quotations and invoices (Commercial).** Once the patient has accepted a quotation, or the Case has an invoice, **no version of that Case can be published, automatically or by hand, and no new version can be created**. The accepted version is never replaced or superseded. A changed file, amount or currency from Bitrix24 is **not stored**: synchronization creates no version and updates none (an existing draft stays as it was). The sync event is completed with `accepted_quotation_immutable` or `case_has_invoice` and audited as `quotation.sync_blocked_by_protection`; a file downloaded for that check is removed unless a version already refers to it. **There is no amendment workflow:** a change after acceptance, including a genuine price change, cannot be made in the application.

**Blocked drafts do not hold up newer ones.** The sweep takes 10 quotations per travel type per pass. A version that can never be published at its current revision (accepted quotation, invoice, refunded Case, a confirmation made by a person) and any closed Case take no place. A new revision is looked at afresh.

**Audit actions** (`audit_logs`): `quotation.version_created` or `quotation.working_version_updated`, `quotation.scan_clean`, `quotation.confirmed`, `quotation.published`. A blocked version gets `quotation.auto_publish_blocked` once per revision and reason.

- [ ] Someone is assigned to look for `quotation.auto_publish_blocked` entries. There is no screen or alert for them.

### Payments

- [ ] `PAYMENTS_ENABLED=true`
- [ ] `PAYMENTS_ENVIRONMENT_ID` (explicit; never inferred from `NODE_ENV`).
- [ ] `PAYMENTS_LIVE_MODE=true` for live keys (with `NODE_ENV=production`).
- [ ] `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`
- [ ] `RAZORPAY_WEBHOOK_SECRET` (at least 16 characters, different from the key secret).
- [ ] The Razorpay webhook is directed to `POST /integrations/razorpay/webhook`.

## 4. Processes

- [ ] The API (`npm start`).
- [ ] **Exactly one** background worker (`npm run start:worker`). It runs every scheduled job, for all services, not only Commercial. It must run on the same host as the API.

## 5. Scripts that are not production verification tools

- **The P0-4 runners (`src/commercial-*-worker.js`) are development-only.** They must not be used to verify production. None of them has been run.
- **`scripts/dispatch-deal-event.js` (the Deal-creation script) is not approved for Commercial E2E execution**: its portal allowlist is optional and it has no worker acknowledgement. Both safeguards must be reviewed first. It also refuses to run under `NODE_ENV=production`.

## 6. Pre-launch limitations and risks

Recorded, not fixed. Fixing any of them needs separate authorization.

| # | Limitation or risk |
|---|---|
| 1 | The Deal-creation script is not approved for E2E execution until its portal allowlist and worker safeguards are reviewed (section 5). |
| 2 | The webhook runner relies on the signature verification the receiver did before storing the event. It does not independently re-verify the original signature. |
| 3 | MySQL locking and claiming remain unverified. |
| 4 | Document authorization was tested using a stand-in. |
| 5 | `--ack-worker-stopped` is an operator acknowledgement, not independent proof that workers are stopped. |
| 6 | Interrupted runner runs may leave processing leases. |
| 7 | A later full-worker run may process pending events left by scoped runners. |
| 8 | **Admin identity audit gap:** an ordinary Admin cancel or complete (`PATCH /admin/cases/:id/stage`) does not record which Admin did it. Only Cases under review get an audit log entry. |
| 9 | **Awaiting-invoice queue starvation:** rows that can never get an invoice (for example a closed or ineligible Case) stay in the list and can fill the 25 oldest records the recovery job takes, so newer quotations are never reached automatically. The Admin list shows only the 50 oldest. |
| 10 | **Refund review is not cleared (accepted):** a refunded Case stays under review permanently. There is no refund reconciliation or clearing workflow, and none is planned here. |
| 11 | **No person checks a Commercial PDF before the patient sees it.** The checks cover integrity, malware, amount, currency and the Deal's state, not whether the document is the right one for this patient or agrees with the amount field. |
| 12 | **SHA-256 proves the stored file, not the Bitrix file:** it shows the stored PDF is unchanged since download. A replacement in Bitrix24 is recognised by its new file ID. |
| 13 | **A short window remains:** a change made in Bitrix24 after the last read and before the publication is saved is not seen by that publication. The next synchronization stores it as a new version, unless the Case by then has an accepted quotation or an invoice. |
| 14 | **No revision after acceptance or invoice:** no version is created or updated from Bitrix24, none can be published by anyone, and there is no amendment workflow (section 3). |
| 15 | **Retryable blocks still use sweep places:** 10 older drafts of one travel type that stay blocked for a reason that could be resolved (for example the Deal left "Quoted", a wrong Required Service, or an open Lost or WON review) would delay newer ones until they are resolved or their Cases closed. |

- [ ] Each item above has been read and accepted by the person approving the launch.

Also decided earlier: payment received, failed and refunded notifications are deferred until after launch.

## 7. Approval

Not to be filled in while the blocker in section 1 is open.

| | |
|---|---|
| Blocker decision (section 1) | |
| Migration approval and backup reference | |
| Deployment approval (separate from this checklist) | |
