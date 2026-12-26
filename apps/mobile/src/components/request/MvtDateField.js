import { DateField } from '../BrandDatePicker';
import { todayLocal } from '../../lib/brandDatePicker';

// The Preferred Treatment Date of a Medical Value Travel / Marine request: TODAY or later, OPTIONAL, and clearable.
export function MvtDateField({ label, hint, clearLabel, value, onChange, error }) {
  return (
    <DateField
      label={label}
      required={false}
      hint={hint}
      clearLabel={clearLabel}
      value={value}
      onChange={onChange}
      error={error}
      minDate={todayLocal()}
    />
  );
}
