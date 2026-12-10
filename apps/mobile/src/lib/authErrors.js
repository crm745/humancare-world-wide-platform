// The sign-in, sign-up, code and account messages, in the person's language. The auth API (backend/src/modules/auth) sends most refusals as fixed English text without a code, and
// lib/phoneAuthErrors.js turns Firebase's phone-auth errors into fixed English text too. This recognises those exact texts (and the two that carry a number) and gives the dictionary text instead.
// Display only: the error itself, its code and its message stay as they were, and any text not listed here is shown exactly as it arrived (lib/errorText.js).
//
//   authErrorText(err, t)   the translated text for a known auth message, else null

// Exact English text -> dictionary key. Every English value in the dictionary is the same text, so English is unchanged.
export const AUTH_MESSAGES = Object.freeze({
  // backend auth API
  'Enter a valid mobile number for the selected country.': 'change_err_mobile',
  'Enter a valid email address.': 'change_err_email',
  'Enter a valid mobile number or email address.': 'auth_err_id_invalid',
  'The phone country does not match the mobile number.': 'auth_err_phone_country',
  'Request a new code from the app.': 'auth_err_resend_in_app',
  'No account found for this email. Please sign up first.': 'auth_err_no_account',
  'Invalid credentials': 'auth_err_credentials',
  'Account not found': 'auth_err_account_not_found',
  'That is already your mobile number.': 'auth_err_same_mobile',
  'That is already your email address.': 'auth_err_same_email',
  'That is now in use by another account.': 'auth_err_in_use',
  'Please use a permanent email address, not a temporary/disposable one.': 'auth_err_disposable_email',
  'Enter a valid name.': 'auth_err_name',
  'Enter your first name and your last name.': 'auth_err_full_name',
  'Current password is incorrect.': 'auth_err_current_password',
  'Choose a new password that is different from the current one.': 'auth_err_same_password',
  'Please accept the Terms and Conditions and Privacy Policy to continue.': 'auth_err_consent',
  'This mobile number already has an account. Log in with it instead.': 'auth_err_mobile_exists',
  'An account already uses this email. Log in with your mobile/email and password instead.': 'auth_err_email_exists',
  'Finish creating your account.': 'auth_err_finish_signup',
  'Please confirm that you want to delete your account.': 'auth_err_confirm_delete',
  'Password must be at least 8 characters': 'pwd_err_min',
  'Your session has ended. Please log in again.': 'docs_err_session',
  'Too many login attempts. Please try again in a few minutes.': 'auth_err_login_throttled',
  'Too many verification codes requested. Please wait a few minutes before trying again.': 'auth_err_otp_throttled',
  'Too many verification codes requested. Please try again later.': 'auth_err_otp_throttled_later',
  'Too many attempts. Please try again in a few minutes.': 'srv_rate_limited',
  'Too many requests. Please try again in a few minutes.': 'srv_rate_limited',
  // Firebase phone auth (lib/phoneAuthErrors.js)
  'Incorrect code.': 'otp_err_invalid',
  'Enter all 6 digits.': 'err_enter_6_digits',
  'Code expired.': 'otp_err_expired',
  'Too many attempts. Please wait a while and try again.': 'srv_rate_limited',
  "We can't send more codes right now. Please try again later.": 'auth_err_otp_quota',
  "This mobile number isn't valid.": 'err_valid_mobile',
  'No internet connection. Please try again.': 'net_load_offline',
  "We can't send codes to this country's numbers yet. Please contact support.": 'auth_err_sms_country',
  "We can't send SMS codes right now. Please try again later or contact support.": 'auth_err_sms_unavailable',
  'Something went wrong with the code. Please try again.': 'auth_err_code_generic',
});

// The texts that carry a number: only the number is taken from the text, and only digits are accepted.
const PATTERNS = Object.freeze([
  { regex: /^Please wait (\d{1,4})s before requesting another code\.$/, key: () => 'auth_err_wait_seconds' },
  { regex: /^Too many failed attempts\. Please try again in (\d{1,4}) minutes?\.$/, key: (n) => (n === 1 ? 'auth_err_locked_one' : 'auth_err_locked_other') },
]);

const own = (object, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

// t(key) that says whether the key exists: the app's t() returns the key itself for a missing one.
function lookup(t, key, values) {
  const text = typeof t === 'function' ? t(key, values) : undefined;
  return typeof text === 'string' && text !== '' && text !== key ? text : null;
}

export function authErrorText(err, t) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (!message) return null;
  const key = own(AUTH_MESSAGES, message);
  if (key) return lookup(t, key);
  for (const item of PATTERNS) {
    const match = item.regex.exec(message);
    if (!match) continue;
    const n = Number(match[1]);
    return lookup(t, item.key(n), { n });
  }
  return null;
}
