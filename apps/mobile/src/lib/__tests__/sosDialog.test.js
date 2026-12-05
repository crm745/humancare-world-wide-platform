/* global describe, test, expect, jest, __dirname */
// The "Emergency Help" dialog: two helplines, each with Call and WhatsApp (components/sos/SosModal.js).
const fs = require('fs');
const path = require('path');
const { SOS_HELPLINES, EMERGENCY_TEL, EMERGENCY_DISPLAY } = require('../../data/mock');
const { emergencyUrl, whatsappUrl } = require('../sos');
const { openLink } = require('../openLink');

const SRC = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').split('\r\n').join('\n');
const dialog = read('components/sos/SosModal.js');

describe('the two helplines, from one list', () => {
  test('India (the existing constant) and then the UAE', () => {
    expect(SOS_HELPLINES).toEqual([
      { iso: 'IN', label: 'country_india', display: '+91 96999 99065', tel: '+919699999065', whatsapp: '919699999065' },
      { iso: 'AE', label: 'country_uae_global', display: '+971 585 787878', tel: '+971585787878', whatsapp: '971585787878' },
    ]);
    expect([SOS_HELPLINES[0].display, SOS_HELPLINES[0].tel]).toEqual([EMERGENCY_DISPLAY, EMERGENCY_TEL]);
  });
  test('each Call and each WhatsApp opens its own address, with no message written in advance', () => {
    expect(SOS_HELPLINES.map((line) => emergencyUrl(line.tel))).toEqual(['tel:+919699999065', 'tel:+971585787878']);
    expect(SOS_HELPLINES.map((line) => whatsappUrl(line.whatsapp))).toEqual(['https://wa.me/919699999065', 'https://wa.me/971585787878']);
  });
  test('every line gets both buttons', () => {
    expect(dialog).toContain('{SOS_HELPLINES.map((line, index) => {');
    expect(dialog).toContain('onPress={() => act(emergencyUrl(line.tel), line)}');
    expect(dialog).toContain('onPress={() => act(whatsappUrl(line.whatsapp), line)}');
  });
});

describe('opening and closing', () => {
  test.each(['components/sos/SosFab.js', 'components/home/SosBar.js'])('%s opens this dialog', (file) => {
    const source = read(file);
    expect(source).toMatch(/import \{ SosModal \} from '\.(\.\/sos)?\/SosModal';/);
    expect(source).toContain('<SosModal visible={open} onClose={() => setOpen(false)} />');
  });
  test('Cancel, the backdrop and the Android back button all close it', () => {
    expect(dialog).toContain('onRequestClose={onClose}');
    expect(dialog).toMatch(/testID="sos-backdrop"[^>]*onPress=\{onClose\}/);
    expect(dialog).toMatch(/accessibilityRole="button" onPress=\{onClose\}/);
  });
  test('after a link is opened, or could not be, the dialog closes; the message then carries the number', async () => {
    expect(dialog).toContain("const act = (url, line) => open(url, t('sos_open_failed', { number: ltr(line.display) })).then(onClose);");
    const onError = jest.fn();
    await expect(openLink('tel:+971585787878', { open: () => Promise.reject(new Error('no dialler')), onError })).resolves.toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });
  test('the old Call / Cancel pop-up is not used anywhere', () => {
    expect(dialog).not.toMatch(/sos_modal_title|sos_modal_body|sos_modal_call|<Bell|variant="sos"/);
  });
});

describe('compact on every screen size', () => {
  test('small header, 38 circles inside 48 tap targets, tight rows', () => {
    expect(dialog).toContain('width: 40, height: 40, borderRadius: 20');
    expect(dialog).toContain('<Headset size={20}');
    expect(dialog).toContain('width: 38, height: 38, borderRadius: 19');
    expect(dialog).toContain('minWidth: 48, minHeight: 48');
    expect(dialog).toContain('paddingVertical: 8, borderTopWidth: index ? 1 : 0');
  });
  test('Cancel is outside the scroll area, so it stays in reach on a short screen', () => {
    expect(dialog).toContain("<ScrollView style={{ flexGrow: 0, flexShrink: 1 }}");
    expect(dialog.indexOf('</ScrollView>')).toBeLessThan(dialog.indexOf("t('sos_modal_cancel')"));
    expect(dialog).toContain('hitSlop={4}');
  });
  test('the safe areas are kept clear', () => {
    expect(dialog).toContain('paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12');
  });
});

describe('design and accessibility', () => {
  test('the backdrop, the dialog, the two colours and the 200 ms entrance', () => {
    expect(dialog).toContain('<View className="bg-navy/55" style={StyleSheet.absoluteFill} />');
    expect(dialog).toContain("maxWidth: 340, maxHeight: '100%', flexShrink: 1, backgroundColor: '#FFFFFF', borderRadius: 20");
    expect(dialog).toContain("const RED = '#C53030';");
    expect(dialog).toContain("const GREEN = '#187A3F';");
    expect(dialog).toContain('toValue: 1, duration: 200');
    expect(dialog).toContain('[0.96, 1]');
    expect(dialog).toContain('if (!visible || reduceMotion) return undefined;'); // Reduce Motion: shown at once
  });
  test('a dialog that keeps the focus, scrolls when it must, and never wraps a number', () => {
    expect(dialog).toContain('accessibilityViewIsModal');
    expect(dialog).toContain('<ScrollView');
    expect(dialog).toContain('numberOfLines={1} adjustsFontSizeToFit');
    expect(dialog).toContain("writingDirection: 'ltr'");
    expect(dialog).toContain("direction: isRTL ? 'rtl' : 'ltr'");
    expect(dialog).toContain('minWidth: 48, minHeight: 48');
    expect(dialog).toContain("a11yLabel={t('sos_call_a11y', values)}");
    expect(dialog).toContain("a11yLabel={t('sos_whatsapp_a11y', values)}");
  });
});
