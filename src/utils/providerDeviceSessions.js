/**
 * كم جهازاً ما زال داخلاً بحساب المزود فعلاً — لصفحة «أجهزة المزودين».
 *
 * «جهاز واحد لكل حساب» يُخرج الجهاز السابق عند دخول جديد برمز التحقق فقط، فالحسابات التي دخلت من
 * جهازين قبله ولم تدخل بعده بقيت على الجهازين (الطلب #100005659: موقع المزود يتبدّل بين جوالين).
 */
const DAY = 86400000;
export const CONNECTED_WINDOW_MS = DAY;

// منذ هذا النشر يلغي verifyOTP جلسات الأجهزة السابقة عند كل دخول برمز
export const REVOKE_ON_LOGIN_SINCE_MS = Date.parse('2026-11-17T09:51:00Z');

// أرقام مراجعة المتاجر: يدخلها أكثر من مراجع عمداً ولا يُخرجها السيرفر (OTP_TEST_PHONES في functions)
const SHARED_TEST_PHONES = ['966500000000', '966511111111'];

/**
 * @param {object} input
 * @param {{ lastSeenMs: number }[]} input.devices أجهزة ترسل نبضاً (تطبيق 5.5.32 فما فوق)
 * @param {{ deviceId: string|null, at: number }[]} input.logins كل الدخول برمز التحقق، بلا حد زمني
 * @param {string} input.phone
 * @param {number} input.devicesRevokedAtMs آخر «إخراج كل الأجهزة» من الإدارة، أو 0
 * @param {number} input.nowMs
 */
/** جهاز ظهر قبل إخراج الإدارة لم يعد داخلاً، ولو كان ظهوره خلال آخر 24 ساعة */
export const isDeviceConnected = (device, devicesRevokedAtMs, nowMs) => nowMs - device.lastSeenMs <= CONNECTED_WINDOW_MS
  && device.lastSeenMs > (devicesRevokedAtMs || 0);

export function summarizeDeviceSessions({ devices = [], logins = [], phone = '', devicesRevokedAtMs = 0, nowMs }) {
  const isSharedTestAccount = SHARED_TEST_PHONES.includes(String(phone));
  const connectedCount = devices.filter((d) => isDeviceConnected(d, devicesRevokedAtMs, nowMs)).length;

  const lastLoginMs = logins.reduce((latest, login) => Math.max(latest, login.at || 0), 0);
  const wereSessionsEnded = devicesRevokedAtMs > 0 || lastLoginMs >= REVOKE_ON_LOGIN_SINCE_MS;
  const loginDeviceIds = new Set(logins.map((login) => login.deviceId).filter(Boolean));
  const unkickedDeviceCount = wereSessionsEnded ? 0 : loginDeviceIds.size;
  const hasUnkickedDevices = !isSharedTestAccount && unkickedDeviceCount > 1;

  return {
    connectedCount,
    unkickedDeviceCount,
    hasUnkickedDevices,
    needsRevoke: !isSharedTestAccount && (connectedCount > 1 || hasUnkickedDevices),
  };
}
