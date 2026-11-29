-- Step 10.2 M1: who uploaded a Case document.
-- Additive: one nullable column. Existing rows stay NULL (provenance not established); nothing is backfilled or changed.
-- No foreign key, like request_documents.uploaded_by_user_id.

-- AlterTable
ALTER TABLE `documents` ADD COLUMN `uploaded_by_user_id` INTEGER NULL;
