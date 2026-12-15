/* global describe, test, expect, __dirname */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === '__tests__' ? [] : sourceFiles(p);
    return p.endsWith('.js') ? [p] : [];
  });
}

describe('the emergency number lives in one place', () => {
  test('Request Details "Contact team" dials the shared EMERGENCY_TEL', () => {
    const details = read('app/request-details.js');
    expect(details).toContain("import { EMERGENCY_TEL } from '../data/mock';");
    expect(details).toContain('onContact={() => open(`tel:${EMERGENCY_TEL}`)}');
  });
  test('no screen or component writes a phone number into a tel: link by hand', () => {
    const offenders = sourceFiles(SRC)
      .filter((f) => !f.endsWith(path.join('data', 'mock.js')))
      .filter((f) => /['"`]tel:\+?\d/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});

describe('no patient-facing text is drawn below 12 px with a class size', () => {
  test('the service stat labels, the form step labels, the download percentage and the file size are 12 px', () => {
    expect(read('app/service/[key].js')).toContain('text-center text-[12px] leading-4 text-faint">{st.label}');
    expect(read('components/request/RequestFrame.js')).toContain('mt-2 text-[12px] uppercase tracking-[0.8px]');
    expect(read('components/documents/DocumentCard.js')).toContain('<Text className="text-[12px] text-faint">{`${percent}%`}</Text>');
    expect(read('components/request/fields.js')).toContain('<Text className="mt-0.5 text-[12px] text-muted">{formatFileSize(file.size)}</Text>');
  });
  test('no 10 or 10.5 px text class is left outside the Corporate screens', () => {
    const offenders = sourceFiles(SRC)
      .filter((f) => !path.basename(f).startsWith('corporate'))
      .filter((f) => /text-\[10(\.5)?px\]/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});

describe('the OTP screen edit controls', () => {
  const otp = read('components/OtpScreen.js');
  test('"Edit" reads at the size of the sentence it sits in, and is announced as a link', () => {
    expect(otp).toContain('<Text accessibilityRole="link" className="font-inter-bold text-primary" onPress={startEdit}>');
    expect(otp).not.toContain('text-[11px] text-primary');
  });
  test('Cancel and Save are buttons with a taller touch area (the row margin moved into their padding)', () => {
    expect(otp).toContain('<View className="flex-row justify-end gap-4">');
    expect(otp).toContain('accessibilityRole="button" className="px-1 py-2.5 font-inter-bold text-[13.5px] text-faint"');
    expect(otp).toContain('accessibilityState={{ disabled: Boolean(savingEdit || isOffline) }} className="px-1 py-2.5 font-inter-bold text-[13.5px] text-primary"');
  });
});

describe('Personal Details text buttons', () => {
  test('"Edit" and "Change" are at least 44 x 44 even when the word is short (Japanese, Chinese, Arabic), the word kept at the end', () => {
    const pd = read('app/personal-details.js');
    expect((pd.match(/className="min-h-\[44px\] min-w-\[44px\] items-end justify-center pl-3"/g) || [])).toHaveLength(2);
  });
});

describe('small icon buttons are reachable and announced', () => {
  const layout = read('components/layout.js');
  const icon = layout.slice(layout.indexOf('export function IconButton'), layout.indexOf('export function BackButton'));
  const back = layout.slice(layout.indexOf('export function BackButton'), layout.indexOf('export function TopBar'));

  test('IconButton is a button with a spoken label and a touch area widened to 44 px', () => {
    expect(icon).toContain('accessibilityRole="button"');
    expect(icon).toContain('accessibilityLabel={label}');
    expect(icon).toContain('hitSlop={8}'); // 28-34 px drawn + 2 x 8 = at least 44 px to touch
  });
  test('BackButton says "Back" and reaches 44 px', () => {
    expect(back).toContain('accessibilityRole="button"');
    expect(back).toContain("accessibilityLabel={t('home_back')}");
    expect(back).toContain('hitSlop={4}'); // 36 px drawn + 2 x 4 = 44 px
  });
  test('every IconButton in the app is given a label', () => {
    const uses = sourceFiles(SRC).flatMap((f) => fs.readFileSync(f, 'utf8').match(/<IconButton\b[^>]*>/g) || []);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/label=\{t\('/);
  });
  test('the filter button label is translated in all six languages', () => {
    const i18n = require('../../data/i18n.json');
    const expected = { EN: 'Filters', HI: 'फ़िल्टर', AR: 'عوامل التصفية', DE: 'Filter', JA: 'フィルター', 'ZH-CN': '筛选' };
    for (const [lang, text] of Object.entries(expected)) expect(i18n[lang].a11y_filters).toBe(text);
  });
});
