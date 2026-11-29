-- Rolls back 20261126100000_documents_uploaded_by_user. Run by hand (Prisma has no automatic down migrations).
-- Roll the code and the generated Prisma client back FIRST: Prisma selects every column of the model.
-- Dropping the column LOSES the recorded uploaders. Export them first if any row has one:
--   SELECT id, uploaded_by_user_id FROM documents WHERE uploaded_by_user_id IS NOT NULL;
ALTER TABLE `documents` DROP COLUMN `uploaded_by_user_id`;
-- Then remove this migration's row from _prisma_migrations:
--   DELETE FROM _prisma_migrations WHERE migration_name = '20261126100000_documents_uploaded_by_user';
