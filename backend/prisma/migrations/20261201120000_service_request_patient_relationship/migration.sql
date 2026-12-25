-- Relationship to Patient (Ground Ambulance, Teleconsultation, Home Healthcare, Medical Value Travel, Marine Medical Safety): who the person asking is, to the patient.
-- Optional and nullable: every existing request keeps NULL. One additive column, no data is touched.
ALTER TABLE `service_requests` ADD COLUMN `patient_relationship` VARCHAR(32) NULL;
