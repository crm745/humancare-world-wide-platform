-- Marine Medical Safety: expected report count captured at submission and automatic-approval timestamp.
-- Additive only: two nullable columns and a composite index, so existing requests keep working unchanged.
ALTER TABLE `service_requests`
  ADD COLUMN `marine_expected_report_count` INT NULL,
  ADD COLUMN `marine_approved_at` DATETIME(3) NULL;

CREATE INDEX `service_requests_service_key_marine_approved_at_idx`
  ON `service_requests`(`service_key`, `marine_approved_at`);
