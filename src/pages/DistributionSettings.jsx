import { useEffect, useState } from 'react';
import { Settings, MapPin, Clock, Users, Save, AlertTriangle, CheckCircle, Plus, Trash2, Star, ShieldOff, Loader2, RefreshCw } from 'lucide-react';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../services/firebase';
import { getAllRejectBlocks, unblockProviderForCustomer, BLOCK_REASON_LABELS } from '../services/adminService';
import { DEFAULT_PRICING, normalizePricing } from '../utils/providerPricing';

// القيم الافتراضية فقط عند غياب إعدادات Firestore — السيناريو الفعلي من لوحة التحكم
const DEFAULT_STAGES = [
  { maxRadius: 5,  waitTime: 20, maxProviders: 8, vipOnly: false },
  { maxRadius: 7,  waitTime: 20, maxProviders: 5, vipOnly: false },
  { maxRadius: 10, waitTime: 20, maxProviders: 4, vipOnly: false },
  { maxRadius: 13, waitTime: 20, maxProviders: 3, vipOnly: false },
  { maxRadius: 16, waitTime: 20, maxProviders: 3, vipOnly: false },
  { maxRadius: 19, waitTime: 40, maxProviders: 3, vipOnly: false },
  { maxRadius: 19, waitTime: 40, maxProviders: 3, vipOnly: false },
];

// نفس افتراضيات السيرفر (functions/lib/lastResortWave.js) — غياب الحقل = مفعّلة
const DEFAULT_LAST_RESORT = { enabled: true, radiusKm: 19, maxLocationAgeDays: 30, waitSeconds: 90, maxProviders: 30 };
const LAST_RESORT_LIMITS = {
  radiusKm: [1, 60, 'النطاق', 'كم'],
  maxLocationAgeDays: [1, 365, 'أقصى عمر للموقع', 'يوم'],
  waitSeconds: [30, 240, 'مدة الموجة', 'ثانية'],
  maxProviders: [1, 50, 'أقصى عدد مزودين', 'مزود'],
};
// قيمة الحقل نص أثناء الكتابة — الفارغ والـnull ليسا صفراً
const isValidLastResortValue = (key, value) => {
  if (value === '' || value == null) return false;
  const n = Number(value);
  const [min, max] = LAST_RESORT_LIMITS[key];
  return Number.isFinite(n) && n >= min && n <= max;
};

// متابعة ما بعد القبول — نفس الافتراضي والحدود في functions/lib/tripWatchdog.js (TRIP_WATCH_DEFAULTS/LIMITS)
const DEFAULT_TRIP_WATCH = {
  firstCheckMinutes: 5, responseMinutes: 2, graceMinutes: 3, locationStaleMinutes: 6, locationLossTimeoutMinutes: 5,
};
const TRIP_WATCH_LIMITS = {
  firstCheckMinutes: [2, 20],
  responseMinutes: [1, 10],
  graceMinutes: [1, 15],
  locationStaleMinutes: [4, 20],
  locationLossTimeoutMinutes: [2, 20],
};
const TRIP_WATCH_FIELDS = [
  { key: 'firstCheckMinutes', label: 'فحص التقدم بعد القبول' },
  { key: 'responseMinutes', label: 'مهلة رد المزود على «بدأت التوجه؟»' },
  { key: 'graceMinutes', label: 'مهلة التقدم بعد «نعم»' },
  { key: 'locationStaleMinutes', label: 'يُعد الموقع منقطعاً بعد' },
  { key: 'locationLossTimeoutMinutes', label: 'مهلة عودة الموقع قبل السحب' },
];
const isValidTripWatchValue = (key, value) => {
  if (value === '' || value == null) return false;
  const n = Number(value);
  const [min, max] = TRIP_WATCH_LIMITS[key];
  return Number.isFinite(n) && n >= min && n <= max;
};

export const DistributionSettings = () => {
  const [stages, setStages] = useState(DEFAULT_STAGES);
  const [vipEnabled, setVipEnabled] = useState(false);
  const [rejectBlockMinutes, setRejectBlockMinutes] = useState(60);
  const [movementWatchdogEnabled, setMovementWatchdogEnabled] = useState(false);
  const [tripWatch, setTripWatch] = useState({ ...DEFAULT_TRIP_WATCH });
  const [lastResort, setLastResort] = useState({ ...DEFAULT_LAST_RESORT });
  const [customerMapRefreshSeconds, setCustomerMapRefreshSeconds] = useState(60);
  const [pricing, setPricing] = useState({ ...DEFAULT_PRICING });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [blocks, setBlocks] = useState([]);
  const [loadingBlocks, setLoadingBlocks] = useState(false);
  const [unblockingKey, setUnblockingKey] = useState(null);
  const [showExpiredBlocks, setShowExpiredBlocks] = useState(false);

  useEffect(() => { fetchSettings(); fetchBlocks(); }, []);

  const fetchSettings = async () => {
    try {
      const snap = await getDoc(doc(db, 'settings', 'distribution'));
      if (snap.exists()) {
        const d = snap.data();
        if (Array.isArray(d.searchStages) && d.searchStages.length > 0) {
          setStages(d.searchStages.map(s => ({
            maxRadius:    typeof s.maxRadius    === 'number' ? s.maxRadius    : 15,
            waitTime:     typeof s.waitTime     === 'number' ? s.waitTime     : 20,
            maxProviders: typeof s.maxProviders === 'number' ? s.maxProviders : 3,
            vipOnly:      s.vipOnly === true,
          })));
        }
        if (typeof d.vipEnabled === 'boolean') setVipEnabled(d.vipEnabled);
        setMovementWatchdogEnabled(d.movementWatchdogEnabled === true);
        setTripWatch({
          ...Object.fromEntries(TRIP_WATCH_FIELDS.map(({ key }) => [
            key, isValidTripWatchValue(key, d.tripWatch?.[key]) ? Number(d.tripWatch[key]) : DEFAULT_TRIP_WATCH[key],
          ])),
          withdrawOnLocationLoss: d.tripWatch?.withdrawOnLocationLoss !== false,
        });
        const lr = d.lastResortWave || {};
        setLastResort({
          enabled: typeof lr.enabled === 'boolean' ? lr.enabled : DEFAULT_LAST_RESORT.enabled,
          ...Object.fromEntries(Object.keys(LAST_RESORT_LIMITS).map((key) => [
            key, isValidLastResortValue(key, lr[key]) ? Number(lr[key]) : DEFAULT_LAST_RESORT[key],
          ])),
        });
        if (d.rejectBlockMinutes === 0 || Number.isFinite(Number(d.rejectBlockMinutes))) {
          const n = Number(d.rejectBlockMinutes);
          setRejectBlockMinutes(Number.isFinite(n) && n >= 0 ? n : 60);
        }
        if (Number.isFinite(Number(d.customerMapRefreshSeconds))) {
          const n = Math.round(Number(d.customerMapRefreshSeconds));
          setCustomerMapRefreshSeconds(n >= 15 && n <= 600 ? n : 60);
        }
        if (d.pricing) {
          setPricing(normalizePricing(d.pricing));
        }
      }
    } catch (e) {
      console.error('Error fetching settings:', e);
    } finally {
      setLoading(false);
    }
  };

  const fetchBlocks = async () => {
    setLoadingBlocks(true);
    try {
      const result = await getAllRejectBlocks();
      setBlocks(result.success ? (result.blocks || []) : []);
    } catch (e) {
      console.error('Error fetching reject blocks:', e);
      setBlocks([]);
    } finally {
      setLoadingBlocks(false);
    }
  };

  const formatBlockUntil = (block) => {
    if (!block?.blockedUntilMs) return '—';
    const d = new Date(block.blockedUntilMs);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('ar-SA-u-ca-gregory', { dateStyle: 'medium', timeStyle: 'short' });
  };

  const handleUnblock = async (customerId, providerId) => {
    const key = `${customerId}:${providerId}`;
    if (!window.confirm('رفع الحظر؟ سيصل هذا المزود طلبات هذا العميل فوراً.')) return;
    setUnblockingKey(key);
    try {
      await unblockProviderForCustomer(customerId, providerId);
      setBlocks((prev) => prev.filter((b) => !(b.customerId === customerId && b.providerId === providerId)));
    } catch (e) {
      alert(e?.message || 'فشل رفع الحظر');
    } finally {
      setUnblockingKey(null);
    }
  };

  const validateStages = () => {
    for (let i = 0; i < stages.length; i++) {
      const s = stages[i];
      if (s.maxRadius < 1 || s.maxRadius > 100)
        return `المرحلة ${i + 1}: الحد الأقصى للمسافة يجب أن يكون بين 1 و100 كم`;
      if (s.waitTime < 5 || s.waitTime > 300)
        return `المرحلة ${i + 1}: وقت الانتظار يجب أن يكون بين 5 و300 ثانية`;
      if (s.maxProviders < 1 || s.maxProviders > 20)
        return `المرحلة ${i + 1}: عدد المزودين يجب أن يكون بين 1 و20`;
    }
    if (!Number.isFinite(Number(rejectBlockMinutes)) || rejectBlockMinutes < 0 || rejectBlockMinutes > 1440) {
      return 'مدة حظر الرفض يجب أن تكون بين 0 و1440 دقيقة (0 = بدون حظر)';
    }
    // الموجة المطفأة لا تمنع حفظ باقي الإعدادات (القيمة غير الصالحة تُحفظ بالافتراضي)
    for (const [key, [min, max, label, unit]] of lastResort.enabled ? Object.entries(LAST_RESORT_LIMITS) : []) {
      if (!isValidLastResortValue(key, lastResort[key])) return `الموجة الأخيرة: ${label} بين ${min} و${max} ${unit}`;
    }
    if (
      !Number.isFinite(Number(customerMapRefreshSeconds)) ||
      customerMapRefreshSeconds < 15 ||
      customerMapRefreshSeconds > 600
    ) {
      return 'مدة تحديث خريطة العميل يجب أن تكون بين 15 و600 ثانية';
    }
    if (
      !Number.isFinite(Number(pricing.providerCommissionPerOrder)) ||
      pricing.providerCommissionPerOrder < 1 ||
      pricing.providerCommissionPerOrder > 100
    ) {
      return 'تكلفة الخدمة الجديدة يجب أن تكون بين 1 و100 ر.س';
    }
    if (
      !Number.isFinite(Number(pricing.minBalanceForRequest)) ||
      pricing.minBalanceForRequest < 1
    ) {
      return 'الحد الأدنى للرصيد غير صالح';
    }
    return '';
  };

  const handleSave = async () => {
    const validationError = validateStages();
    if (validationError) { setError(validationError); return; }
    // قيمة خارج الحدود كانت تُحفظ افتراضيةً بصمت والأدمن يظن أنها حُفظت كما كتبها
    const invalidTripWatch = TRIP_WATCH_FIELDS.find(({ key }) => !isValidTripWatchValue(key, tripWatch[key]));
    if (invalidTripWatch) {
      const [min, max] = TRIP_WATCH_LIMITS[invalidTripWatch.key];
      setError(`«${invalidTripWatch.label}» يجب أن يكون بين ${min} و${max} دقيقة`);
      return;
    }
    setError('');
    setSaving(true);
    try {
      const stageMax = Math.max(...stages.map((s) => Number(s.maxRadius) || 0), 0);
      await setDoc(doc(db, 'settings', 'distribution'), {
        searchStages: stages,
        vipEnabled,
        rejectBlockMinutes: Number(rejectBlockMinutes) || 0,
        movementWatchdogEnabled,
        tripWatch: {
          ...Object.fromEntries(TRIP_WATCH_FIELDS.map(({ key }) => [
            key, isValidTripWatchValue(key, tripWatch[key]) ? Number(tripWatch[key]) : DEFAULT_TRIP_WATCH[key],
          ])),
          withdrawOnLocationLoss: tripWatch.withdrawOnLocationLoss !== false,
        },
        lastResortWave: {
          enabled: lastResort.enabled,
          ...Object.fromEntries(Object.keys(LAST_RESORT_LIMITS).map((key) => [
            key, isValidLastResortValue(key, lastResort[key]) ? Math.round(Number(lastResort[key])) : DEFAULT_LAST_RESORT[key],
          ])),
        },
        // سقف التوزيع = أعلى مرحلة في السيناريو (تتغير إذا زِدت مراحل من اللوحة)
        maxSearchRadiusKm: stageMax,
        customerMapRefreshSeconds: Number(customerMapRefreshSeconds) || 60,
        pricing: {
          providerCommissionPerOrder: Number(pricing.providerCommissionPerOrder) || DEFAULT_PRICING.providerCommissionPerOrder,
          legacyProviderCommissionPerOrder: DEFAULT_PRICING.legacyProviderCommissionPerOrder,
          minBalanceForRequest: Number(pricing.minBalanceForRequest) || DEFAULT_PRICING.minBalanceForRequest,
        },
        updatedAt: new Date().toISOString(),
      }, { merge: true });
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (e) {
      console.error('Error saving settings:', e);
      alert('فشل حفظ الإعدادات');
    } finally {
      setSaving(false);
    }
  };

  const updateStage = (index, field, value) => {
    setStages(prev => prev.map((s, i) => i === index ? { ...s, [field]: value } : s));
  };

  const addStage = () => {
    const last = stages[stages.length - 1];
    setStages(prev => [...prev, {
      maxRadius:    Math.min((last?.maxRadius ?? 15) + 3, 100),
      waitTime:     last?.waitTime     ?? 20,
      maxProviders: last?.maxProviders ?? 3,
      vipOnly:      false,
    }]);
  };

  const removeStage = (index) => {
    if (stages.length <= 1) return;
    setStages(prev => prev.filter((_, i) => i !== index));
  };

  const totalSeconds = stages.reduce((s, r) => s + (r.waitTime || 0), 0);
  const maxRadius    = stages.length > 0 ? Math.max(...stages.map(s => s.maxRadius || 0)) : 0;
  const totalMinutes = (totalSeconds / 60).toFixed(1);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-3">
        <div className="animate-spin rounded-full h-10 w-10 border-2 border-amber-400 border-t-transparent" />
        <p className="text-sm text-gray-500">جاري التحميل...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">إعدادات توزيع الطلبات</h1>
          <p className="text-gray-500 mt-1 text-sm">تحكم كامل في مراحل البحث، المسافات، والأوقات.</p>
        </div>
        <button
          onClick={handleSave}
          disabled={saving}
          className="flex items-center gap-2 px-6 py-2.5 bg-amber-400 text-gray-950 rounded-xl hover:bg-amber-500 transition-all font-bold text-sm shadow-sm disabled:opacity-50"
        >
          {saved ? <CheckCircle size={16} /> : <Save size={16} />}
          {saving ? 'جاري الحفظ...' : saved ? 'تم الحفظ ✓' : 'حفظ التغييرات'}
        </button>
      </div>

      {/* Error */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex items-center gap-3 text-red-700 text-sm font-medium">
          <AlertTriangle size={18} className="flex-shrink-0" />
          {error}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-3 gap-4">
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 text-center">
          <div className="text-3xl font-black text-amber-500 mb-1">{stages.length}</div>
          <div className="text-sm text-gray-500">مراحل البحث</div>
        </div>
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 text-center">
          <div className="text-3xl font-black text-blue-600 mb-1">{totalMinutes} د</div>
          <div className="text-sm text-gray-500">إجمالي وقت البحث ({totalSeconds}ث)</div>
        </div>
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 text-center">
          <div className="text-3xl font-black text-purple-600 mb-1">{maxRadius} كم</div>
          <div className="text-sm text-gray-500">أقصى نطاق للبحث</div>
        </div>
      </div>

      {/* Pricing */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-center gap-2 mb-4">
          <Settings size={20} className="text-teal-600" />
          <h3 className="font-bold text-gray-800">تسعير محفظة المزود</h3>
        </div>
        <p className="text-sm text-gray-500 mb-4">
          الشحن الجديد والخصم على الطلبات المكتملة بالسعر الجديد. رصيد الشحن القديم (5 ر.س/خدمة) يُستهلك أولاً دون تغيير عدد الخدمات المتبقية.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block">
            <span className="text-sm font-semibold text-gray-700 mb-1 block">تكلفة الخدمة للشحن الجديد (ر.س)</span>
            <input
              type="number"
              min={1}
              max={100}
              value={pricing.providerCommissionPerOrder}
              onChange={(e) => setPricing((p) => ({ ...p, providerCommissionPerOrder: Number(e.target.value) }))}
              className="w-full px-4 py-3 rounded-xl border-2 border-gray-200 focus:border-teal-400 focus:outline-none font-bold"
            />
          </label>
          <label className="block">
            <span className="text-sm font-semibold text-gray-700 mb-1 block">الحد الأدنى للرصيد لاستقبال الطلبات (ر.س)</span>
            <input
              type="number"
              min={1}
              value={pricing.minBalanceForRequest}
              onChange={(e) => setPricing((p) => ({ ...p, minBalanceForRequest: Number(e.target.value) }))}
              className="w-full px-4 py-3 rounded-xl border-2 border-gray-200 focus:border-teal-400 focus:outline-none font-bold"
            />
          </label>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          الشحن القديم: {pricing.legacyProviderCommissionPerOrder} ر.س/خدمة (ثابت — للحفاظ على رصيد المزودين الحاليين)
        </p>
      </div>

      {/* Stages Editor */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <MapPin size={20} className="text-amber-500" />
            <h3 className="font-bold text-gray-800">مراحل البحث المتدرج</h3>
          </div>
          <button
            onClick={addStage}
            className="flex items-center gap-1.5 px-4 py-2 bg-amber-50 text-amber-700 rounded-xl hover:bg-amber-100 transition-colors text-sm font-semibold"
          >
            <Plus size={16} />
            إضافة مرحلة
          </button>
        </div>

        <p className="text-xs text-gray-400 mb-5">
          كل مرحلة تستهدف <strong className="text-gray-600">حلقتها الجغرافية فقط</strong> (من حد المرحلة السابقة إلى حد هذه المرحلة).
          عند الرفض يُستبدل المزود فوراً من <strong className="text-gray-600">نفس الحلقة</strong> حتى يكتمل العدد النشط.
          مزودو المراحل السابقة يبقون نشطين ويمكنهم القبول في أي وقت.
        </p>

        <div className="space-y-3">
          {stages.map((stage, i) => (
            <div
              key={i}
              className={`rounded-xl border p-4 transition-colors ${stage.vipOnly ? 'border-amber-200 bg-amber-50' : 'border-gray-100 bg-gray-50'}`}
            >
              <div className="flex items-center gap-3 flex-wrap">
                {/* Stage number */}
                <div className={`w-8 h-8 rounded-lg flex items-center justify-center text-sm font-black flex-shrink-0 ${stage.vipOnly ? 'bg-amber-400 text-white' : 'bg-gray-800 text-white'}`}>
                  {i + 1}
                </div>

                {/* Max Radius */}
                <div className="flex items-center gap-1.5 flex-1 min-w-[120px]">
                  <MapPin size={14} className="text-gray-400 flex-shrink-0" />
                  <span className="text-xs text-gray-500 whitespace-nowrap">حد أقصى</span>
                  <input
                    type="number"
                    value={stage.maxRadius}
                    min={1} max={100}
                    onChange={e => updateStage(i, 'maxRadius', Number(e.target.value))}
                    className="w-16 px-2 py-1 text-center border border-gray-200 rounded-lg text-sm font-bold focus:outline-none focus:border-amber-400 bg-white"
                  />
                  <span className="text-xs text-gray-500">كم</span>
                </div>

                {/* Wait Time */}
                <div className="flex items-center gap-1.5 flex-1 min-w-[120px]">
                  <Clock size={14} className="text-gray-400 flex-shrink-0" />
                  <span className="text-xs text-gray-500 whitespace-nowrap">انتظار</span>
                  <input
                    type="number"
                    value={stage.waitTime}
                    min={5} max={300}
                    onChange={e => updateStage(i, 'waitTime', Number(e.target.value))}
                    className="w-16 px-2 py-1 text-center border border-gray-200 rounded-lg text-sm font-bold focus:outline-none focus:border-amber-400 bg-white"
                  />
                  <span className="text-xs text-gray-500">ثانية</span>
                </div>

                {/* Max Providers */}
                <div className="flex items-center gap-1.5 flex-1 min-w-[120px]">
                  <Users size={14} className="text-gray-400 flex-shrink-0" />
                  <span className="text-xs text-gray-500 whitespace-nowrap">مزودين</span>
                  <input
                    type="number"
                    value={stage.maxProviders}
                    min={1} max={20}
                    onChange={e => updateStage(i, 'maxProviders', Number(e.target.value))}
                    className="w-14 px-2 py-1 text-center border border-gray-200 rounded-lg text-sm font-bold focus:outline-none focus:border-amber-400 bg-white"
                  />
                </div>

                {/* VIP Only toggle */}
                {vipEnabled && (
                  <label className="flex items-center gap-1.5 cursor-pointer flex-shrink-0">
                    <input
                      type="checkbox"
                      checked={stage.vipOnly}
                      onChange={e => updateStage(i, 'vipOnly', e.target.checked)}
                      className="sr-only"
                    />
                    <div className={`w-8 h-4 rounded-full transition-colors relative ${stage.vipOnly ? 'bg-amber-400' : 'bg-gray-200'}`}>
                      <div className={`absolute top-0.5 w-3 h-3 bg-white rounded-full shadow transition-transform ${stage.vipOnly ? 'translate-x-4' : 'translate-x-0.5'}`} />
                    </div>
                    <span className="text-xs font-semibold text-amber-600 flex items-center gap-0.5">
                      <Star size={11} />
                      VIP
                    </span>
                  </label>
                )}

                {/* Delete */}
                <button
                  onClick={() => removeStage(i)}
                  disabled={stages.length <= 1}
                  className="p-1.5 text-gray-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-30 flex-shrink-0"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Summary Row */}
        <div className="mt-4 pt-4 border-t border-gray-100 flex items-center gap-6 text-sm text-gray-500">
          <span>إجمالي: <strong className="text-gray-700">{totalSeconds}ث ({totalMinutes} دقيقة)</strong></span>
          <span>أقصى نطاق: <strong className="text-gray-700">{maxRadius} كم</strong> <span className="text-xs text-gray-400">(من أعلى مرحلة — المزودون الأبعد لا يُشعَرون)</span></span>
          <span>أقصى مزودين: <strong className="text-gray-700">{stages.reduce((s, r) => s + (r.maxProviders || 0), 0)}</strong></span>
        </div>
      </div>

      {/* Last-resort wave */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-teal-50">
              <RefreshCw size={22} className="text-teal-600" />
            </div>
            <div>
              <h3 className="font-bold text-gray-800">الموجة الأخيرة (المزودون غير المتصلين)</h3>
              <p className="text-xs text-gray-500 mt-1 leading-relaxed max-w-xl">
                إذا انتهى البحث بلا قبول، أو لم يوجد مزود متصل أصلاً، يرن الطلب <strong>دفعة واحدة</strong> عند كل مزود معتمد
                ضمن النطاق مهما كان آخر ظهور له (حتى الحد المحدد)، ومنهم من فُصل تلقائياً. لا تشمل من أوقف نفسه يدوياً.
                الأقرب أولاً حتى أقصى عدد. من يرفض منها لا يُحظر عن العميل.
              </p>
            </div>
          </div>
          <input
            type="checkbox"
            checked={lastResort.enabled}
            onChange={(e) => setLastResort((prev) => ({ ...prev, enabled: e.target.checked }))}
            aria-label="تفعيل الموجة الأخيرة"
            className="w-5 h-5 flex-shrink-0 mt-1"
          />
        </div>
        <div className={`grid grid-cols-2 md:grid-cols-4 gap-3 mt-4 ${lastResort.enabled ? '' : 'opacity-50'}`}>
          {Object.entries(LAST_RESORT_LIMITS).map(([key, [min, max, label, unit]]) => (
            <label key={key} className="block">
              <span className="text-xs font-bold text-gray-600">{label}</span>
              <div className="flex items-center gap-2 mt-1">
                <input
                  type="number"
                  min={min}
                  max={max}
                  value={lastResort[key]}
                  disabled={!lastResort.enabled}
                  onChange={(e) => setLastResort((prev) => ({ ...prev, [key]: e.target.value }))}
                  className="w-full px-3 py-2 text-center border border-gray-200 rounded-xl text-sm font-bold focus:outline-none focus:border-amber-400"
                />
                <span className="text-xs text-gray-500 whitespace-nowrap">{unit}</span>
              </div>
            </label>
          ))}
        </div>
        <p className="text-xs text-gray-400 mt-3">
          تضيف حتى {lastResort.waitSeconds} ثانية لعداد العميل، فقط عند وجود مزودين لن يصلهم البحث العادي.
        </p>
      </div>

      {/* Reject block duration */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3 min-w-[220px]">
            <div className="p-2 rounded-xl bg-orange-50">
              <Clock size={22} className="text-orange-500" />
            </div>
            <div>
              <h3 className="font-bold text-gray-800">حظر المزود بعد رفض الطلب</h3>
              <p className="text-xs text-gray-500 mt-1 leading-relaxed max-w-xl">
                إذا رفض المزود طلباً، لا تصله طلبات <strong>نفس العميل</strong> لمدة محددة.
                لا يؤثر على عملاء آخرين. القيمة <strong>0</strong> تلغي الحظر بالكامل.
                الطلب الحالي يستمر بالبحث عن مزودين آخرين حتى لو رُفض.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={0}
              max={1440}
              value={rejectBlockMinutes}
              onChange={(e) => setRejectBlockMinutes(Number(e.target.value))}
              className="w-24 px-3 py-2 text-center border border-gray-200 rounded-xl text-sm font-bold focus:outline-none focus:border-amber-400"
            />
            <span className="text-sm text-gray-500 font-medium">دقيقة</span>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-gray-100 p-5 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h3 className="font-bold text-gray-800">متابعة تقدم المزود بعد القبول</h3>
              <p className="text-xs text-gray-500 mt-1 leading-relaxed max-w-xl">
                يقيس اقتراب المزود من العميل (المسافة المستقيمة ثم مسافة الطريق من Google، مع هامش دقة الموقع)، لا مجرد حركة GPS.
                بلا تقدم يُسأل «بدأت التوجه؟»: «لا» أو بلا رد = سحب الطلب وبحث عن بديل؛ «نعم» = مهلة ثم سحب إن لم يتقدم.
                انقطاع موقعه = تنبيه ثم سحب بسبب «تعذر التحقق من الموقع». العميل يُبلَّغ، والمزود الأول يُفصل قبل إسناد الطلب لغيره.
                لا يُسأل القريب من العميل، ولا يُسحب طلب بعد 30 دقيقة من القبول.
              </p>
            </div>
            <input type="checkbox" checked={movementWatchdogEnabled} onChange={(e) => setMovementWatchdogEnabled(e.target.checked)} aria-label="تفعيل متابعة تقدم المزود" className="w-5 h-5 flex-shrink-0" />
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {TRIP_WATCH_FIELDS.map(({ key, label }) => {
              const [min, max] = TRIP_WATCH_LIMITS[key];
              const invalid = !isValidTripWatchValue(key, tripWatch[key]);
              return (
                <label key={key} className="block text-xs font-semibold text-gray-600">
                  {label}
                  <div className="flex items-center gap-2 mt-1">
                    <input
                      type="number"
                      min={min}
                      max={max}
                      value={tripWatch[key]}
                      onChange={(e) => setTripWatch((prev) => ({ ...prev, [key]: e.target.value }))}
                      className={`w-20 px-2 py-1.5 rounded-lg border text-sm text-gray-900 ${invalid ? 'border-red-400' : 'border-gray-200'}`}
                    />
                    <span className="text-gray-400 font-normal">دقيقة ({min}–{max})</span>
                  </div>
                </label>
              );
            })}
          </div>
          <label className="flex items-start gap-2 text-xs text-gray-600">
            <input
              type="checkbox"
              checked={tripWatch.withdrawOnLocationLoss !== false}
              onChange={(e) => setTripWatch((prev) => ({ ...prev, withdrawOnLocationLoss: e.target.checked }))}
              className="mt-0.5"
            />
            <span>
              <strong className="text-gray-800">سحب الطلب عند انقطاع الموقع</strong> (بدونه: تنبيه المزود فقط).
              أندرويد يوقف إرسال الموقع في الخلفية، وفي آخر 14 يوماً وصل العميلَ أغلبُ من كان سيُسحب منه الطلب بهذا السبب.
            </span>
          </label>
        </div>

        <p className="text-xs text-gray-400 mt-3">
          الحالي: {Number(rejectBlockMinutes) === 0
            ? 'الحظر معطّل'
            : Number(rejectBlockMinutes) >= 60
              ? `${rejectBlockMinutes} دقيقة (${(rejectBlockMinutes / 60).toFixed(rejectBlockMinutes % 60 === 0 ? 0 : 1)} ساعة)`
              : `${rejectBlockMinutes} دقيقة`}
          {' '}— الافتراضي السابق كان 60 دقيقة.
        </p>
      </div>

      {/* Customer map refresh */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-3 min-w-[220px]">
            <div className="p-2 rounded-xl bg-blue-50">
              <MapPin size={22} className="text-blue-500" />
            </div>
            <div>
              <h3 className="font-bold text-gray-800">تحديث موقع المزود على خريطة العميل</h3>
              <p className="text-xs text-gray-500 mt-1 leading-relaxed max-w-xl">
                كم مرة يتحدث موقع المزود عند العميل أثناء الطريق والتنفيذ.
                القيمة الأقل = تتبع أوضح، مع استهلاك أعلى قليلاً للبيانات.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={15}
              max={600}
              value={customerMapRefreshSeconds}
              onChange={(e) => setCustomerMapRefreshSeconds(Number(e.target.value))}
              className="w-24 px-3 py-2 text-center border border-gray-200 rounded-xl text-sm font-bold focus:outline-none focus:border-amber-400"
            />
            <span className="text-sm text-gray-500 font-medium">ثانية</span>
          </div>
        </div>
        <p className="text-xs text-gray-400 mt-3">
          الحالي: كل {customerMapRefreshSeconds} ثانية
          {Number(customerMapRefreshSeconds) === 60 ? ' (دقيقة واحدة)' : Number(customerMapRefreshSeconds) >= 60
            ? ` (${(customerMapRefreshSeconds / 60).toFixed(1)} دقيقة)`
            : ''}
          {' '}— المسموح من 15 إلى 600 ثانية.
        </p>
      </div>

      {/* Active reject blocks */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
          <div>
            <h3 className="font-bold text-gray-800">المزودون المحظورون بعد الرفض</h3>
            <p className="text-xs text-gray-500 mt-1">
              قائمة من رُفض طلبهم فحُجبوا عن نفس العميل. رفع الحظر يعيد وصول الطلبات فوراً.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="bg-amber-100 text-amber-800 px-2.5 py-1 rounded-full text-xs font-semibold">
              {blocks.filter((b) => b.isActive).length} نشط
            </span>
            <label className="flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer">
              <input
                type="checkbox"
                checked={showExpiredBlocks}
                onChange={(e) => setShowExpiredBlocks(e.target.checked)}
              />
              إظهار المنتهي
            </label>
            <button
              type="button"
              onClick={fetchBlocks}
              disabled={loadingBlocks}
              className="p-2 rounded-lg text-gray-500 hover:bg-gray-50 disabled:opacity-50"
              title="تحديث"
            >
              <RefreshCw size={16} className={loadingBlocks ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        {loadingBlocks ? (
          <div className="flex items-center gap-2 text-gray-500 py-6">
            <Loader2 size={18} className="animate-spin" />
            <span className="text-sm">جاري تحميل المحظورين...</span>
          </div>
        ) : (showExpiredBlocks ? blocks : blocks.filter((b) => b.isActive)).length === 0 ? (
          <p className="text-sm text-gray-500 bg-gray-50 rounded-xl p-4">
            {showExpiredBlocks ? 'لا يوجد أي سجل حظر.' : 'لا يوجد حظر نشط حالياً.'}
          </p>
        ) : (
          <div className="space-y-3 max-h-[420px] overflow-y-auto">
            {(showExpiredBlocks ? blocks : blocks.filter((b) => b.isActive)).map((block) => {
              const key = `${block.customerId}:${block.providerId}`;
              return (
                <div
                  key={key}
                  className={`rounded-xl border p-4 ${block.isActive ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-gray-50'}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-gray-800 text-sm">
                        المزود: {block.providerName || 'غير معروف'}
                        {block.providerPhone && (
                          <span className="text-gray-500 font-normal mr-2" dir="ltr">
                            ({block.providerPhone})
                          </span>
                        )}
                      </p>
                      <p className="text-sm text-gray-700 mt-1">
                        العميل: {block.customerName || 'غير معروف'}
                        {block.customerPhone && (
                          <span className="text-gray-500 mr-2" dir="ltr">
                            ({block.customerPhone})
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-gray-600 mt-2">
                        السبب: {BLOCK_REASON_LABELS[block.reason] || block.reason || '—'}
                      </p>
                      <p className="text-xs text-gray-500">
                        ينتهي: {formatBlockUntil(block)}
                        {!block.isActive && <span className="mr-2 text-gray-400">(منتهٍ)</span>}
                      </p>
                    </div>
                    <div className="flex flex-col items-end gap-2">
                      <span
                        className={`px-2 py-1 rounded-full text-xs font-semibold ${block.isActive ? 'bg-amber-200 text-amber-900' : 'bg-gray-200 text-gray-600'}`}
                      >
                        {block.isActive ? 'نشط' : 'منتهٍ'}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleUnblock(block.customerId, block.providerId)}
                        disabled={unblockingKey === key}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 text-white text-xs font-semibold rounded-lg hover:bg-teal-700 disabled:opacity-50"
                      >
                        {unblockingKey === key ? <Loader2 size={14} className="animate-spin" /> : <ShieldOff size={14} />}
                        فك الحظر
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* VIP Setting */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className={`p-2 rounded-xl ${vipEnabled ? 'bg-amber-50' : 'bg-gray-50'}`}>
              <Star size={22} className={vipEnabled ? 'text-amber-500' : 'text-gray-400'} />
            </div>
            <div>
              <h3 className="font-bold text-gray-800">أولوية VIP</h3>
              <p className="text-xs text-gray-500">
                {vipEnabled
                  ? 'المراحل المحددة بـ VIP تُشعر فقط المزودين ذوي الأولوية'
                  : 'عند التفعيل يمكنك تخصيص مرحلة لإشعار مزودي VIP فقط'}
              </p>
            </div>
          </div>
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              className="sr-only"
              checked={vipEnabled}
              onChange={e => setVipEnabled(e.target.checked)}
            />
            <div className={`w-12 h-6 rounded-full transition-colors relative ${vipEnabled ? 'bg-amber-400' : 'bg-gray-200'}`}>
              <div className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${vipEnabled ? 'translate-x-6' : 'translate-x-0.5'}`} />
            </div>
            <span className={`text-sm font-semibold ${vipEnabled ? 'text-amber-600' : 'text-gray-400'}`}>
              {vipEnabled ? 'مفعّل' : 'معطّل'}
            </span>
          </label>
        </div>
      </div>

      {/* How it works */}
      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 flex items-start gap-3">
        <AlertTriangle className="text-amber-600 mt-0.5 flex-shrink-0" size={20} />
        <div>
          <h3 className="font-semibold text-amber-800 mb-1">كيف يعمل النظام؟</h3>
          <p className="text-amber-700 text-sm leading-relaxed">
            يبدأ البحث من المرحلة الأولى وينتظر الوقت المحدد لكل مرحلة.
            إذا لم يقبل أحد، يتوسع للمرحلة التالية.
            كل مزود يستقبل إشعاراً واحداً فقط طوال عمر الطلب.
            الإعدادات تُحدَّث فوراً دون الحاجة لإعادة نشر الكود.
          </p>
        </div>
      </div>
    </div>
  );
};

export default DistributionSettings;
