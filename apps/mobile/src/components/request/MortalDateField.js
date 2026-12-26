import { DateField } from '../BrandDatePicker';
import { todayLocal } from '../../lib/brandDatePicker';

// A calendar day (no time) for the Mortal Remains form: `past` limits it to today or EARLIER (Date of Death), otherwise to today or LATER.
export function MortalDateField({ label, required, value, onChange, error, past = false }) {
  const today = todayLocal();
  return (
    <DateField
      label={label}
      required={required}
      value={value}
      onChange={onChange}
      error={error}
      minDate={past ? undefined : today}
      maxDate={past ? today : undefined}
    />
  );
}
