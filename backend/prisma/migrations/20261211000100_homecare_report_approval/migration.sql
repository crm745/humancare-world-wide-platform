ALTER TABLE `service_requests`
  ADD COLUMN `homecare_expected_report_count` INTEGER NULL,
  ADD COLUMN `homecare_approved_at` DATETIME(3) NULL;

CREATE INDEX `service_requests_service_key_homecare_approved_at_idx`
  ON `service_requests` (`service_key`, `homecare_approved_at`);
