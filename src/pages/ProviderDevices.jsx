import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, collectionGroup, getDocs } from 'firebase/firestore';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import {
  AlertTriangle, ChevronDown, Loader2, LogOut, RefreshCw, Search, Smartphone, Users,
} from 'lucide-react';
import { db } from '../services/firebase';
import { revokeProviderDevices, sendAdminPushToProviders } from '../services/adminService';
import { isDeviceConnected, summarizeDeviceSessions } from '../utils/providerDeviceSessions';

/**
 * كم جهازاً داخل بكل حساب مزود — لكشف الحساب الذي يستخدمه أكثر من شخص.
 * المصدران:
 *  - providers/{id}/devices: كل جهاز يسجّل نفسه مع النبض (تطبيق 5.5.32 فما فوق) → «متصل الآن» = ظهر خلال 24 ساعة
 *  - providers/{id}/loginSessions: كل دخول برمز التحقق (كل النسخ) → أجهزة دخلت خلال 60 يوماً
 */
const DAY = 86400000;
const LOGIN_WINDOW = 60 * DAY;
const BULK_REVOKE_CONCURRENCY = 4;
// الإشعار ترسله Cloud Function بعد إنشاء مستنده، والإخراج يمسح رمز الإشعارات: يُمهل قبل البدء
const NOTICE_LEAD_MS = 20000;
const BULK_FILTERS = ['multiNow', 'unkicked'];
const DEFAULT_NOTICE = {
  title: 'سجّل الدخول من جديد',
  message: 'حسابك كان مفتوحاً على أكثر من جهاز، فتم تسجيل الخروج من كل الأجهزة. افتح التطبيق وسجّل الدخول من جوالك لتستمر في استقبال الطلبات.',
};

const toMs = (v) => {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v.seconds) return v.seconds * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};
const fmt = (ms) => (ms ? format(new Date(ms), 'dd MMM، HH:mm', { locale: ar }) : '—');
const nameOf = (p) => p.fullName || [p.firstName, p.lastName].filter(Boolean).join(' ') || '—';
const deviceLabel = (d) => [d.brand, d.model].filter(Boolean).join(' ') || d.deviceId?.slice(0, 10) || 'جهاز';

const FILTERS = [
  { key: 'multiNow', label: 'أكثر من جهاز متصل الآن' },
  { key: 'unkicked', label: 'دخل من أكثر من جهاز ولم يُخرج أحدها' },
  { key: 'multi60', label: 'أكثر من جهاز خلال 60 يوماً' },
  { key: 'mismatch', label: 'جهاز الإشعارات غير جهاز الدخول' },
  { key: 'all', label: 'الكل' },
];

export default function ProviderDevices() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('multiNow');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const [bulk, setBulk] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [providersSnap, devicesSnap, loginsSnap] = await Promise.all([
        getDocs(collection(db, 'providers')),
        getDocs(collectionGroup(db, 'devices')),
        getDocs(collectionGroup(db, 'loginSessions')),
      ]);
      const now = Date.now();
      const devicesBy = new Map();
      devicesSnap.forEach((d) => {
        const providerId = d.ref.parent.parent?.id;
        if (!providerId) return;
        if (!devicesBy.has(providerId)) devicesBy.set(providerId, []);
        devicesBy.get(providerId).push({ ...d.data(), lastSeenMs: toMs(d.data().lastSeenAt) });
      });
      const loginsBy = new Map();
      // بلا حد زمني: جهاز دخل قبل أكثر من 60 يوماً ولم يُخرجه أحد ما زال داخلاً
      const allLoginsBy = new Map();
      loginsSnap.forEach((d) => {
        const providerId = d.ref.parent.parent?.id;
        const data = d.data();
        const at = toMs(data.loggedInAt);
        if (!providerId) return;
        if (!allLoginsBy.has(providerId)) allLoginsBy.set(providerId, []);
        allLoginsBy.get(providerId).push({ deviceId: data.deviceInfo?.deviceId || null, at });
        if (now - at > LOGIN_WINDOW) return;
        if (!loginsBy.has(providerId)) loginsBy.set(providerId, []);
        loginsBy.get(providerId).push({
          deviceId: data.deviceInfo?.deviceId || null,
          model: data.deviceInfo?.modelName || data.deviceInfo?.model || null,
          brand: data.deviceInfo?.brand || null,
          platform: data.platform || null,
          appVersion: data.appVersion || null,
          at,
        });
      });

      const list = [];
      providersSnap.forEach((d) => {
        const p = d.data();
        if (p.mergedInto) return;
        const status = p.approvalStatus || p.status;
        if (!['approved', 'suspended'].includes(status)) return;
        const devices = (devicesBy.get(d.id) || []).sort((a, b) => b.lastSeenMs - a.lastSeenMs);
        const devicesRevokedAtMs = toMs(p.devicesRevokedAt);
        const sessions = summarizeDeviceSessions({
          devices,
          logins: allLoginsBy.get(d.id) || [],
          phone: p.phone,
          devicesRevokedAtMs,
          nowMs: now,
        });
        const logins = (loginsBy.get(d.id) || []).sort((a, b) => b.at - a.at);
        const loginDevices = new Set(logins.map((x) => x.deviceId).filter(Boolean));
        const lastLoginPlatform = logins[0]?.platform || null;
        list.push({
          id: d.id,
          name: nameOf(p),
          number: p.providerNumber || '—',
          phone: p.phone || '',
          city: p.city || '',
          status,
          devices,
          connectedCount: sessions.connectedCount,
          unkickedDeviceCount: sessions.unkickedDeviceCount,
          hasUnkickedDevices: sessions.hasUnkickedDevices,
          needsRevoke: sessions.needsRevoke,
          devicesRevokedAtMs,
          // في طلب جارٍ: الإخراج يمسح رمز إشعاراته ويوقف موقعه، فيُسحب منه الطلب وهو في الطريق
          isOnJob: p.isBusy === true,
          logins,
          loginDeviceCount: loginDevices.size,
          mismatch: Boolean(lastLoginPlatform && p.pushPlatform && lastLoginPlatform !== p.pushPlatform),
          pushPlatform: p.pushPlatform || null,
          lastLoginPlatform,
          lastHeartbeatMs: toMs(p.lastHeartbeat),
        });
      });
      list.sort((a, b) => (b.connectedCount - a.connectedCount) || (b.loginDeviceCount - a.loginDeviceCount));
      setRows(list);
    } catch (e) {
      setError(e?.message || 'تعذر التحميل');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const counts = useMemo(() => ({
    multiNow: rows.filter((r) => r.connectedCount > 1).length,
    unkicked: rows.filter((r) => r.hasUnkickedDevices).length,
    multi60: rows.filter((r) => r.loginDeviceCount > 1).length,
    mismatch: rows.filter((r) => r.mismatch).length,
    all: rows.length,
    reporting: rows.filter((r) => r.devices.length > 0).length,
  }), [rows]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    const digits = term.replace(/\D/g, '');
    return rows.filter((r) => {
      if (filter === 'multiNow' && r.connectedCount < 2) return false;
      if (filter === 'unkicked' && !r.hasUnkickedDevices) return false;
      if (filter === 'multi60' && r.loginDeviceCount < 2) return false;
      if (filter === 'mismatch' && !r.mismatch) return false;
      if (!term) return true;
      return r.name.toLowerCase().includes(term) || r.number.toLowerCase() === term
        || (digits.length >= 4 && r.phone.includes(digits.slice(-9)));
    });
  }, [rows, filter, search]);

  const revoke = async (row) => {
    const jobWarning = row.isOnJob ? '\n\nتنبيه: المزود في طلب جارٍ الآن، والإخراج يوقف موقعه وإشعاراته فقد يُسحب منه الطلب.' : '';
    if (!window.confirm(`إخراج كل الأجهزة من حساب ${row.name} (${row.number})؟${jobWarning}`)) return;
    setRevoking(row.id);
    try {
      await revokeProviderDevices(row.id);
      alert('تم: الأجهزة الحديثة تخرج فوراً، والقديمة خلال ساعة كحد أقصى');
    } catch (e) {
      alert(e?.message || 'تعذر الإخراج');
    } finally {
      setRevoking(null);
    }
  };

  // الإخراج الجماعي يطال ما يعرضه الفلتر والبحث الآن فقط، فيرى الأدمن من سيخرج قبل التأكيد
  const { bulkTargets, skippedOnJob } = useMemo(() => {
    const candidates = BULK_FILTERS.includes(filter) ? shown.filter((r) => r.needsRevoke) : [];
    return {
      bulkTargets: candidates.filter((r) => !r.isOnJob),
      skippedOnJob: candidates.filter((r) => r.isOnJob),
    };
  }, [filter, shown]);

  const runBulkRevoke = async () => {
    const targets = bulkTargets;
    const { sendNotice, title, message } = bulk;
    if (targets.length === 0) return;
    if (sendNotice) {
      setBulk((b) => ({ ...b, phase: 'notifying', error: '' }));
      try {
        await sendAdminPushToProviders({
          title,
          message,
          providerIds: targets.map((r) => r.id),
          source: 'provider_devices_bulk_revoke',
        });
        await new Promise((resolve) => { setTimeout(resolve, NOTICE_LEAD_MS); });
      } catch (e) {
        setBulk((b) => ({ ...b, phase: 'confirm', error: `تعذر إرسال الإشعار ولم يُخرج أحد: ${e?.message || e}` }));
        return;
      }
    }
    setBulk((b) => ({ ...b, phase: 'revoking', total: targets.length, done: 0, failed: [] }));
    const queue = [...targets];
    const failed = [];
    let done = 0;
    await Promise.all(Array.from({ length: BULK_REVOKE_CONCURRENCY }, async () => {
      while (queue.length > 0) {
        const row = queue.shift();
        try {
          await revokeProviderDevices(row.id);
        } catch (e) {
          failed.push({ id: row.id, name: row.name, number: row.number, reason: e?.message || 'تعذر الإخراج' });
        }
        done += 1;
        setBulk((b) => ({ ...b, done, failed: [...failed] }));
      }
    }));
    setBulk((b) => ({ ...b, phase: 'done' }));
    await load();
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            <Smartphone className="w-7 h-7 text-teal-600" />
            أجهزة المزودين
          </h1>
          <p className="text-sm text-gray-500 mt-1 max-w-3xl">
            كم جهازاً داخل بكل حساب. «متصل الآن» = ظهر خلال آخر 24 ساعة، ويظهر لمن عنده التطبيق 5.5.32 فما فوق
            ({counts.reporting} حساب يرسل حالياً). النسخ الأقدم تظهر من سجل الدخول برمز التحقق.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 rounded-xl text-sm font-semibold text-gray-700 hover:bg-gray-50"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          تحديث
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setFilter(f.key)}
            className={`px-3 py-1.5 rounded-full text-sm font-bold ${filter === f.key ? 'bg-teal-600 text-white' : 'bg-white border border-gray-200 text-gray-600'}`}
          >
            {f.label} <span className="opacity-70">({counts[f.key]})</span>
          </button>
        ))}
        {bulkTargets.length > 0 && !bulk && (
          <button
            type="button"
            onClick={() => setBulk({ phase: 'confirm', sendNotice: true, ...DEFAULT_NOTICE, error: '' })}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-700 text-white text-sm font-bold hover:bg-slate-800"
          >
            <LogOut className="w-4 h-4" />
            إخراج كل المعروض ({bulkTargets.length})
          </button>
        )}
        <div className="relative mr-auto">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="اسم، جوال أو P10014"
            className="pr-9 pl-3 py-2 rounded-xl border border-gray-200 text-sm w-56"
          />
        </div>
      </div>

      {bulk && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 space-y-3 text-sm text-amber-900">
          {bulk.phase === 'confirm' && (
            <>
              <p className="font-bold text-base">إخراج كل الأجهزة من {bulkTargets.length} حساباً</p>
              <p>
                كل مزود منهم يتوقف عن استقبال الطلبات حتى يسجّل الدخول من جديد برمز التحقق.
                الأجهزة على نسخ قديمة تخرج خلال ساعة كحد أقصى.
              </p>
              {skippedOnJob.length > 0 && (
                <p className="font-semibold">
                  استُثني {skippedOnJob.length} مزود في طلب جارٍ ({skippedOnJob.map((r) => r.number).join('، ')}) —
                  أخرجهم من زر الصف بعد انتهاء طلبهم.
                </p>
              )}
              <label className="flex items-center gap-2 font-semibold">
                <input
                  type="checkbox"
                  checked={bulk.sendNotice}
                  onChange={(e) => setBulk((b) => ({ ...b, sendNotice: e.target.checked }))}
                />
                إرسال إشعار لهم قبل الإخراج
              </label>
              {bulk.sendNotice && (
                <div className="space-y-2">
                  <input
                    value={bulk.title}
                    onChange={(e) => setBulk((b) => ({ ...b, title: e.target.value }))}
                    placeholder="عنوان الإشعار"
                    className="w-full px-3 py-2 rounded-xl border border-amber-200 bg-white text-gray-900"
                  />
                  <textarea
                    value={bulk.message}
                    onChange={(e) => setBulk((b) => ({ ...b, message: e.target.value }))}
                    rows={3}
                    placeholder="نص الإشعار"
                    className="w-full px-3 py-2 rounded-xl border border-amber-200 bg-white text-gray-900"
                  />
                </div>
              )}
              {bulk.error && <p className="text-red-700 font-semibold">{bulk.error}</p>}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={runBulkRevoke}
                  disabled={bulkTargets.length === 0 || (bulk.sendNotice && (!bulk.title.trim() || !bulk.message.trim()))}
                  className="px-4 py-2 rounded-xl bg-slate-700 text-white font-bold hover:bg-slate-800 disabled:opacity-50"
                >
                  تنفيذ الإخراج
                </button>
                <button
                  type="button"
                  onClick={() => setBulk(null)}
                  className="px-4 py-2 rounded-xl bg-white border border-gray-200 text-gray-700 font-semibold"
                >
                  إلغاء
                </button>
              </div>
            </>
          )}
          {bulk.phase === 'notifying' && (
            <p className="flex items-center gap-2 font-semibold">
              <Loader2 className="w-4 h-4 animate-spin" />
              جارٍ إرسال الإشعار، ويبدأ الإخراج بعد 20 ثانية. لا تغلق الصفحة.
            </p>
          )}
          {bulk.phase === 'revoking' && (
            <p className="flex items-center gap-2 font-semibold">
              <Loader2 className="w-4 h-4 animate-spin" />
              جارٍ الإخراج: {bulk.done} من {bulk.total}. لا تغلق الصفحة.
            </p>
          )}
          {bulk.phase === 'done' && (
            <>
              <p className="font-bold">
                تم إخراج {bulk.total - bulk.failed.length} حساباً
                {bulk.failed.length > 0 ? `، وتعذر ${bulk.failed.length}` : ''}.
              </p>
              {bulk.failed.length > 0 && (
                <ul className="list-disc pr-5 space-y-0.5 text-red-700">
                  {bulk.failed.map((f) => <li key={f.id}>{f.name} ({f.number}): {f.reason}</li>)}
                </ul>
              )}
              <button
                type="button"
                onClick={() => setBulk(null)}
                className="px-4 py-2 rounded-xl bg-white border border-gray-200 text-gray-700 font-semibold"
              >
                إغلاق
              </button>
            </>
          )}
        </div>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}

      {loading ? (
        <div className="flex justify-center py-10"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
      ) : shown.length === 0 ? (
        <p className="text-sm text-gray-500 bg-white rounded-2xl border border-gray-200 p-6 text-center">لا يوجد حسابات بهذا الفلتر.</p>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs">
                <tr>
                  <th className="px-4 py-2 text-right">المزود</th>
                  <th className="px-4 py-2 text-center">متصل الآن</th>
                  <th className="px-4 py-2 text-center">دخل خلال 60 يوماً</th>
                  <th className="px-4 py-2 text-right">ملاحظة</th>
                  <th className="px-4 py-2 text-right">آخر نبض</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {shown.map((r) => (
                  <Fragment key={r.id}>
                    <tr className="hover:bg-gray-50/60">
                      <td className="px-4 py-3">
                        <button type="button" onClick={() => setOpen(open === r.id ? null : r.id)} className="text-right flex items-center gap-2">
                          <ChevronDown className={`w-4 h-4 text-gray-400 transition-transform ${open === r.id ? 'rotate-180' : ''}`} />
                          <span>
                            <span className="font-bold text-gray-900">{r.name}</span>
                            <span className="block text-xs text-gray-500" dir="ltr">
                              <Link to={`/admin/account-history?q=${r.number}`} className="text-teal-700 underline decoration-dotted">{r.number}</Link>
                              {' · '}{r.phone}{r.status === 'suspended' ? ' · موقوف' : ''}
                            </span>
                          </span>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center justify-center min-w-[2rem] px-2 py-0.5 rounded-full font-black ${r.connectedCount > 1 ? 'bg-red-100 text-red-700' : r.connectedCount === 1 ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-400'}`}>
                          {r.devices.length ? r.connectedCount : '—'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className={`inline-flex items-center justify-center min-w-[2rem] px-2 py-0.5 rounded-full font-bold ${r.loginDeviceCount > 1 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-500'}`}>
                          {r.loginDeviceCount}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-600">
                        {r.hasUnkickedDevices && (
                          <span className="block text-red-700 font-semibold">
                            دخل من {r.unkickedDeviceCount} أجهزة ولم يُخرج أي منها
                          </span>
                        )}
                        {r.mismatch && (
                          <span className="inline-flex items-center gap-1 text-amber-700">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            دخل من {r.lastLoginPlatform} والإشعارات على {r.pushPlatform}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-500">{fmt(r.lastHeartbeatMs)}</td>
                      <td className="px-4 py-3 text-left">
                        {(r.connectedCount > 1 || r.loginDeviceCount > 1 || r.mismatch) && (
                          <button
                            type="button"
                            onClick={() => revoke(r)}
                            disabled={revoking === r.id}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-700 text-white text-xs font-bold hover:bg-slate-800 disabled:opacity-50"
                          >
                            {revoking === r.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogOut className="w-3.5 h-3.5" />}
                            إخراج كل الأجهزة
                          </button>
                        )}
                      </td>
                    </tr>
                    {open === r.id && (
                      <tr className="bg-gray-50/70">
                        <td colSpan={6} className="px-6 py-3">
                          <div className="grid md:grid-cols-2 gap-4 text-xs">
                            <div>
                              <div className="font-bold text-gray-700 mb-1 flex items-center gap-1"><Smartphone className="w-3.5 h-3.5" /> الأجهزة التي ترسل نبضاً</div>
                              {r.devices.length === 0 ? <p className="text-gray-400">لا يوجد (نسخة أقدم من 5.5.32)</p> : (
                                <ul className="space-y-1">
                                  {r.devices.map((dv) => (
                                    <li key={dv.deviceId} className="flex flex-wrap gap-x-2">
                                      <span className={`font-bold ${isDeviceConnected(dv, r.devicesRevokedAtMs, Date.now()) ? 'text-emerald-700' : 'text-gray-500'}`}>{deviceLabel(dv)}</span>
                                      <span className="text-gray-500">{dv.platform} {dv.osVersion} · نسخة {dv.appVersion || '—'}</span>
                                      <span className="text-gray-400">آخر ظهور {fmt(dv.lastSeenMs)}</span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                            <div>
                              <div className="font-bold text-gray-700 mb-1 flex items-center gap-1"><Users className="w-3.5 h-3.5" /> الدخول برمز التحقق (60 يوماً)</div>
                              {r.logins.length === 0 ? <p className="text-gray-400">لا يوجد</p> : (
                                <ul className="space-y-1">
                                  {r.logins.slice(0, 10).map((l, i) => (
                                    <li key={i} className="flex flex-wrap gap-x-2">
                                      <span className="font-bold text-gray-700">{deviceLabel(l)}</span>
                                      <span className="text-gray-500">{l.platform} · نسخة {l.appVersion || '—'}</span>
                                      <span className="text-gray-400">{fmt(l.at)}</span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
