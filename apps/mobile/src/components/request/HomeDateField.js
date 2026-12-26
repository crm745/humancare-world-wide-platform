import { DateField } from '../BrandDatePicker';
import { todayLocal } from '../../lib/brandDatePicker';

// The Preferred Date of a Home Healthcare request: a calendar day, no time, TODAY or later (every past day is disabled).
export function HomeDateField({ label, required, value, onChange, error }) {
  return (
    <DateField
      label={label}
      required={required}
      value={value}
      onChange={onChange}
      error={error}
      minDate={todayLocal()}
    />
  );
}
