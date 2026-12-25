-- Destination Country (Ground Ambulance, Medical Value Travel, Marine Medical Safety): the country the trip goes to, as its display name (the existing `country` column holds the origin country).
-- Optional and nullable: every existing request keeps NULL. One additive column, no data is touched.
ALTER TABLE `service_requests` ADD COLUMN `destination_country` VARCHAR(191) NULL;
