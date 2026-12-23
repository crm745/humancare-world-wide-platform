/* global describe, test, expect, jest, __dirname */
const fs = require('fs');
const path = require('path');
const { EMERGENCY_TEL, EMERGENCY_DISPLAY } = require('../../data/mock');
const { emergencyUrl } = require('../sos');
const { openLink } = require('../openLink');

const cantConnectSource = fs.readFileSync(path.join(__dirname, '../../app/cant-connect.js'), 'utf8').replace(/\r\n/g, '\n');
const authGateSource = fs.readFileSync(path.join(__dirname, '../../components/AuthGate.js'), 'utf8').replace(/\r\n/g, '\n');
const sosModalSource = fs.readFileSync(path.join(__dirname, '../../components/sos/SosModal.js'), 'utf8').replace(/\r\n/g, '\n');

describe('CantConnect and AuthGate SOS emergency action', () => {
  test.each([
    ['app/cant-connect.js', cantConnectSource],
    ['components/AuthGate.js', authGateSource],
  ])('%s renders an accessible SOS button opening SosModal and has no Log in link', (_name, source) => {
    expect(source).toContain("import { SosModal } from '../components/sos/SosModal';".replace('../components/sos/SosModal', _name.includes('AuthGate') ? './sos/SosModal' : '../components/sos/SosModal'));
    expect(source).toContain('variant="sos"');
    expect(source).toContain("title={t('sos_title')}");
    expect(source).toContain("accessibilityLabel={t('sos_fab_a11y')}");
    expect(source).toContain('onPress={() => setSosOpen(true)}');
    expect(source).toContain('<SosModal visible={sosOpen} onClose={() => setSosOpen(false)} />');
    expect(source).not.toContain("t('login_btn')");
    expect(source).not.toContain('TextButton');
  });

  test('does not hardcode phone numbers or touch auth tokens/backend APIs', () => {
    expect(cantConnectSource).not.toMatch(/\+91|9699999065|96999 99065|tel:|EMERGENCY_TEL|EMERGENCY_DISPLAY/);
    expect(cantConnectSource).not.toMatch(/apiGet|apiPost|fetch\(|from '\.\.?\/(lib\/)?session'/);
  });

  test('SosModal uses EMERGENCY_TEL/EMERGENCY_DISPLAY, closes on cancel, and dials tel: URI on Call Now', async () => {
    expect(sosModalSource).toContain("import { EMERGENCY_DISPLAY, EMERGENCY_TEL } from '../../data/mock';");
    expect(sosModalSource).toContain('const call = () => { onClose(); open(emergencyUrl(EMERGENCY_TEL)); };');
    expect(sosModalSource).toContain("title={t('sos_modal_cancel')} onPress={onClose}");

    const opened = [];
    const ok = await openLink(emergencyUrl(EMERGENCY_TEL), {
      open: async (url) => { opened.push(url); },
      onError: jest.fn(),
    });
    expect(ok).toBe(true);
    expect(opened).toEqual([`tel:${EMERGENCY_TEL}`]);
    expect(EMERGENCY_DISPLAY).toBe('+91 96999 99065');
  });
});
