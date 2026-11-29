-- Step 10.2 M2: a Deal document share may have a Case document as its source, instead of a request document.
--   * new column source_case_document_id (FK documents, RESTRICT / RESTRICT), index, unique per (deal link, source, generation);
--   * request_document_id becomes nullable, and its FK changes ON UPDATE CASCADE -> RESTRICT (ON DELETE stays RESTRICT). MySQL refuses a CHECK on a
--     column whose foreign key can change it, so this must happen before the CHECK;
--   * CHECK: exactly one of the two sources.
-- case_document_id keeps its meaning (the Case copy of a request document) and no row is updated.
--
-- MySQL DDL is not transactional across statements. Each statement below is atomic on its own. If one fails, STOP: do not run the rest, and recover by
-- the state it leaves (every earlier statement is applied):
--   fails at 1: nothing changed.
--   fails at 2: only additions exist; they are harmless to the existing code.
--   fails at 3 or 4: request_document_id has NO foreign key. Restore it at once:
--       ALTER TABLE `bitrix_deal_documents` ADD CONSTRAINT `bitrix_deal_documents_request_document_id_fkey`
--         FOREIGN KEY (`request_document_id`) REFERENCES `request_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
--   fails at 5: everything but the CHECK is in place; the "exactly one source" rule is then not enforced by the database.
-- See down.sql to undo. Writers (API, workers) must be stopped while this runs.

-- 1. additions only
ALTER TABLE `bitrix_deal_documents`
    ADD COLUMN `source_case_document_id` INTEGER NULL,
    ADD INDEX `bitrix_deal_documents_source_case_document_id_idx`(`source_case_document_id`),
    ADD UNIQUE INDEX `bitrix_deal_documents_link_casedoc_gen_key`(`deal_link_id`, `source_case_document_id`, `generation`),
    ADD CONSTRAINT `bitrix_deal_documents_source_case_document_id_fkey` FOREIGN KEY (`source_case_document_id`) REFERENCES `documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 2. drop the old request-document foreign key
ALTER TABLE `bitrix_deal_documents` DROP FOREIGN KEY `bitrix_deal_documents_request_document_id_fkey`;

-- 3. the request document becomes optional
ALTER TABLE `bitrix_deal_documents` MODIFY `request_document_id` INTEGER NULL;

-- 4. the same foreign key again, now ON UPDATE RESTRICT
ALTER TABLE `bitrix_deal_documents` ADD CONSTRAINT `bitrix_deal_documents_request_document_id_fkey` FOREIGN KEY (`request_document_id`) REFERENCES `request_documents`(`id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 5. exactly one source
ALTER TABLE `bitrix_deal_documents` ADD CONSTRAINT `bitrix_deal_documents_one_source_chk` CHECK ((`request_document_id` IS NULL) <> (`source_case_document_id` IS NULL));
