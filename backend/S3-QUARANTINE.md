# S3 quarantine for infected files

Status: the application code is ready. **None of the AWS resources below has been created by this repository.**

## What the application does

When documents are stored in S3 (`STORAGE_PROVIDER=s3`) and ClamAV reports a file as infected:

| Where the file is | What happens |
|---|---|
| A new upload (still a temporary file) | Copied to the quarantine bucket, upload refused, temporary file deleted. If the copy fails the upload is still refused, the temporary file is still deleted and an error is logged: **no copy is kept**. |
| An object already in S3 (review-workflow documents, quotation PDFs, the legacy backfill) | Copied to the quarantine bucket, the copied bytes checked against the scanned checksum, and only then deleted from the documents bucket. If the copy fails the original is kept. |
| A local file stored before S3 | Copied to the quarantine bucket and **kept** on disk for a person to deal with. |

In every case the saved "infected" verdict blocks download, review, sharing and publication.

- Keys are `infected/<year>/<month>/<random>`. Nothing from the user is part of a key.
- Object metadata: `source`, `record-id` (when there is one), `detected-at`, `scan-result`, `signature`. No names or file names.
- The application only writes to the quarantine bucket. It has no code that reads, lists or deletes there, and no route or URL leads to it.
- Keys are not stored in the database. They appear in the server log line for the event.

There is **no automatic retry** of a failed quarantine. Search the logs for `could NOT be quarantined` and `could not be moved to quarantine`.

With local storage (development and tests) the earlier local quarantine folders are used, unchanged. Files already in `uploads/quarantine` are not moved or deleted.

## Configuration

```
AWS_S3_QUARANTINE_BUCKET=<name of the quarantine bucket>
```

It is in `AWS_REGION` and uses the same credential chain as document storage (the EC2 instance role; no access keys). It must not be the documents bucket or the read-fallback bucket: the application refuses either. If it is missing or invalid the API and worker log `[ALERT] The S3 quarantine is not configured` at startup and keep running.

## Bucket settings (AWS console)

Create a new bucket in `ap-southeast-2`:

- **Block Public Access:** all four settings on.
- **Object Ownership:** bucket owner enforced (ACLs disabled).
- **Default encryption:** SSE-S3 (the application also requests `AES256` on every upload).
- **Versioning:** leave disabled (never enabled).
- **Object Lock, replication, static website hosting:** off.
- Do not copy this bucket into backups that outlive 30 days.

## Lifecycle rule (30-day retention)

Bucket → **Management** → **Create lifecycle rule**:

- Name: `expire-quarantine-30-days`
- Scope: limit by prefix `infected/`
- **Expire current versions of objects:** 30 days after object creation
- **Permanently delete noncurrent versions of objects:** 1 day after becoming noncurrent (matters only if versioning is ever enabled)
- **Delete incomplete multipart uploads:** 1 day

The same rule as JSON:

```json
{
  "Rules": [
    {
      "ID": "expire-quarantine-30-days",
      "Status": "Enabled",
      "Filter": { "Prefix": "infected/" },
      "Expiration": { "Days": 30 },
      "NoncurrentVersionExpiration": { "NoncurrentDays": 1 },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
    }
  ]
}
```

S3 applies lifecycle rules about once a day, so removal can lag the 30th day.

**Apply this rule to the quarantine bucket only. Never to the documents bucket.**

## IAM: the backend EC2 role

Add only this for the quarantine bucket:

```json
{
  "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:AbortMultipartUpload"],
  "Resource": "arn:aws:s3:::<quarantine-bucket>/infected/*"
}
```

No `GetObject`, `ListBucket` or `DeleteObject`. Check that no broader policy on the role (for example `s3:*` or a managed S3 policy) grants them anyway.

The documents bucket keeps its permissions: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on its objects and `s3:ListBucket` on the bucket.

## Bucket policy: who may read

Name one operations role that may examine quarantined files. Test with that role before relying on the policy.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "TlsOnly",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": ["arn:aws:s3:::<quarantine-bucket>", "arn:aws:s3:::<quarantine-bucket>/*"],
      "Condition": { "Bool": { "aws:SecureTransport": "false" } }
    },
    {
      "Sid": "OnlyOperationsMayRead",
      "Effect": "Deny",
      "Principal": "*",
      "Action": ["s3:GetObject", "s3:GetObjectVersion"],
      "Resource": "arn:aws:s3:::<quarantine-bucket>/*",
      "Condition": { "ArnNotEquals": { "aws:PrincipalArn": "arn:aws:iam::<account-id>:role/<operations-role>" } }
    }
  ]
}
```

Treat anything downloaded from here as live malware. Turn on CloudTrail data events for this bucket so reads are recorded.

## The documents bucket and versioning

If versioning is enabled on the **documents** bucket, deleting an infected original only adds a delete marker: the infected bytes stay there as a noncurrent version until something removes that version. The application does not delete versions, and no such permission is requested for it. Choose one:

1. Leave the documents bucket unversioned, or
2. keep versioning and have operations remove the noncurrent versions of infected objects by hand, or
3. approve a noncurrent-version expiry rule on the documents bucket, understanding that it also ends the recovery window for ordinary documents.

## After setup, check

1. Upload the EICAR test file through a patient or corporate upload on a non-production environment.
2. The upload is refused, one object appears under `infected/`, and nothing new appears in the documents bucket.
3. The EC2 role cannot read that object (`aws s3 cp` from the instance is denied).
4. The lifecycle rule shows as enabled.
