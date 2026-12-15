/* global describe, test, expect, __dirname */
// The shared on/off switch (SwitchRow in components/request/fields.js).
// In Arabic the app turns RTL with a CSS `direction: rtl` style, but React Native Web
// still positions the switch thumb as if the page were LTR. The two disagree, and the
// thumb ends up outside the track. SwitchRow fixes this by drawing the switch in LTR,
// then mirroring it in RTL so "on" still sits on the reading-start side.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'request', 'fields.js'), 'utf8');

// Evaluate the pure style helper from its source line (fields.js pulls in React Native).
const helperLine = src.match(/export const switchBoxStyle = (\(isRTL\) => .*);/);
const switchBoxStyle = helperLine ? new Function(`return ${helperLine[1]}`)() : null;

const rowStart = src.indexOf('export function SwitchRow(');
const row = src.slice(rowStart, src.indexOf('\n}\n', rowStart));

describe('switchBoxStyle', () => {
  test('is defined', () => {
    expect(typeof switchBoxStyle).toBe('function');
  });

  test('LTR draws the switch in LTR with no mirroring', () => {
    expect(switchBoxStyle(false)).toEqual({ direction: 'ltr' });
  });

  test('RTL draws the switch in LTR, then mirrors it', () => {
    expect(switchBoxStyle(true)).toEqual({ direction: 'ltr', transform: [{ scaleX: -1 }] });
  });

  test('the size never changes: only the direction and a mirror flip', () => {
    for (const rtl of [false, true]) {
      const s = switchBoxStyle(rtl);
      for (const k of ['width', 'height', 'margin', 'padding', 'position', 'left', 'right', 'start', 'end']) {
        expect(s).not.toHaveProperty(k);
      }
    }
  });
});

describe('SwitchRow', () => {
  test('wraps the switch in the direction-safe box', () => {
    expect(row).toContain('const { isRTL } = useApp();');
    expect(row).toContain('style={switchBoxStyle(isRTL)}');
  });

  test('keeps the whole row as the control, with the same callback and accessibility', () => {
    expect(row).toContain('onPress={() => onChange(!value)}');
    expect(row).toContain('accessibilityRole="switch"');
    expect(row).toContain('accessibilityLabel={label}');
    expect(row).toContain('accessibilityState={{ checked: value }}');
    expect(row).toContain('min-h-[48px]');
  });

  test('the inner switch stays hidden from screen readers and touches', () => {
    expect(row).toContain('pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants"');
  });

  test('the switch colours and white thumb are unchanged', () => {
    expect(row).toContain('<Switch value={value} trackColor={{ false: \'#E1E7F0\', true: COLORS.primary }} thumbColor="#FFFFFF" activeThumbColor="#FFFFFF" ios_backgroundColor="#E1E7F0" />');
  });

  test('the label keeps its flexible width so it follows the text direction', () => {
    expect(row).toContain('<Text className="flex-1 text-[14.5px] text-navy">{label}</Text>');
  });
});

describe('screens using SwitchRow', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', '..', 'app', ...p.split('/')), 'utf8');
  test.each(['notifications.js', 'request/step2.js'])('%s uses the shared SwitchRow, not a bare Switch', (file) => {
    const s = read(file);
    expect(s).toContain('<SwitchRow');
    expect(s).not.toMatch(/<Switch[\s>]/);
  });
});
