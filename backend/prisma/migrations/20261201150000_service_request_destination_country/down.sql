-- Reverts 20261201150000_service_request_destination_country (run by hand; Prisma does not run down files). Drops the column and the destination countries saved in it.
ALTER TABLE `service_requests` DROP COLUMN `destination_country`;
