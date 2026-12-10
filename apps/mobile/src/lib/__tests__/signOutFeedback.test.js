/* global describe, test, expect, jest */
// Signing out removes the feedback saved on this phone (lib/feedback.js): only the `hc_feedback:` keys, nothing else, for Log out and the idle
// timeout alike (both go through signOutSession). Dummy data only.
const mockStore = new Map();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k) => (mockStore.has(k) ? mockStore.get(k) : null)),
    setItem: jest.fn(async (k, v) => { mockStore.set(k, v); }),
    getAllKeys: jest.fn(async () => [...mockStore.keys()]),
    multiRemove: jest.fn(async (keys) => { keys.forEach((k) => mockStore.delete(k)); }),
  },
}));
jest.mock('../api', () => ({ API_BASE_URL: 'https://example.invalid' }));
jest.mock('../session', () => ({ getRefreshToken: jest.fn(async () => 'refresh-token'), clearTokens: jest.fn(async () => {}) }));
jest.mock('../serverLogout', () => ({ revokeServerSession: jest.fn(async () => {}) }));
jest.mock('../pushNotifications', () => ({ unregisterThisDevice: jest.fn(async () => ({ ok: true })) }));

const { signOutSession } = require('../signOut');

const seed = () => {
  mockStore.clear();
  mockStore.set('hc_feedback:req-dummy-1', JSON.stringify({ rating: 4, comment: 'Dummy', submittedAt: '2026-12-12T10:00:00.000Z' }));
  mockStore.set('hc_feedback:req-dummy-2', JSON.stringify({ rating: 5, comment: '', submittedAt: '2026-12-12T11:00:00.000Z' }));
  mockStore.set('hc_payment_attempt:inv-dummy', '{"key":"hc_x"}');
  mockStore.set('humancare_language', 'AR');
  mockStore.set('getting_started_seen', '1');
};

describe('sign-out and saved feedback', () => {
  test('patient Log out removes every hc_feedback: key and keeps everything else', async () => {
    seed();
    const result = await signOutSession({ isCorporate: false });
    expect(result).toEqual({ push: { ok: true } });
    expect([...mockStore.keys()].sort()).toEqual(['getting_started_seen', 'hc_payment_attempt:inv-dummy', 'humancare_language']);
  });
  test('corporate sign-out too', async () => {
    seed();
    await signOutSession({ isCorporate: true });
    expect([...mockStore.keys()].filter((k) => k.startsWith('hc_feedback:'))).toEqual([]);
    expect(mockStore.get('humancare_language')).toBe('AR');
  });
  test('it still clears when ending the session fails', async () => {
    seed();
    const { clearTokens } = require('../session');
    clearTokens.mockImplementationOnce(async () => { throw new Error('store unavailable'); });
    await signOutSession({ isCorporate: false }).catch(() => undefined);
    expect([...mockStore.keys()].filter((k) => k.startsWith('hc_feedback:'))).toEqual([]);
  });
});
