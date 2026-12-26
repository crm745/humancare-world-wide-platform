import { DateField } from '../BrandDatePicker';
import { tomorrowLocal } from '../../lib/brandDatePicker';

// The Preferred Visit Date of a Teleconsultation House Call: TOMORROW or later (today and past days are disabled).
export function VisitDateField({ label, required, value, onChange, error }) {
  return (
    <DateField
      label={label}
      required={required}
      value={value}
      onChange={onChange}
      error={error}
      minDate={tomorrowLocal()}
    />
  );
}
