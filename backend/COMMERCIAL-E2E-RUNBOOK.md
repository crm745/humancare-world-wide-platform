# Commercial Air Ambulance E2E: runbook (development only)

This is **not** an approval to run anything. Every Bitrix24 operation, database access, worker or runner needs its own approval. Nothing here has been verified against the real Bitrix24 portal.

## The run identity

- Each run has one id, for example `RUN-20261127-001`, set on the **server process** as `BITRIX_COMMERCIAL_E2E_RUN_ID`. A browser cannot supply it.
- The test patient's name must be exactly `E2E-TEST <run id>`.
- Use a new id for every run and for each travel type. Only one request may carry it.
- **Record the run id, request id, Case reference and Deal ID for every run.** The same id is needed later to withdraw a file.
- Without the right id, nothing is created, adopted, attached or removed for that record.

## Approved decisions (G2)

| Topic | Decision |
|---|---|
| Documents | Test documents go to a **dedicated** S3 test bucket |
| Webhook | Cloudflare Tunnel: a named tunnel if a Cloudflare-managed domain is available, otherwise a quick tunnel with the webhook URL updated every run |
| Admin sign-in | You sign in with your passkey during the run |
| Document removal | Manual, in Bitrix24, during G2 |
| Finished Deals | The Case reference may be cleared **only after** the file is removed and the Deal ID and cleanup record are retained |
| One-time runners | The four are part of the journey; **every real execution needs its own approval and target verification** |
| Stuck production request | Accepted for development E2E only. **Blocks deploying this code to production** until a supported recovery path is designed and verified |

## The run

The harness is part of the synthetic orchestrator (`scripts/synthetic-e2e-orchestrator/commercial/`). **It has never been run, and its browser selectors are unverified.** From `backend/`:

```powershell
node scripts/synthetic-e2e-orchestrator/run.js --travel-type stretcher --gate-only   # start the harness processes, check, stop
node scripts/synthetic-e2e-orchestrator/run.js --travel-type stretcher               # guided run, in an interactive terminal
node scripts/synthetic-e2e-orchestrator/run.js --resume-deal <runId>                 # only an interrupted Deal creation
node scripts/synthetic-e2e-orchestrator/run.js --cleanup-record <runId> --confirm deal-ownership-checked|file-removed|deal-junked|reference-cleared|webhook-removed
```

`--gate-only` still reads the database, starts local processes and writes files, so it needs approval too.

### The gate

Every required check must be **passed**; a failed, skipped or unverifiable one stops the run. **A pass does not mean the environment is isolated: isolation is partial.**

The result is written to `gate-report.json`: `outcome` (`required_checks_passed` or `required_checks_failed`), `isolation: "partial"`, `requiredChecks` and `informationalLimitations`.

Required checks include what the running API process reports about itself and what can be observed from outside it:

- its installed allow-list and effective environment (names and non-secret switches only);
- it listens on `127.0.0.1` only (its own report and the Windows socket table), and `::1` and this machine's other addresses refuse port 4400;
- its self-test refused an unlisted host;
- it answers `/health` on `localhost` **through the browser's filtering proxy**, which is how the web app reaches it.

The Admin Portal must also listen on loopback only: every listener of its verified processes is read from the socket table. An external address, a process that cannot be verified or an unreadable table fails the gate. Its binding is Vite's default; if this check fails, report it and do not change the configuration without approval.

Always listed and **not** established:

| Limitation | Meaning |
|---|---|
| Web export | Runs outside the network guard, and has already run when the gate is evaluated |
| Admin Portal | Runs outside the network guard |
| Your own browser | Patient and Admin work is not filtered at all, and nothing shows which browser or app was used |
| Orchestrator | Refuses Bitrix24 only and may start processes |
| Database engine | Connects natively, outside the guard |
| Other machines | Their workers cannot be seen |
| Tunnel | Reachability is your statement |
| API's own report | Self-reported; secret values are not compared, only which names are set |

### What the API may reach

| Host | Why |
|---|---|
| `api.razorpay.com` | It creates the Test Mode orders |
| `www.googleapis.com` | `verifyIdToken` fetches Firebase's public certificates there (no revocation check is made) |
| `<test bucket>.s3.<region>.amazonaws.com` | Report upload, quotation download. The bucket name must have no dots |
| `CLAMAV_HOST`, only if not loopback | Scanning the report; it must be a private address |

Everything else is refused, Bitrix24, SMTP and push included. The one-time stages may reach only the portal and the test bucket (the scan stage also the scanner).

### Processes

Each process and its descendants are recorded in `commercial-pids.json` by PID, creation time and parent. Ctrl+C, Ctrl+Break, SIGTERM and closing the console window stop them (Windows allows about 10 seconds after a console is closed).

The next run, or `--resume-deal`, first ends a dead run's leftovers, and only those whose identity is verified. If any recorded process is unresolved (still alive but not verifiable, or could not be ended) it **refuses to start** and names the PID. Check that process yourself, end it if it is yours, and start again. Processes that merely look related are reported and left alone.

A child of a dead run's orchestrator that was never recorded (for example a browser started just before a crash) cannot be proven to be the run's. It is **never ended**, but it and its descendants keep the run unrecovered and block the next start until they are gone. If the named process is clearly not yours to end (Windows reuses PIDs), wait for it to exit.

Not covered: a child started and orphaned between two snapshots, and a stop that gives no signal (Task Manager, power loss, logoff, some IDE terminals).

Workers and runners are looked for before and after every step, manual pause and webhook wait; one that starts and exits in between is not seen, and none is ever killed.

### The Deal record

The Deal ID is written the moment Bitrix24 answers, as `pending` verification. **A recorded ID is not a verified Deal.** If verification is not `verified`, first check the reference and patient name on the Deal and confirm `deal-ownership-checked` before any other cleanup step.

### Before a run (your actions)

1. Take a `mysqldump` of the active local development database (`humancare_dev` or `humancare_worldwide_dev`) outside the repository and verify that it restores. Set `backupFile`, and `backupRestoreVerified: true` only after a successful restore. See "Waiving the restore verification" below for the exception.
2. Confirm both new migrations are applied (separate approval) and test accounts exist: an Admin of role `admin` with a passkey, and a Superadmin.
3. Start ClamAV.
4. Create the S3 test bucket and give the credentials in `backend/.env` access to it.
5. Start the tunnel to **`http://127.0.0.1:4401`** (the forwarder, never port 4400). In the Razorpay **Test** dashboard point a webhook at `<public url>/integrations/razorpay/webhook` for `payment.captured`, `payment.failed` and `order.paid`, with the same secret as `backend/.env`.
6. Copy `commercial-e2e.local.json.example` to `commercial-e2e.local.json` (gitignored) and fill it in. `autoPublishAdminId` is the id of an existing, active Admin of role `admin` (not `superadmin`) that the automatic publication is recorded under. The run refuses to start if it is unusable.
7. Stop every worker and one-time runner. Ports 4400, 8481, 3200 and 4401 must be free.
8. Confirm with the portal owner: automations on Category 0, whether another system receives events for these Deals, and that Operations ignores `E2E-TEST` Deals.

`backend/.env` is never edited and no existing flag changes: each child process gets its own complete environment.

### Waiving the restore verification

An exception that needs its own explicit approval. Keep `backupRestoreVerified: false` and set `backupRestoreWaivedFor` to **exactly** the same text as `backupFile`.

**Recovery risk: a waived dump has never been shown to restore.** The run writes to the local development database (`humancare_dev` or `humancare_worldwide_dev`). If the database is damaged, the dump may be incomplete or fail to load, and data could be lost for good. A dump that finished without errors is not proof that it restores.

- Only the restore confirmation is waived. The file must still exist outside the repository, not be empty and be **less than 24 hours old**, and every other preflight check applies.
- A different path, including a new dump, is not covered.
- The waiver matches the **path**, not the content: never overwrite or replace the waived file.
- Every start and resume prints `UNVERIFIED BACKUP — RESTORE VERIFICATION WAIVED` with the path, and a run records it in its `manifest.json` (`--gate-only` writes no manifest). `--resume-deal` checks no backup.
- Remove `backupRestoreWaivedFor` when the run is over.

### Execution sequence

| # | Step |
|---|---|
| 1 | Preflight, tunnel confirmation |
| 2 | **You** register a new `E2E-TEST` patient and submit the request in your own browser (see below); the harness verifies both |
| 3 | Check one request, Case, Deal link, pending creation event, clean report |
| 4 | Create the Deal (read-only check, then one creation) and read it back; Required Service 2848 (Stretcher) or 2850 (Wheelchair) |
| 5 | Attach the report |
| 6 | Sign in to the harness Admin Portal with your passkey |
| 7 | **Quotation cycle:** Operations upload the real quotation PDF, set amount and currency and move the Deal to Quoted; detect, download, source check, scan, stored-file check, settle wait, **automatic publication** (nobody confirms or publishes), proof that it was automatic; the patient opens it |
| 8 | **Wheelchair only:** the patient rejects it; you replace the PDF on the **same Deal** with a different file; the whole cycle in step 7 runs again |
| 9 | The patient accepts. Wheelchair: version 1 must be unchanged and still rejected, and the accepted one a new version |
| 10 | Check exactly one invoice. Try to complete the Case: it must be refused |
| 11 | **Failed payment first:** pay in Test Mode and make it fail; wait for the webhook; apply it; check the invoice is unpaid and the Case not completed |
| 12 | **Then success:** pay again; wait for the webhook; apply it; check full settlement, one completed payment, Case not yet completed |
| 13 | Replay the captured webhook locally: nothing changes |
| 14 | Complete the Case in the Admin Portal; check no unrelated record changed and no event of the Case is unfinished |

### The quotation in step 7

The harness generates **no** quotation. Operations upload their genuine PDF and are **responsible for its content**.

**The content of the PDF is not checked**, by the harness or by the application: no text layer is needed (a scanned image is accepted), and no patient name, reference, amount, currency, travel type, run id or Case reference is read from it. Which Case, Deal, amount, currency and travel type the quotation belongs to comes from the database and Bitrix24 records.

At the upload step:

1. Upload the PDF to "Quotation PDF - Application", set amount and currency, move the Deal to Quoted, type `done`.
2. **Download the file back from that Deal field** and give its full path. Do not give the file you uploaded from: the point is to compare what Bitrix24 holds with what HumanCare stored. Do not move or change this copy during the run.

The harness checks at once that the copy is a PDF file and lets you correct the path up to three times. For Wheelchair the replacement must be a different file.

What is then checked:

| Step | Check |
|---|---|
| `verify-synced` | SHA-256 of the stored file equals SHA-256 of your copy; amount above 0; currency present |
| `verify-content` | Clean scan; your copy is unchanged and the stored file is still byte-identical to it |
| `quotation-publish` | One pass of the application's own automatic publication, for this Case only, with push delivery suppressed. It reads the Deal live before publishing |
| `verify-published` | Confirmed and published by the system (`quotation_auto`), not by a person; evidence names your file; one patient notification |

Approving the `quotation-publish` step lets the harness start the process. It is not a confirmation of the quotation.

**Limits.** Nothing shows that the PDF is the right quotation: a PDF with another patient's name or another amount, uploaded to this Deal's quotation field, is stored and published like any other. The amount and currency the patient is shown and invoiced are the Deal's fields, not the PDF's.

### The patient and Admin work in your own browser

The harness opens **no browser** for a Commercial run. While it runs, it serves its own app at `http://localhost:8481`, built to call its isolated API on port 4400. **Never use the dev app (8082):** it writes to the same database but stores files elsewhere, and the run then stops. Stop the dev servers before a run.

Your browser has no Bitrix-blocking proxy, takes no screenshots, and the harness cannot see which browser or app you used. Each manual step is confirmed with `done` and then proven from the database where it can be. **Never type a password or code into the terminal.**

Each run, Stretcher and Wheelchair alike, uses its **own new account** and run identity. Never use your own account.

**Registration**
1. The harness picks a Firebase test number that is **not registered** and not held by another run, then asks for the `register` approval.
2. Check `http://localhost:4400/health` answers, then open `http://localhost:8481/register` in a window not signed in there.
3. Enter the printed names, nationality, number and email, **choose your own password**, tick consent, complete any CAPTCHA and the Firebase **test** code (from `phone-pool.local.json`). Type `done`.
4. Required: no account beforehand; then exactly one with the run's email, number and exact names, created during this step, code completed, consent accepted and a recorded completed registration.

**Request** (after the `submit` approval)
1. Choose Commercial Airlines and the run's travel type. Use **exactly** the printed patient name and contact number; everything else made-up.
2. Upload **only** the printed synthetic PDF. **Never a real patient or medical document:** the check runs after the upload.
3. Submit once, wait for "Thank You", type `done`.
4. Required: exactly one request for this account and name, with the travel type, name and number, made during the step; one clean report byte-identical to the synthetic PDF; **that report present in the test bucket** (one read-only `HeadObject`, from a process that can reach only that bucket); the Case, Deal link and one unattempted creation event with no Deal or Lead; and a request the Deal field mapper accepts. Any failure stops the run before a Deal. Nothing is retried; records stay, and the run cannot be resumed from them.

**Later steps you do:** Admin passkey sign-in at `http://localhost:3200`, the Bitrix quotation upload, viewing and accepting the quotation, trying early completion, Pay Now (fail once, then succeed) and completing the Case. Acceptance, automatic publication, payment and completion are then checked in the database. **Viewing the quotation rests on your confirmation only.** If your session ended, sign in again yourself; there is nothing to tell the harness.

**Checkout has its own limits, which a sign-in does not extend or restore:** the checkout link is valid for 10 minutes and opens once, and the return link for 30 minutes. Complete or fail each payment promptly. Razorpay's own timeout has not been verified.

The Admin session also ends after 30 minutes idle: sign in again with your passkey.

Each one-time runner is approved twice: for its read-only readiness pass and again for its single execution. An approval is the exact phrase shown, naming the step, Case and Deal.

Bitrix24 quotation fields on the actual pipeline: PDF `UF_CRM_1795177914`, amount `OPPORTUNITY`, currency `CURRENCY_ID`. Deal fields on this pipeline: Case reference `UF_CRM_1795176618`, patient name `UF_CRM_1795169868`. `UF_CRM_1794548440549` and `UF_CRM_1775637288921` belong to the old test pipeline and stay empty here.

### If it stops

- The first failure stops the run and stops the processes the harness started. Nothing is retried. The run folder `.synthetic-e2e-runs/<runId>/manifest.json` shows each step; `failed_after_start` means it may be partly applied.
- An interrupted **Deal creation** can be resumed (`--resume-deal`). If it says nothing was claimed, wait for the earlier lease to expire.
- A run that stopped at **`detect-1`** can be continued **once** with `--resume-run <runId>`, in an interactive terminal. It refuses unless the manifest is complete, the database still matches it, the failed detection wrote nothing and there is no quotation, invoice or payment. It repeats nothing before `detect-1`, writes into a new `resume-<time>/` folder (with copies of the original files), and checks unrelated records only from the resume on. Put the Deal in Quoted first: it runs the detection's read-only readiness check before using up the one resume, and you sign in again as Admin.
- A run that stopped at **`quotation-settle-N`, `quotation-publish-N` or `verify-published-N`** can be continued with the same `--resume-run <runId>`, **once per quotation round**. The database decides where it continues: a version the system already published is only verified (**it is never published again**); a draft, or one the system confirmed, goes through the settle wait and the publication again. It refuses if your downloaded copy changed or is missing, the stored file or scan is not as expected, anyone else confirmed or published it, there is not exactly the right number of versions and notifications, a Deal review is open, an event is unfinished, there is any invoice or payment, a later step is recorded, or (round 2) the rejected first version changed. The original manifest is copied into the new `resume-<time>/` folder before the records of the re-run steps are cleared. Runs from before the source copy was recorded cannot be resumed.
- Any other stopped point cannot be resumed: start a new run.
- A possible lease left by the attach, detect or webhook step is not recovered by any approved tool: report the ids and decide manually. Never edit rows.
- `e2e_precheck:reference_exists`: another environment already used that `REQ-<n>`. Submit a **new** request in a new run. Never adopt or reuse the Deal.
- An interrupted payment: never pay again before checking the invoice and the stored webhooks.

### After a run (your actions)

1. Remove the test file from the Deal and move the Deal to Junk; record both with `--cleanup-record`.
2. Only then, clear the Deal's Case reference field and record it. Without the reference the application can no longer verify or withdraw anything on that Deal.
3. Remove the temporary Razorpay webhook and stop the tunnel.
4. Keep every database row, audit record and S3 object. The harness deletes nothing.

## Withdrawing a shared document

**During G2, withdraw by hand in Bitrix24** (see "When manual removal in Bitrix24 is required" for the steps). The API procedure below records a revocation that nothing approved will execute yet.

The Admin Portal has no screen for Commercial shares. These are Admin API calls.

### Before you start: who performs the removal

A revocation only **records** the request. The file is removed later by a Deal document worker pass.

**No one-time runner approved for Commercial E2E performs removals:** `commercial-document-attach-worker.js` leaves removal events untouched, and `deal-document-attach-worker.js` requires the Private Charter switches. The general worker runs removals but is not approved for E2E.

So in E2E today, a recorded revocation **stays pending** until a way to run it is separately approved. If the file must be withdrawn now, use manual removal (below).

### A. The original run id and Deal verification still hold

1. Find the run id: it is the part after `E2E-TEST ` in the request's patient name.
2. List the shares: `GET /admin/requests/:id/shares`. Note the share id and status.
3. Revoke: `POST /admin/requests/:id/shares/:shareId/revoke` with `{ "reason": "..." }` (3 to 1000 characters). The share becomes `revoking`.
4. The process that performs the removal needs:
   - `BITRIX_COMMERCIAL_E2E_RUN_ID` set to **that** run's id;
   - `BITRIX_SYNC_ENABLED=true` and `BITRIX_DEAL_PROFILE=actual` (the documents switch is not needed);
   - the Bitrix webhook, with `BITRIX_ALLOWED_PORTAL_HOST` set.
5. Before it changes anything it checks the file's ownership, then reads the Deal: ID, Category 0, Case reference, the one Required Service value (2848 or 2850) and the exact patient name.
6. Check the result with the list call. `revoked` means the file was removed or was already absent. Confirm on the Deal that other files are still there.

A share that was never sent to Bitrix24 is marked `revoked` without any Bitrix call.

### B. The run id is missing or different, or the Deal cannot be verified

- The revoke call is still accepted, but the removal pass **writes nothing to the Deal**.
- The share becomes `ambiguous`, with a `manual_review_required:deal:<code>` error, an audit entry and an `[ALERT]` log line.

| Code | Meaning | What to do |
|---|---|---|
| `e2e_run_id_missing`, `e2e_run_id_invalid`, `e2e_patient_name_mismatch` | The process does not carry this record's run id | Set the correct id, then revoke again |
| `e2e_deal_patient_name_mismatch` | The Deal's patient name is not this run's | Manual removal |
| `e2e_required_service_mismatch`, `service_value_mismatch`, `travel_type_mismatch` | The Required Service value is not exactly this travel type's | Manual removal, or have the value corrected on the Deal and revoke again |
| `deal_id_mismatch`, `category_mismatch`, `reference_mismatch` | This is not the linked Deal as expected | Stop. Manual removal only after establishing whose Deal it is |

An `ambiguous` share can be revoked again with the same call. A `revoke_failed` share is retried with `POST /admin/requests/:id/shares/:shareId/retry`.

### When manual removal in Bitrix24 is required

- The Deal cannot be verified: its patient name was changed or cleared, or it is not the expected Deal.
- The run id cannot be established.
- The removal reports `file_not_identified`: after an uncertain upload nobody can say which file is the test one.
- The Deal is not found by the API but the file is still visible.
- The file must be withdrawn now and no approved removal pass exists.

Steps:
1. Open the Deal by its recorded ID. Check the reference and patient name.
2. Remove **only** the test file (compare the file name and size with the share record). Leave every other file and field unchanged.
3. If the Deal turns out to be a real business Deal, remove only the test file and report it as an incident.
4. Record who removed what and when, with the share id. Do not edit database rows or delete audit records; the share stays as it is.

## Limits

- Safeguards cover the application. They cannot stop a person from editing the wrong Deal in Bitrix24.
- The lookup before creation sees only what the webhook user may see.
