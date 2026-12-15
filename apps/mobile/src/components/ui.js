import { Pressable, Text as RNText, TextInput, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { useApp } from '../state/AppContext';
import { useNetwork } from '../state/NetworkContext';
import { Spinner } from './Spinner';
import { COLORS } from '../theme/colors';
import { AnimatedPressBox } from './AnimatedPressBox';
import { useFormInput } from './keyboard/formFocus';
import { INPUT_RESET_PROPS, INPUT_RESET_STYLE, focusBorder, useFocusState } from './inputChrome';
import { TYPE } from '../theme/typography';

const HAS_COLOR = /(^|\s)text-(navy|ink|slate|muted|faint|white|primary|success|danger|warning|cancel|scheduled)/;
const HAS_FONT = /(^|\s)font-inter/;

// Which utility group a class belongs to, for the groups components let callers override.
const groupOf = (cls) => (cls.match(/^(px|py|pt|pb|p|h|w|rounded|bg)(-|$)/) || [])[1];

// Merge a component's default classes with caller overrides: a default is dropped when the
// caller passes a class from the same group (e.g. `p-0` replaces `p-3.5`), since NativeWind
// doesn't resolve such conflicts by order.
export function cx(defaults, overrides = '') {
  const taken = new Set(overrides.split(/\s+/).map(groupOf).filter(Boolean));
  return `${defaults.split(/\s+/).filter((c) => !taken.has(groupOf(c))).join(' ')} ${overrides}`;
}

// Text with the app's defaults (Inter, ink colour). Pass font-inter-* / text-* classes to override.
export function Text({ className = '', ...props }) {
  const defaults = `${HAS_FONT.test(className) ? '' : 'font-inter'} ${HAS_COLOR.test(className) ? '' : 'text-ink'}`;
  return <RNText className={`${defaults} ${className}`} {...props} />;
}

export function Heading({ className = '', ...props }) {
  return <Text className={`font-inter-black text-navy ${className}`} {...props} />;
}

const BUTTON = {
  primary: { box: 'bg-primary', text: 'text-white', spinner: '#fff' },
  outline: { box: 'bg-white border-[1.5px] border-primary', text: 'text-primary', spinner: COLORS.primary },
  ghost: { box: 'bg-transparent border-[1.5px] border-field', text: 'text-slate', spinner: '#45526B' },
  danger: { box: 'bg-white border-[1.5px] border-danger-line', text: 'text-danger', spinner: '#D64545' },
  sos: { box: 'bg-danger', text: 'text-white', spinner: '#fff' },
};

// `dimmed` reproduces the prototype's 45%-opacity "not ready yet" buttons, which stay
// tappable (so a tap can still surface a validation message). `loading` is different —
// a request is genuinely in flight, so the button is actually disabled (no double-submits)
// and shows a spinner instead of the icon.
// `dimmed` only looks inactive (the press still runs, so it can explain what's missing);
// `disabled` also blocks the press.
export function Button({ title, onPress, variant = 'primary', dimmed, disabled, loading, large, icon, className = '', textClassName = '', needsNetwork }) {
  const v = BUTTON[variant];
  // `needsNetwork`: the button sends something to the server. While the device is known to be offline it is disabled (the form stays editable) and says why to a screen reader.
  const { isOffline } = useNetwork();
  const app = useApp();
  const blocked = !!needsNetwork && isOffline;
  const faded = dimmed || disabled || blocked || loading;
  const shadow = variant === 'primary' && !faded
    ? { shadowColor: COLORS.primary, shadowOpacity: 0.28, shadowRadius: 10, shadowOffset: { width: 0, height: 8 }, elevation: 4 }
    : null;
  return (
    // The pale look FADES (150 ms) when the button goes off or comes back (components/AnimatedPressBox.js): no instant switch when the connection drops or returns.
    <AnimatedPressBox
      accessibilityRole="button"
      faded={!!faded}
      onPress={onPress}
      disabled={loading || disabled || blocked}
      accessibilityState={blocked ? { disabled: true } : undefined}
      accessibilityHint={blocked && app ? app.t('net_action_offline') : undefined}
      style={shadow}
      // px-4: a long label (German "Weiter zu den medizinischen Angaben →" at 320 px) keeps a margin from the edges; a caller's own px- still wins (cx).
      className={cx(`flex-row items-center justify-center gap-1.5 rounded-xl px-4 ${large ? 'py-4' : 'py-3.5'} ${v.box}`, className)}
    >
      {loading ? <Spinner size={large ? 19 : 16} color={v.spinner} /> : icon}
      {/* shrink + text-center: a label that needs two lines wraps inside the padding and stays centred */}
      <Text className={`shrink text-center ${v.text} ${textClassName}`} style={large ? TYPE.buttonLarge : TYPE.button}>{title}</Text>
    </AnimatedPressBox>
  );
}

export function Card({ className = '', style, children, onPress }) {
  const cls = cx('bg-white border border-line rounded-2xl p-3.5', className);
  if (onPress) return <Pressable onPress={onPress} style={style} className={`${cls} active:opacity-80`}>{children}</Pressable>;
  return <View style={style} className={cls}>{children}</View>;
}

const PILL = {
  progress: 'bg-primary-soft text-primary-dark',
  submitted: 'bg-warning-soft text-warning',
  completed: 'bg-success-soft text-success',
  cancelled: 'bg-cancel-soft text-cancel',
  scheduled: 'bg-scheduled-soft text-scheduled',
};

export function Pill({ status }) {
  const { t } = useApp();
  const [bg, fg] = PILL[status].split(' ');
  return (
    <View className={`rounded-full px-2.5 py-1 ${bg}`}>
      <Text className={`uppercase tracking-wide ${fg}`} style={TYPE.badge}>{t('status_' + status)}</Text>
    </View>
  );
}

export function Chip({ label, on, onPress, className = '', textClassName = '' }) {
  return (
    <Pressable
      onPress={onPress}
      className={cx(`rounded-full border px-3.5 py-2 ${on ? 'bg-ink border-ink' : 'bg-white border-field'}`, className)}
    >
      <Text className={`font-inter-bold text-[12.5px] text-center ${on ? 'text-white' : 'text-muted'} ${textClassName}`}>{label}</Text>
    </Pressable>
  );
}

// Row of mutually exclusive chips; `options` is [{ value, label }].
export function ChipGroup({ options, value, onChange, wrap = true, className = '' }) {
  return (
    <View className={`flex-row gap-2 ${wrap ? 'flex-wrap' : ''} ${className}`}>
      {options.map((o) => (
        <Chip key={o.value} label={o.label} on={o.value === value} onPress={() => onChange(o.value)} />
      ))}
    </View>
  );
}

// 2x2 single-select "Care Level" grid (request form and corporate new-case form).
// A patient is only ever in one of these states at a time, so `value` is a single
// key (or '' when none chosen yet) — tapping the already-selected one clears it.
export const CARE_LEVELS = ['care_icu', 'care_stable', 'care_ambulatory', 'care_na'];
export function CareLevelGrid({ value, onChange }) {
  const { t } = useApp();
  return (
    <View className="flex-row flex-wrap justify-between gap-y-2.5">
      {CARE_LEVELS.map((k) => (
        <Chip key={k} label={t(k)} on={value === k} onPress={() => onChange(value === k ? '' : k)} className="w-[48.5%] rounded-full py-3.5" />
      ))}
    </View>
  );
}

// Label/value classes replace the defaults rather than append, so colours never conflict.
export function InfoRow({ label, value, valueNode, onPress, last, className = '', labelClassName = 'text-[12.5px] text-faint', valueClassName = 'text-ink' }) {
  const Box = onPress ? Pressable : View;
  return (
    <Box onPress={onPress} className={`flex-row justify-between items-center gap-3 py-2.5 ${last ? '' : 'border-b border-divider'} ${className}`}>
      <Text className={labelClassName}>{label}</Text>
      {valueNode || <Text className={`font-inter-bold text-[13.5px] text-right flex-shrink ${valueClassName}`}>{value}</Text>}
    </Box>
  );
}

export function SectionLabel({ children, className = '' }) {
  return <Text className={`text-primary mb-2.5 ${className}`} style={TYPE.overline}>{children}</Text>;
}

export function FieldLabel({ children, large, required, className = '' }) {
  return (
    <Text className={`text-slate mb-1.5 ${className}`} style={large ? TYPE.inputLabelLarge : TYPE.inputLabel}>
      {children}{required ? <Text className="text-danger"> *</Text> : null}
    </Text>
  );
}

// bare drops the border/background/radius so the input can sit inside a custom
// grouped container (e.g. login's stacked country+number card) instead of looking
// like its own separate field.
// Every input takes part in the form's "next / done" (components/keyboard/formFocus.js): its return key says Next (Done on the last field,
// nothing special on a multiline one), and moves on to the next field. A caller's own returnKeyType, onSubmitEditing, onLayout, onFocus and onContentSizeChange still run.
// No browser outline or Android underline of its own (components/inputChrome.js): the field's border turns the brand blue while it has the
// focus. Input keeps track of the focus (the caller's own onFocus / onBlur still run) and FieldInput draws the field.
export function Input({ onFocus, onBlur, ...props }) {
  const focus = useFocusState({ onFocus, onBlur });
  return <FieldInput {...props} focused={focus.focused} onFocus={focus.onFocus} onBlur={focus.onBlur} />;
}

function FieldInput({ large, multiline, bare, className = '', returnKeyType, onSubmitEditing, onLayout, onFocus, onContentSizeChange, ...props }) {
  const form = useFormInput({ multiline, returnKeyType, onSubmitEditing, onLayout, onFocus, onContentSizeChange });
  const { focused, style, ...rest } = props;
  return (
    <TextInput
      {...form}
      {...INPUT_RESET_PROPS}
      placeholderTextColor="#97A4B8"
      multiline={multiline}
      textAlignVertical={multiline ? 'top' : 'center'}
      className={cx(`min-w-0 text-ink ${bare ? '' : `bg-input border-[1.5px] ${focusBorder(focused)} rounded-[10px]`} ${large ? 'px-3 py-3.5' : 'px-3 py-3'} ${multiline ? 'min-h-[84px]' : ''}`, className)}
      // the typed text: family and size from the tokens (no line height: a single-line field centres its text itself)
      style={[INPUT_RESET_STYLE, { fontFamily: (large ? TYPE.inputLarge : TYPE.input).fontFamily, fontSize: (large ? TYPE.inputLarge : TYPE.input).fontSize }, style]}
      {...rest}
    />
  );
}

export function Field({ label, large, required, error, className = '', ...inputProps }) {
  return (
    <View className={className}>
      <FieldLabel large={large} required={required}>{label}</FieldLabel>
      <Input large={large} {...inputProps} />
      {error ? <Text className="mt-1 text-[12px] text-danger">{error}</Text> : null}
    </View>
  );
}

export function Consent({ on, onToggle, children }) {
  return (
    <Pressable onPress={onToggle} className="flex-row items-start gap-2.5">
      <View className={`mt-0.5 h-[19px] w-[19px] items-center justify-center rounded-[5px] border-2 border-success-check ${on ? 'bg-success-check' : ''}`}>
        {on && <Check size={11} color="#fff" strokeWidth={3} />}
      </View>
      <View className="flex-1">{children}</View>
    </Pressable>
  );
}

export function Spacer({ min = 24 }) {
  return <View className="flex-1" style={{ minHeight: min }} />;
}
