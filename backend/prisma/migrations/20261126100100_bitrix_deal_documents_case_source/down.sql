-- Rolls back 20261126100100_bitrix_deal_documents_case_source. Run by hand, statement by statement, with the API and workers stopped, and ONLY after the
-- code and the generated Prisma client have been rolled back.
--
-- It must not run while any share has a Case document as its source: those rows cannot exist in the old shape. Revoke and settle them, export them, and
-- remove them by hand first. Check:
--   SELECT * FROM bitrix_deal_documents WHERE source_case_document_id IS NOT NULL;
-- The first statement is the guard: it FAILS, changing nothing, while such a row exists (its request_document_id is NULL). Stop if it fails.
-- Files already attached in Bitrix24 are not removed by this.
ALTER TABLE `bitrix_deal_documents` MODIFY `request_document_id` INTEGER NOT NULL, DROP CHECK `bitrix_deal_documents_one_source_chk`;

ALTER TABLE `bitrix_deal_documents`
    DROP FOREIGN KEY `bitrix_deal_documents_source_case_document_id_fkey`,
    DROP INDEX `bitrix_deal_documents_link_casedoc_gen_key`,
    DROP INDEX `bitrix_deal_documents_source_case_document_id_idx`,
    DROP COLUMN `source_case_document_id`;

ALTER TABLE `bitrix_deal_documents` DROP FOREIGN KEY `bitrix_deal_documents_request_document_id_fkey`;
ALTER TABLE `bitrix_deal_documents` ADD CONSTRAINT `bitrix_deal_documents_request_document_id_fkey` FOREIGN KEY (`request_document_id`) REFERENCES `request_documents`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
-- Then remove this migration's row from _prisma_migrations:
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261126100100_bitrix_deal_documents_case_source';
