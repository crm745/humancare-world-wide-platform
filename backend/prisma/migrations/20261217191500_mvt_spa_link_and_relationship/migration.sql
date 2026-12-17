-- Add MVT relationship column on service_requests and entity-type-aware columns on bitrix_deal_links
ALTER TABLE `service_requests`
  ADD COLUMN `relationship` VARCHAR(32) NULL;

ALTER TABLE `bitrix_deal_links`
  ADD COLUMN `entity_type` VARCHAR(16) NOT NULL DEFAULT 'deal',
  ADD COLUMN `entity_type_id` INT NULL;

DROP INDEX `bitrix_deal_links_bitrix_deal_id_key` ON `bitrix_deal_links`;

CREATE UNIQUE INDEX `bitrix_deal_links_entity_type_bitrix_deal_id_key`
  ON `bitrix_deal_links`(`entity_type`, `bitrix_deal_id`);

CREATE INDEX `bitrix_deal_links_bitrix_deal_id_idx`
  ON `bitrix_deal_links`(`bitrix_deal_id`);
