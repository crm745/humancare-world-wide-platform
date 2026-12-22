import { Platform, Pressable, Switch, View } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Camera, FileText, Upload, X } from 'lucide-react-native';
import { useApp } from '../../state/AppContext';
import { MAX_REPORT_FILES } from '../../data/mock';
import { readFileHead, readFileSize } from '../../lib/fileSizeDevice';
import { CHARTER_REPORT_MIME_TYPES, vetReportFile } from '../../lib/charterReportFiles';
import { Text } from '../ui';
import { COLORS } from '../../theme/colors';
import { formatFileSizeText } from '../../lib/fileSizeText';

// Label row for a field on the medical page: the name on the left, a hint or link on the right.
export function FieldHeader({ title, hint, required, right }) {
  return (
    <View className="mb-2 flex-row items-center justify-between gap-3">
      <Text className="flex-shrink font-inter-bold text-[13.5px] text-navy">
        {title}{required ? <Text className="text-danger"> *</Text> : null}
      </Text>
      {right || (hint ? <Text className="flex-1 text-right text-[11.5px] text-faint">{hint}</Text> : null)}
    </View>
  );
}

export function FieldError({ children }) {
  return children ? <Text className="mt-1.5 text-[12px] text-danger">{children}</Text> : null;
}

// Chips for one choice (a radio group) or several (checkboxes). `label` names the group for
// screen readers and each chip says whether it is chosen. `options` is
// [{ value, label, Icon?, danger?, exclusive? }]; a `danger` option takes the light red tint when
// chosen. `columns` puts the chips in rows of that many, all the same width, so they line up and
// sit centred; without it they flow left to right. Single mode: tapping the chosen chip again
// clears it when `clearable`. `multiple` mode: `value` and `onChange` use arrays, and an
// `exclusive` option ("Not applicable") replaces the others instead of joining them.
export function ChoiceChips({ label, options, value, onChange, clearable, multiple, columns, disabled }) {
  const chosen = multiple ? value : [value];
  const choose = (option) => {
    if (disabled) return;
    if (!multiple) { onChange(clearable && option.value === value ? '' : option.value); return; }
    if (value.includes(option.value)) { onChange(value.filter((v) => v !== option.value)); return; }
    const exclusive = options.filter((o) => o.exclusive).map((o) => o.value);
    onChange(option.exclusive ? [option.value] : [...value.filter((v) => !exclusive.includes(v)), option.value]);
  };

  const chip = (option) => {
    const { value: v, label: text, Icon, danger } = option;
    const on = chosen.includes(v);
    const box = disabled ? 'border-field bg-input opacity-50' : on ? (danger ? 'border-danger bg-danger-soft' : 'border-primary bg-primary-soft') : 'border-field bg-white';
    const tone = disabled ? 'text-muted' : on ? (danger ? 'text-danger-dark' : 'text-primary-dark') : 'text-slate';
    const iconColor = on ? (danger ? '#B02A2A' : COLORS.primary) : '#5B6B84';
    return (
      <Pressable
        key={v} onPress={() => choose(option)} disabled={disabled}
        accessibilityRole={multiple ? 'checkbox' : 'radio'} accessibilityState={{ checked: on, disabled: !!disabled }} accessibilityLabel={text}
        className={`min-h-[44px] items-center justify-center gap-1.5 rounded-full border-[1.5px] px-3 py-2 ${disabled ? '' : 'active:opacity-80'} ${columns ? 'flex-1 flex-row' : 'flex-row'} ${box}`}
      >
        {Icon ? <Icon size={15} color={iconColor} strokeWidth={2} /> : null}
        <Text className={`flex-shrink text-center font-inter-bold text-[12.5px] leading-4 ${tone}`}>{text}</Text>
      </Pressable>
    );
  };

  if (!columns) {
    return (
      <View accessibilityRole={multiple ? undefined : 'radiogroup'} accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }} className="flex-row flex-wrap gap-2">
        {options.map(chip)}
      </View>
    );
  }

  // Rows of `columns` chips. A short last row gets empty spacers so its chips are the same
  // width as the rest instead of stretching across the row.
  const rows = [];
  for (let i = 0; i < options.length; i += columns) rows.push(options.slice(i, i + columns));
  return (
    <View accessibilityRole={multiple ? undefined : 'radiogroup'} accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }} className="gap-2">
      {rows.map((row) => (
        <View key={row[0].value} className="flex-row gap-2">
          {row.map(chip)}
          {Array.from({ length: columns - row.length }, (_, i) => <View key={`pad${i}`} className="flex-1" />)}
        </View>
      ))}
    </View>
  );
}

// How the switch itself is laid out: always left to right inside, and mirrored as a whole in a right-to-left language (Arabic), so "on" is at the start of the
// reading direction there (the left). The app turns on right to left with a CSS `direction: 'rtl'` on its root view (app/_layout.js), not with I18nManager.
// react-native-web places the thumb with logical properties (start / marginStart / insetInlineStart) that IT turns into left / margin-left by its own idea of
// the direction (still left to right), while the browser lays the thumb out (alignSelf: flex-start) right to left: the two disagree and the thumb lands outside
// the track. With the switch's own box left to right the two always agree, on the web and on phones; the mirror then gives the right-to-left look. Same size
// in every language; nothing about the value, the callback or the row's touch area and accessibility changes.
export const switchBoxStyle = (isRTL) => (isRTL ? { direction: 'ltr', transform: [{ scaleX: -1 }] } : { direction: 'ltr' });

// A labelled on/off switch. The whole row is the control, so it is easy to hit.
export function SwitchRow({ label, value, onChange, last }) {
  const { isRTL } = useApp();
  return (
    <Pressable
      onPress={() => onChange(!value)} accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: value }}
      className={`min-h-[48px] flex-row items-center justify-between gap-3 py-1.5 ${last ? '' : 'border-b border-divider'}`}
    >
      <Text className="flex-1 text-[14.5px] text-navy">{label}</Text>
      <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={switchBoxStyle(isRTL)}>
        {/* `activeThumbColor` is for the browser only: react-native-web ignores `thumbColor` while a switch is on and would draw its own teal thumb. */}
        <Switch value={value} trackColor={{ false: '#E1E7F0', true: COLORS.primary }} thumbColor="#FFFFFF" activeThumbColor="#FFFFFF" ios_backgroundColor="#E1E7F0" />
      </View>
    </Pressable>
  );
}

// Matches the backend's allowed types (backend src/middleware/upload.middleware.js).
export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

// "42 KB", "1.4 MB" in the language the app shows (lib/fileSizeText.js); the numbers are unchanged.
export function formatFileSize(bytes) {
  if (!bytes) return '';
  return formatFileSizeText(bytes);
}

// The medical reports on the form: a tile for each file (with a remove button), an "Add file"
// tile and a "Camera" link. Each file is checked here, before the request is sent, so a bad
// one is caught while the person can still fix it.
//
// `charterFormats` (Private Charter only): PDF and JPEG are the only formats. The picker is told so, and every file (picked or from the camera) is checked by name, MIME type and its first bytes
// BEFORE anything else (lib/charterReportFiles.js); a refused file is dropped here and never reaches the form's files, so it can never be queued for upload. The size rules below apply as always.
//
// `maxFiles` and `multiple` are for adding to a request that exists already (default: the request
// form's own limit, any number of files). With `multiple={false}` it holds one file: picking another
// replaces it (and a pick that is not accepted leaves the current one alone).
export function ReportTiles({ files, onChange, title, maxFiles = MAX_REPORT_FILES, multiple = true, charterFormats = false }) {
  const { t, toast } = useApp();
  const limit = multiple ? maxFiles : 1;

  // Every source of a file comes through here, with or without a size: a size the picker did not give (the camera often does not) is READ from the file first (lib/fileSize.js), so the 10 MB
  // limit is applied to camera photos, picked documents and files added to an existing request alike. A size that cannot be read stays unknown and the file is accepted (the server holds it to
  // 10 MB too); an empty file is refused.
  const add = async (pickedFiles) => {
    const vetted = await Promise.all(pickedFiles.map((file) => vetReportFile(file, { charter: charterFormats, readSize: readFileSize, readHead: readFileHead, allowedTypes: ALLOWED_MIME_TYPES })));
    const next = multiple ? [...files] : [];
    for (const { file, problem } of vetted) {
      if (problem === 'charter_type') { toast(t('req_file_type_charter')); continue; }
      if (problem === 'type') { toast(t('req_file_type')); continue; }
      if (problem === 'too_big') { toast(t('req_file_big')); continue; }
      if (problem === 'empty') { toast(t('srv_file_empty')); continue; }
      if (next.some((f) => f.uri === file.uri || (f.name === file.name && f.size === file.size))) continue;
      if (next.length >= limit) { toast(t('req_file_max').replace('{n}', limit)); break; }
      next.push(file);
    }
    onChange(multiple || next.length ? next : files);
  };

  const pickFiles = async () => {
    const result = await DocumentPicker.getDocumentAsync({ type: charterFormats ? CHARTER_REPORT_MIME_TYPES : ALLOWED_MIME_TYPES, multiple, copyToCacheDirectory: true });
    if (result.canceled) return;
    // The picker's `type` is only a hint to the OS file dialog, so each file is checked in add().
    await add(result.assets.map((a) => ({ uri: a.uri, name: a.name, mimeType: a.mimeType, size: a.size })));
  };

  const takePhoto = async () => {
    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) { toast(t('req_camera_denied')); return; }
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.7 });
      if (result.canceled) return;
      const a = result.assets[0];
      await add([{ uri: a.uri, name: a.fileName || `report-${Date.now()}.jpg`, mimeType: a.mimeType || 'image/jpeg', size: a.fileSize }]);
    } catch {
      toast(t('req_camera_failed'));
    }
  };

  const remove = (uri) => onChange(files.filter((f) => f.uri !== uri));

  return (
    <View>
      <FieldHeader
        title={title}
        right={Platform.OS === 'web' ? null : (
          <Pressable onPress={takePhoto} accessibilityRole="button" accessibilityLabel={t('req_camera')} className="min-h-[44px] flex-row items-center gap-1.5 px-1 active:opacity-70">
            <Camera size={16} color={COLORS.primary} strokeWidth={2.2} />
            <Text className="font-inter-bold text-[13.5px] text-primary">{t('req_camera')}</Text>
          </Pressable>
        )}
      />
      <View className="flex-row flex-wrap gap-2.5">
        {files.map((file) => (
          <View key={file.uri} className="h-[104px] w-[104px] justify-between rounded-2xl border border-line bg-primary-soft p-2.5">
            <FileText size={20} color={COLORS.primary} />
            <View>
              <Text className="font-inter-bold text-[11.5px] text-navy" numberOfLines={2}>{file.name}</Text>
              <Text className="mt-0.5 text-[12px] text-muted">{formatFileSize(file.size)}</Text>
            </View>
            <Pressable
              onPress={() => remove(file.uri)} accessibilityRole="button" accessibilityLabel={`${t('req_file_remove')} ${file.name}`}
              hitSlop={{ top: 8, left: 8, right: 8, bottom: 8 }}
              className="absolute right-1 top-1 h-7 w-7 items-center justify-center rounded-full bg-white active:opacity-70"
            >
              <X size={14} color="#45526B" strokeWidth={2.6} />
            </Pressable>
          </View>
        ))}
        <Pressable
          onPress={pickFiles} accessibilityRole="button" accessibilityLabel={t('req_add_file')}
          className="h-[104px] w-[104px] items-center justify-center gap-1.5 rounded-2xl border-[1.5px] border-dashed border-[#C7D3E5] bg-input active:opacity-80"
        >
          <Upload size={20} color={COLORS.primary} />
          <Text className="font-inter-bold text-[12px] text-muted">{t('req_add_file')}</Text>
        </Pressable>
      </View>
      <Text className="mt-2 text-[11.5px] text-faint">{t(charterFormats ? 'upload_hint_charter' : 'upload_hint')}</Text>
    </View>
  );
}
