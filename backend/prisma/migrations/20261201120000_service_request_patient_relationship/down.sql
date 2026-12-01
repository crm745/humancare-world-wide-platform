-- Reverts 20261201120000_service_request_patient_relationship (run by hand; Prisma does not run down files). Drops the column and the relationships saved in it.
ALTER TABLE `service_requests` DROP COLUMN `patient_relationship`;
