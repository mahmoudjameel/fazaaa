import {
  collection,
  getDocs,
  doc,
  updateDoc,
  query,
  where,
  orderBy,
  startAt,
  endAt,
  limit,
  getDoc,
  deleteDoc,
  deleteField,
  addDoc,
  setDoc,
  serverTimestamp,
  Timestamp,
  onSnapshot,
  runTransaction,
  collectionGroup,
  arrayUnion,
  getCountFromServer,
} from 'firebase/firestore';
import { auth, db, functions } from './firebase';
import { httpsCallable } from 'firebase/functions';
import { normalizeDocumentsForStorage } from '../utils/documentUtils';
import { withNormalizedProviderWallet } from '../utils/providerWallet';
import { normalizePricing, validateTopUpAmount, applyTopUpCredits, ensureWalletCreditsShape } from '../utils/providerPricing';
import { diagnoseProviderForRequest, evaluateProviderEligibility } from '../utils/dispatchDiagnostics';
import { getCached, setCached, createSharedSnapshotListener } from '../utils/adminQueryCache';
import { resolveProviderOrderOutcome } from '../utils/providerPerformance';
import { recordAccountChange } from '../utils/accountChangeLog';

// Providers Management

/** createdAt قد يكون نصاً ISO أو Timestamp — أو مفقوداً في بعض المستندات */
const providerTimeMs = (v) => {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};

/**
 * ترتيب الأحدث أولاً على العميل بدل orderBy('createdAt') في الاستعلام:
 * Firestore يستبعد بصمت أي مستند بلا createdAt، فيختفي المزود من اللوحة والبحث.
 */
const sortProvidersNewestFirst = (list) =>
  list.sort(
    (a, b) =>
      (providerTimeMs(b.createdAt) || providerTimeMs(b.updatedAt)) -
      (providerTimeMs(a.createdAt) || providerTimeMs(a.updatedAt))
  );

export const getAllProviders = async ({ force = false } = {}) => {
  try {
    const cacheKey = 'getAllProviders';
    if (!force) {
      const cached = getCached(cacheKey, 45_000);
      if (cached) return cached;
    }
    const querySnapshot = await getDocs(collection(db, 'providers'));
    const providers = [];
    querySnapshot.forEach((doc) => {
      const data = doc.data();
      // إخفاء السجلات المدمجة (المكررة) من لوحة الإدارة
      if (data?.mergedInto) return;
      // id: doc.id يجب أن يكون أخيراً لضمان استخدام Firestore document ID دائماً
      // وعدم تجاوزه بحقل id داخل بيانات المستند
      providers.push(withNormalizedProviderWallet({ ...data, id: doc.id }));
    });
    sortProvidersNewestFirst(providers);
    return setCached(cacheKey, { success: true, providers });
  } catch (error) {
    console.error('Get providers error:', error);
    throw error;
  }
};

const normalizePhoneTo966 = (phone) => {
  let clean = String(phone || '').replace(/[^0-9]/g, '');
  if (!clean) return '';
  // 00966... → 966...
  if (clean.startsWith('00')) clean = clean.slice(2);
  if (clean.startsWith('966')) return clean;
  if (clean.startsWith('0')) return '966' + clean.slice(1);
  if (clean.startsWith('5') && clean.length === 9) return '966' + clean;
  return clean.length >= 9 ? '966' + clean.slice(-9) : '966' + clean;
};

/**
 * رقم محلي سعودي للمقارنة في البحث (بدون 00 / 966 / صفر بادئ)
 * أمثلة: 9665xxxxxxx | 009665xxxxxxx | 05xxxxxxx | 5xxxxxxx → 5xxxxxxx
 */
export const toSaudiLocalPhoneDigits = (phone) => {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('966')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return digits;
};

/**
 * مطابقة مرنة لرقم جوال في البحث الإداري
 * تقبل 966 / 00966 / 05 / 5 كصيغة واحدة لنفس الرقم
 */
/**
 * بحث مباشر في Firestore برقم الجوال — القائمة في الصفحة لقطة وقت فتحها، فالمزود الذي
 * سجّل للتو لا يظهر فيها ولا في البحث المحلي (كان الأدمن يعيد تسجيله فيتضاعف رصيده).
 */
export const findProvidersByPhone = async (searchTerm) => {
  const local = toSaudiLocalPhoneDigits(searchTerm);
  if (local.length < 9) return [];
  const variants = [...new Set([`966${local}`, `0${local}`, local])];
  const snap = await getDocs(query(collection(db, 'providers'), where('phone', 'in', variants)));
  return snap.docs
    .filter((d) => !d.data()?.mergedInto)
    .map((d) => withNormalizedProviderWallet({ ...d.data(), id: d.id }));
};

export const phonesMatchForSearch = (storedPhone, searchTerm, { minDigits = 3 } = {}) => {
  const searchKey = toSaudiLocalPhoneDigits(searchTerm);
  if (!searchKey || searchKey.length < minDigits) return false;
  const storedKey = toSaudiLocalPhoneDigits(storedPhone);
  if (!storedKey) return false;
  return storedKey.includes(searchKey) || searchKey.includes(storedKey);
};

const toMillis = (value) => {
  if (!value) return 0;
  if (value?.toMillis) return value.toMillis();
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * إصلاح شامل للمزوّدين المكررين حسب رقم الهاتف
 * - اختيار سجل أساسي (approved أولاً ثم الأحدث)
 * - دمج بيانات مهمة في السجل الأساسي
 * - تحويل السجلات المكررة إلى merged وعدم السماح بمطابقتها برقم الهاتف
 */
export const repairDuplicateProviders = async () => {
  const providersRef = collection(db, 'providers');
  const allSnap = await getDocs(providersRef);
  const all = allSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  const groups = new Map();
  all.forEach((p) => {
    if (p?.mergedInto) return; // متجاوز مسبقاً
    const key = normalizePhoneTo966(p.phone);
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  });

  const statusOrder = { approved: 0, pending: 1, rejected: 2 };
  const result = {
    scanned: all.length,
    duplicateGroups: 0,
    mergedRecords: 0,
    fixedRequests: 0,
    keepers: [],
  };

  for (const [phoneKey, records] of groups.entries()) {
    if (records.length <= 1) continue;
    result.duplicateGroups++;

    const sorted = [...records].sort((a, b) => {
      const aStatus = a.approvalStatus || a.status;
      const bStatus = b.approvalStatus || b.status;
      const oa = statusOrder[aStatus] ?? 9;
      const ob = statusOrder[bStatus] ?? 9;
      if (oa !== ob) return oa - ob;
      return toMillis(b.updatedAt || b.createdAt) - toMillis(a.updatedAt || a.createdAt);
    });

    const keeper = sorted[0];
    const duplicates = sorted.slice(1);
    result.keepers.push(keeper.id);

    let mergedServices = { ...(keeper.services || {}) };
    let mergedDocs = { ...(keeper.documents || {}) };
    let pushToken = keeper.pushToken || null;

    for (const dup of duplicates) {
      mergedServices = { ...(dup.services || {}), ...mergedServices };
      mergedDocs = { ...(dup.documents || {}), ...mergedDocs };
      if (!pushToken && dup.pushToken) pushToken = dup.pushToken;

      const requestsQ = query(collection(db, 'requests'), where('providerId', '==', dup.id));
      const requestsSnap = await getDocs(requestsQ);
      for (const req of requestsSnap.docs) {
        await updateDoc(req.ref, {
          providerId: keeper.id,
          providerName: keeper.fullName || `${keeper.firstName || ''} ${keeper.lastName || ''}`.trim() || 'مزود',
          providerPhone: keeper.phone || '',
          updatedAt: new Date().toISOString(),
        });
        result.fixedRequests++;
      }

      // تحويل السجل المكرر إلى merged بدل حذفه (أكثر أماناً)
      await updateDoc(doc(db, 'providers', dup.id), {
        mergedInto: keeper.id,
        mergedAt: new Date().toISOString(),
        isActive: false,
        isOnline: false,
        approvalStatus: 'rejected',
        status: 'rejected',
        phone: `merged_${dup.id}_${dup.phone || ''}`,
        updatedAt: new Date().toISOString(),
      });
      result.mergedRecords++;
    }

    await updateDoc(doc(db, 'providers', keeper.id), {
      services: mergedServices,
      documents: mergedDocs,
      ...(pushToken ? { pushToken } : {}),
      phone: phoneKey, // توحيد الرقم على صيغة 966
      deduplicatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  return { success: true, ...result };
};

export const createManualProvider = async (providerData) => {
  try {
    const providersRef = collection(db, 'providers');

    // تنسيق رقم الهاتف (يجب أن يكون 9665XXXXXXXX)
    let phone = (providerData.phone || '').replace(/[^0-9]/g, '');
    if (phone.startsWith('05')) {
      phone = '966' + phone.substring(1);
    } else if (phone.startsWith('5') && !phone.startsWith('966')) {
      phone = '966' + phone;
    } else if (!phone.startsWith('966')) {
      phone = '966' + phone;
    }

    // التحقق من تكرار رقم الجوال (سواء مُخزَّن بصيغة 9665xxx أو 05xxx أو 5xxx)
    const canonical = phone;
    const withZero = canonical.startsWith('966') ? '0' + canonical.slice(3) : '';
    const withoutCountry = canonical.startsWith('966') ? canonical.slice(3) : canonical;
    const q1 = query(providersRef, where('phone', '==', canonical));
    const q2 = withZero ? query(providersRef, where('phone', '==', withZero)) : null;
    const q3 = withoutCountry ? query(providersRef, where('phone', '==', withoutCountry)) : null;
    const [snap1, snap2, snap3] = await Promise.all([
      getDocs(q1),
      q2 ? getDocs(q2) : Promise.resolve({ empty: true }),
      q3 ? getDocs(q3) : Promise.resolve({ empty: true }),
    ]);
    if (!snap1.empty || (snap2 && !snap2.empty) || (snap3 && !snap3.empty)) {
      return { success: false, error: 'duplicate_phone' };
    }

    // تجهيز الخدمات
    const services = {};
    if (providerData.services && Array.isArray(providerData.services)) {
      providerData.services.forEach(serviceId => {
        services[serviceId] = {
          status: 'approved',
          requestedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      });
    }

    const newProvider = {
      firstName: (providerData.firstName || '').trim() || 'مزود',
      lastName: (providerData.lastName || '').trim() || '',
      fullName: [providerData.firstName, providerData.lastName].filter(Boolean).map(s => (s || '').trim()).join(' ').trim() || 'مزود',
      phone: phone,
      email: providerData.email || null,
      nationality: providerData.nationality || '',
      city: providerData.city || '',
      services: services,
      status: 'approved',
      approvalStatus: 'approved',
      isActive: true,
      isOnline: true,
      availabilityStatus: 'available',
      registrationMethod: 'manual',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      stats: {
        totalOrders: 0,
        rating: 0,
        earnings: 0,
      },
      // عدد الخدمات صريح بسعر العمولة الحالي (10 ر.س): بدونه يعدّ التطبيق والسيرفر
      // الرصيد بالسعر القديم 5 ر.س فيتحول 50 ر.س إلى 10 خدمات بدل 5
      wallet: {
        balance: 50.0,
        lastUpdated: new Date().toISOString(),
        initialBalance: 50.0,
        serviceCredits: 5,
        legacyServiceCredits: 0,
      },
      hasSeenWelcomeAlert: false,
      // تمت إضافة الرصيد الابتدائي يدويًا من لوحة التحكم، لذلك نعتبر بونص الاعتماد مستلمًا
      // حتى لا يقوم التطبيق بإضافته مرة ثانية عند أول دخول.
      hasReceivedApprovalBonus: true,
    };

    // توحيد المفاتيح مع تطبيق المزود (carPhotoFront, idImage, ...)
    newProvider.documents = normalizeDocumentsForStorage(providerData.documents || {});

    const docRef = await addDoc(providersRef, newProvider);
    // تحديث المستند بـ uid ليتوافق مع هيكلة التطبيق
    await updateDoc(doc(db, 'providers', docRef.id), {
      uid: docRef.id
    });

    // إضافة سجل المعاملة الأولية
    const transactionsRef = collection(db, 'providers', docRef.id, 'transactions');
    await addDoc(transactionsRef, {
      type: 'initial',
      amount: 50.0,
      balance: 50.0,
      reason: 'رصيد ابتدائي عند التسجيل (يدوي)',
      timestamp: serverTimestamp(),
      createdAt: new Date().toISOString()
    });

    return { success: true, id: docRef.id };
  } catch (error) {
    console.error('Create manual provider error:', error);
    throw error;
  }
};

// جلب بيانات مزود محدد
export const getProviderById = async (providerId) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);

    if (!providerSnap.exists()) {
      return { success: false, error: 'المزود غير موجود' };
    }

    return { success: true, provider: withNormalizedProviderWallet({ ...providerSnap.data(), id: providerSnap.id }) };
  } catch (error) {
    console.error('Get provider by ID error:', error);
    throw error;
  }
};

/**
 * تشخيص: لماذا لم يصل طلب لمزود معيّن؟ (نفس منطق performStagedSearch)
 */
export const runDispatchDiagnostics = async (requestId, providerId) => {
  if (!requestId?.trim() || !providerId?.trim()) {
    return { success: false, error: 'أدخل معرّف الطلب ومعرّف المزود' };
  }

  const [requestSnap, providerSnap, settingsSnap, onlineSnap] = await Promise.all([
    getDoc(doc(db, 'requests', requestId.trim())),
    getDoc(doc(db, 'providers', providerId.trim())),
    getDoc(doc(db, 'settings', 'distribution')),
    getDocs(query(collection(db, 'providers'), where('isOnline', '==', true))),
  ]);

  if (!requestSnap.exists()) {
    return { success: false, error: 'الطلب غير موجود' };
  }
  if (!providerSnap.exists()) {
    return { success: false, error: 'المزود غير موجود' };
  }

  const request = { id: requestSnap.id, ...requestSnap.data() };
  const provider = { id: providerSnap.id, ...providerSnap.data() };
  const distributionSettings = settingsSnap.exists() ? settingsSnap.data() : {};

  const onlineProviders = [];
  onlineSnap.forEach((d) => {
    onlineProviders.push({ id: d.id, data: d.data() });
  });

  const report = diagnoseProviderForRequest(
    provider.id,
    provider,
    request,
    onlineProviders,
    distributionSettings
  );

  return {
    success: true,
    request,
    provider,
    distributionSettings,
    onlineCount: onlineSnap.size,
    report,
  };
};

/**
 * حذف مزود نهائياً (Cloud Function — مدير عام فقط)
 */
export const permanentlyDeleteProvider = async (providerId) => {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
  }
  await user.getIdToken(true);

  const fn = httpsCallable(functions, 'adminDeleteProviderPermanently');
  try {
    const result = await fn({ providerId, confirm: true });
    return result.data;
  } catch (error) {
    const code = error?.code || '';
    if (code === 'functions/unauthenticated' || code === 'unauthenticated') {
      throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
    }
    throw error;
  }
};

/**
 * حذف عميل/مستخدم نهائياً مع سجلاته (Cloud Function — مدير عام فقط)
 */
export const permanentlyDeleteCustomer = async (userId) => {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
  }
  await user.getIdToken(true);

  const fn = httpsCallable(functions, 'adminDeleteCustomerPermanently');
  try {
    const result = await fn({ userId, confirm: true });
    return result.data;
  } catch (error) {
    const code = error?.code || '';
    if (code === 'functions/unauthenticated' || code === 'unauthenticated') {
      throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
    }
    const message = error?.message || error?.details || 'فشل الحذف';
    throw new Error(message);
  }
};

/**
 * تحديث كلمة مرور مدير لوحة التحكم (مدير عام فقط)
 */
export const updateDashboardAdminPassword = async (adminId, newPassword) => {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
  }
  await user.getIdToken(true);

  const fn = httpsCallable(functions, 'adminUpdateDashboardAdminPassword');
  try {
    const result = await fn({ adminId, newPassword });
    return result.data;
  } catch (error) {
    const code = error?.code || '';
    if (code === 'functions/unauthenticated' || code === 'unauthenticated') {
      throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
    }
    throw new Error(error?.message || 'فشل تحديث كلمة المرور');
  }
};

/**
 * حذف مدير لوحة التحكم من Auth + Firestore (مدير عام فقط)
 */
export const deleteDashboardAdmin = async (adminId) => {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
  }
  await user.getIdToken(true);

  const fn = httpsCallable(functions, 'adminDeleteDashboardAdmin');
  try {
    const result = await fn({ adminId, confirm: true });
    return result.data;
  } catch (error) {
    const code = error?.code || '';
    if (code === 'functions/unauthenticated' || code === 'unauthenticated') {
      throw new Error('انتهت جلسة الدخول — سجّل الخروج ثم ادخل من جديد');
    }
    throw new Error(error?.message || 'فشل حذف المدير');
  }
};

/**
 * بناء كائن services بكل الخدمات معتمدة (للتوافق مع تطبيق المزود و Cloud Functions)
 */
const buildApprovedServicesMap = (currentServices, nowIso = new Date().toISOString()) => {
  const approvedServices = {};

  if (Array.isArray(currentServices)) {
    currentServices.forEach((entry) => {
      const serviceId = typeof entry === 'string' ? entry : entry?.id || entry?.serviceId;
      if (!serviceId) return;
      const key = String(serviceId);
      approvedServices[key] = {
        ...(typeof entry === 'object' && entry !== null ? entry : {}),
        status: 'approved',
        approved: true,
        requestedAt: entry?.requestedAt || nowIso,
        updatedAt: nowIso,
      };
    });
    return approvedServices;
  }

  if (currentServices && typeof currentServices === 'object') {
    Object.entries(currentServices).forEach(([serviceId, serviceData]) => {
      const key = String(serviceId);
      if (serviceData && typeof serviceData === 'object' && !Array.isArray(serviceData)) {
        approvedServices[key] = {
          ...serviceData,
          status: 'approved',
          approved: true,
          updatedAt: nowIso,
        };
      } else if (serviceData === true) {
        approvedServices[key] = {
          status: 'approved',
          approved: true,
          requestedAt: nowIso,
          updatedAt: nowIso,
        };
      } else {
        approvedServices[key] = {
          status: 'approved',
          approved: true,
          requestedAt: nowIso,
          updatedAt: nowIso,
        };
      }
    });
  }

  return approvedServices;
};

export const updateProviderStatus = async (providerId, status) => {
  try {
    if (status === 'approved') {
      return await approveProviderWithAllServices(providerId);
    }

    const providerRef = doc(db, 'providers', providerId);
    await updateDoc(providerRef, {
      approvalStatus: status,
      status,
      isOnline: false,
      // تغيير الحالة من «موقوف» إلى رفض/مراجعة ينهي الإيقاف (السجل في suspensionHistory)
      suspension: deleteField(),
      updatedAt: new Date().toISOString(),
    });
    return { success: true };
  } catch (error) {
    console.error('Update provider status error:', error);
    throw error;
  }
};

/**
 * إيقاف مؤقت لمزود معتمد — بديل «إعادة للمراجعة» الذي كان يفتح له تعديل المستندات.
 * الحالة suspended: لا يستقبل طلبات (التوزيع يشترط approved) ولا يعدّل الملف أو الخدمات
 * أو المستندات (التطبيق يسمح بالتعديل في pending فقط)، ويبقى مسجّلاً ليرى سبب الإيقاف.
 * @param {{ reason: string, days?: number|null }} params — days=null: حتى يُرفع يدوياً
 */
export const suspendProvider = async (providerId, { reason, days = null }) => {
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) throw new Error('سبب الإيقاف مطلوب');

  const providerRef = doc(db, 'providers', providerId);
  const snap = await getDoc(providerRef);
  if (!snap.exists()) throw new Error('المزود غير موجود');
  const data = snap.data() || {};
  const previousStatus = data.approvalStatus || data.status || null;
  if (previousStatus === 'suspended') throw new Error('المزود موقوف مسبقاً');
  // رفع الإيقاف يعيده approved — فلا يُوقف إلا معتمد (حتى لا يُعتمد pending دون مراجعة)
  if (previousStatus !== 'approved') throw new Error('الإيقاف المؤقت متاح للمزود المعتمد فقط');

  const now = new Date();
  const until = Number(days) > 0 ? new Date(now.getTime() + Number(days) * 86400000) : null;
  const suspension = {
    reason: trimmedReason,
    suspendedAt: now.toISOString(),
    until: until ? until.toISOString() : null,
    days: until ? Number(days) : null,
    previousStatus,
    byEmail: auth.currentUser?.email || null,
  };

  await updateDoc(providerRef, {
    approvalStatus: 'suspended',
    status: 'suspended',
    isOnline: false,
    availabilityStatus: 'offline',
    suspension,
    suspensionHistory: arrayUnion(suspension),
    updatedAt: now.toISOString(),
  });

  const untilText = until
    ? `حتى ${until.toLocaleDateString('ar-SA-u-ca-gregory', { day: 'numeric', month: 'long' })}`
    : 'حتى إشعار آخر من الإدارة';
  await addDoc(collection(db, 'admin_notifications'), {
    title: 'تم إيقاف حسابك مؤقتاً',
    message: `تم إيقاف حسابك مؤقتاً ${untilText}. السبب: ${trimmedReason}`,
    // provider_direct: لا تعرضه نسخ التطبيق القديمة لكل المزودين (يصل لصاحبه عبر صندوقه)
    target: 'provider_direct',
    providerIds: [providerId],
    providerCities: [],
    providerCityNames: [],
    // onAdminNotificationCreated يرسل للمعتمدين فقط — هذا يسمح بإشعار الموقوف
    allowSuspended: true,
    source: 'provider_suspension',
    createdAt: serverTimestamp(),
    type: 'admin_broadcast',
  }).catch((e) => console.warn('suspension notification failed:', e?.message));

  return { success: true, suspension, hadActiveRequest: !!(data.isBusy || data.activeRequestId) };
};

/** رفع الإيقاف المؤقت وإعادة المزود معتمداً (الخدمات المعتمدة لم تُمسّ أثناء الإيقاف). */
export const liftProviderSuspension = async (providerId) => {
  const providerRef = doc(db, 'providers', providerId);
  const snap = await getDoc(providerRef);
  const current = snap.exists() ? (snap.data().approvalStatus || snap.data().status) : null;
  if (current !== 'suspended') throw new Error('المزود غير موقوف حالياً');
  const nowIso = new Date().toISOString();
  await updateDoc(providerRef, {
    approvalStatus: 'approved',
    status: 'approved',
    suspension: deleteField(),
    suspensionLiftedAt: nowIso,
    updatedAt: nowIso,
  });

  await addDoc(collection(db, 'admin_notifications'), {
    title: 'تم رفع الإيقاف عن حسابك',
    message: 'يمكنك الآن تفعيل حالتك واستقبال الطلبات.',
    // provider_direct: لا تعرضه نسخ التطبيق القديمة لكل المزودين (يصل لصاحبه عبر صندوقه)
    target: 'provider_direct',
    providerIds: [providerId],
    providerCities: [],
    providerCityNames: [],
    source: 'provider_suspension_lifted',
    createdAt: serverTimestamp(),
    type: 'admin_broadcast',
  }).catch((e) => console.warn('lift notification failed:', e?.message));

  return { success: true };
};

/**
 * اعتماد المزود واعتماد جميع خدماته دفعة واحدة
 */
export const approveProviderWithAllServices = async (providerId) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);
    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }

    const providerData = providerSnap.data() || {};
    const nowIso = new Date().toISOString();
    const approvedServices = buildApprovedServicesMap(providerData.services || {}, nowIso);

    await updateDoc(providerRef, {
      approvalStatus: 'approved',
      status: 'approved',
      isActive: true,
      services: approvedServices,
      accountActivatedAt: nowIso,
      approvedAt: nowIso,
      notificationsStartAt: nowIso,
      // يمنع تطبيق المزود من إضافة رصيد ترحيبي 50 ر.س عند أول دخول بعد الاعتماد
      hasReceivedApprovalBonus: true,
      updatedAt: nowIso,
    });

    return { success: true, services: approvedServices };
  } catch (error) {
    console.error('Approve provider with all services error:', error);
    throw error;
  }
};

/**
 * إصلاح المزودين المعتمدين مسبقاً وخدماتهم ما زالت pending
 */
export const repairApprovedProvidersPendingServices = async () => {
  const { providers } = await getAllProviders();
  let fixed = 0;

  for (const provider of providers) {
    const approvalStatus = provider.approvalStatus || provider.status;
    if (approvalStatus !== 'approved') continue;

    const services = provider.services || {};
    const entries = Array.isArray(services)
      ? services.map((s) => ({ id: typeof s === 'string' ? s : s?.id, data: s }))
      : Object.entries(services).map(([id, data]) => ({ id, data }));

    const hasPending = entries.some(({ data }) => {
      if (!data) return false;
      if (typeof data !== 'object') return data !== true;
      const st = data.status;
      return st !== 'approved' && st !== 'rejected';
    });

    if (hasPending) {
      await approveProviderWithAllServices(provider.id);
      fixed += 1;
    }
  }

  return { success: true, fixed, scanned: providers.length };
};

// Cities Management
export const getAllCities = async () => {
  try {
    const citiesRef = collection(db, 'cities');
    const querySnapshot = await getDocs(citiesRef);
    const cities = [];
    querySnapshot.forEach((docSnap) => {
      const data = docSnap.data();
      cities.push({
        ...data,
        id: docSnap.id,
        slug: data.slug || data.id || docSnap.id,
      });
    });
    cities.sort((a, b) => {
      const orderA = typeof a.sortOrder === 'number' ? a.sortOrder : 9999;
      const orderB = typeof b.sortOrder === 'number' ? b.sortOrder : 9999;
      if (orderA !== orderB) return orderA - orderB;
      return String(a.name || '').localeCompare(String(b.name || ''), 'ar');
    });
    return { success: true, cities };
  } catch (error) {
    console.error('Get cities error:', error);
    return { success: false, error: error.message };
  }
};

// إدارة الخدمات للمزود
export const updateProviderServiceStatus = async (providerId, serviceId, status) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);

    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }

    const providerData = providerSnap.data();
    const services = providerData.services || {};

    // تحديث حالة الخدمة
    if (services[serviceId]) {
      services[serviceId] = {
        ...services[serviceId],
        status, // pending, approved, rejected
        updatedAt: new Date().toISOString(),
      };
    } else {
      // إذا كانت الخدمة غير موجودة، إضافتها
      services[serviceId] = {
        status,
        requestedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    await updateDoc(providerRef, {
      services,
      updatedAt: new Date().toISOString(),
    });

    return { success: true };
  } catch (error) {
    console.error('Update provider service status error:', error);
    throw error;
  }
};

/**
 * تحديث بيانات المزود (الاسم، الهاتف، البريد، الجنسية، إلخ)
 */
export const updateProvider = async (providerId, data) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);
    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }
    const updates = {
      updatedAt: new Date().toISOString(),
    };
    if (data.firstName !== undefined) updates.firstName = data.firstName;
    if (data.lastName !== undefined) updates.lastName = data.lastName;
    if (data.fullName !== undefined) {
      updates.fullName = data.fullName;
    } else if (data.firstName !== undefined || data.lastName !== undefined) {
      const current = providerSnap.data();
      const first = data.firstName !== undefined ? data.firstName : current.firstName;
      const last = data.lastName !== undefined ? data.lastName : current.lastName;
      updates.fullName = [first, last].filter(Boolean).join(' ').trim() || current.fullName || 'مزود';
    }
    if (data.phone !== undefined) updates.phone = data.phone;
    if (data.email !== undefined) updates.email = data.email;
    if (data.nationality !== undefined) updates.nationality = data.nationality;
    if (data.city !== undefined) updates.city = data.city;
    if (data.providerType !== undefined) {
      updates.providerType = data.providerType === 'non_saudi' ? 'non_saudi' : 'saudi';
    }
    if (data.shopName !== undefined) updates.shopName = String(data.shopName || '').trim();
    if (data.freelanceDocumentNumber !== undefined) {
      updates.freelanceDocumentNumber = String(data.freelanceDocumentNumber || '').trim();
    }
    await updateDoc(providerRef, updates);
    await recordAccountChange({
      kind: 'providers', accountId: providerId, before: providerSnap.data(), updates, source: 'admin_edit',
    });
    return { success: true };
  } catch (error) {
    console.error('Update provider error:', error);
    throw error;
  }
};

/**
 * حذف مستند/صورة واحدة من مستندات المزود
 */
export const removeProviderDocument = async (providerId, documentKey) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);
    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }
    const providerData = providerSnap.data();
    const documents = { ...(providerData.documents || {}) };
    delete documents[documentKey];
    await updateDoc(providerRef, {
      documents,
      updatedAt: new Date().toISOString(),
    });
    return { success: true };
  } catch (error) {
    console.error('Remove provider document error:', error);
    throw error;
  }
};

/**
 * توثيق مزود خدمة — يفعّله الأدمن، مع ملفّين اختياريين (موافقة جهة العمل…) صورة أو PDF.
 * الملفات خارج documents لأن تطبيق المزود يعيد كتابة documents كاملة عند تحديث مستنداته.
 * isVerifiedProvider يُظهر شارة «موثّق» داخل تطبيق المزود فقط (لا تظهر للعميل).
 */
export const MAX_VERIFICATION_FILES = 2;

/** ملفات التوثيق — يشمل الحقل القديم verificationDocument (ملف واحد) للتوافق */
export const getProviderVerificationFiles = (provider) => [
  ...(Array.isArray(provider?.verificationDocuments) ? provider.verificationDocuments : []),
  ...(provider?.verificationDocument?.url ? [{ ...provider.verificationDocument, legacy: true }] : []),
].filter((f) => f?.url);

export const setProviderVerified = async (providerId, verified) => {
  const now = new Date().toISOString();
  await updateDoc(doc(db, 'providers', providerId), {
    isVerifiedProvider: verified === true,
    verifiedProviderAt: verified === true ? now : null,
    updatedAt: now,
  });
  return { success: true };
};

export const addProviderVerificationFile = async (providerId, file) => {
  const snap = await getDoc(doc(db, 'providers', providerId));
  if (!snap.exists()) throw new Error('المزود غير موجود');
  const current = getProviderVerificationFiles(snap.data());
  if (current.length >= MAX_VERIFICATION_FILES) {
    throw new Error(`الحد الأقصى ${MAX_VERIFICATION_FILES} ملفات للتوثيق`);
  }
  await updateDoc(doc(db, 'providers', providerId), {
    verificationDocuments: arrayUnion({ ...file, uploadedAt: new Date().toISOString() }),
    updatedAt: new Date().toISOString(),
  });
  return { success: true };
};

export const removeProviderVerificationFile = async (providerId, file) => {
  const ref = doc(db, 'providers', providerId);
  if (file?.legacy) {
    await updateDoc(ref, { verificationDocument: null, updatedAt: new Date().toISOString() });
    return { success: true };
  }
  const snap = await getDoc(ref);
  const list = Array.isArray(snap.data()?.verificationDocuments) ? snap.data().verificationDocuments : [];
  await updateDoc(ref, {
    verificationDocuments: list.filter((f) => f?.url !== file?.url),
    updatedAt: new Date().toISOString(),
  });
  return { success: true };
};

/**
 * إضافة أو تحديث مستند/صورة للمزود
 * @param {string} providerId
 * @param {string} documentKey - مثلاً idImage, equipmentPhoto, licensePhoto, registrationPhoto, carPhotoFront, carPhotoSide
 * @param {string|{url: string, type?: string}} value - رابط فقط أو { url, type: 'image'|'pdf'|'word' }
 */
export const addOrUpdateProviderDocument = async (providerId, documentKey, value) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);
    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }
    const providerData = providerSnap.data();
    const documents = { ...(providerData.documents || {}) };
    documents[documentKey] = typeof value === 'string' ? value : value;
    await updateDoc(providerRef, {
      documents,
      updatedAt: new Date().toISOString(),
    });
    return { success: true };
  } catch (error) {
    console.error('Add/update provider document error:', error);
    throw error;
  }
};

/**
 * إزالة خدمة من مزود (حذف الخدمة من قائمة خدمات المزود)
 */
export const removeProviderService = async (providerId, serviceId) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);
    if (!providerSnap.exists()) {
      throw new Error('المزود غير موجود');
    }
    const providerData = providerSnap.data();
    const services = { ...(providerData.services || {}) };
    delete services[serviceId];
    // دعم المفتاح القديم serviceId إذا كان مستخدماً
    const altKey = Object.keys(services).find(k => services[k]?.serviceId === serviceId);
    if (altKey) delete services[altKey];
    await updateDoc(providerRef, {
      services,
      updatedAt: new Date().toISOString(),
    });
    return { success: true };
  } catch (error) {
    console.error('Remove provider service error:', error);
    throw error;
  }
};

export const BLOCK_REASON_LABELS = {
  provider_rejected_request: 'رفض الطلب من المزود',
  provider_cancelled_request: 'إلغاء الطلب من المزود',
  provider_cancelled_after_accept: 'ألغى الطلب بعد قبوله (٢٤ ساعة)',
};

function parseBlockedUntilMs(blockedUntil) {
  if (!blockedUntil) return 0;
  if (typeof blockedUntil.toMillis === 'function') return blockedUntil.toMillis();
  if (blockedUntil.seconds) return blockedUntil.seconds * 1000;
  return new Date(blockedUntil).getTime();
}

function normalizeBlockDoc(docSnap, customerIdOverride = null) {
  const customerId = customerIdOverride || docSnap.ref.parent?.parent?.id;
  const data = docSnap.data();
  const blockedUntilMs = parseBlockedUntilMs(data.blockedUntil);
  const now = Date.now();
  return {
    id: docSnap.id,
    providerId: data.providerId || docSnap.id,
    customerId,
    requestId: data.requestId || null,
    reason: data.reason || null,
    blockedAt: data.blockedAt || null,
    blockedUntil: data.blockedUntil || null,
    blockedUntilMs,
    isActive: blockedUntilMs > now,
  };
}

/**
 * جلب جميع السجلات التي تحظر هذا المزود من جميع العملاء
 * @param {string} providerId
 */
export const getProviderBlocks = async (providerId) => {
  try {
    let blocks = [];
    try {
      const blockedQuery = query(
        collectionGroup(db, 'blocked_providers'),
        where('providerId', '==', providerId)
      );
      const snapshot = await getDocs(blockedQuery);
      snapshot.forEach((docSnap) => {
        blocks.push(normalizeBlockDoc(docSnap));
      });
    } catch (groupErr) {
      console.warn('collectionGroup blocked_providers failed, skipping:', groupErr?.message);
    }

    const customerIds = [...new Set(blocks.map((b) => b.customerId).filter(Boolean))];
    const customerMap = {};
    await Promise.all(
      customerIds.map(async (cid) => {
        try {
          const snap = await getDoc(doc(db, 'customers', cid));
          if (snap.exists()) customerMap[cid] = snap.data();
        } catch (_) { /* ignore */ }
      })
    );

    blocks = blocks.map((b) => ({
      ...b,
      customerName: customerMap[b.customerId]?.name || customerMap[b.customerId]?.fullName || null,
      customerPhone: customerMap[b.customerId]?.phone || null,
    }));

    blocks.sort((a, b) => (b.blockedUntilMs || 0) - (a.blockedUntilMs || 0));
    return { success: true, blocks };
  } catch (error) {
    console.error('Get provider blocks error:', error);
    return { success: false, error: error.message, blocks: [] };
  }
};

/**
 * جلب المزودين المحظورين لعميل معيّن
 * @param {string} customerId
 */
export const getCustomerBlockedProviders = async (customerId) => {
  try {
    const blockedRef = collection(db, 'customers', customerId, 'blocked_providers');
    const snapshot = await getDocs(blockedRef);
    let blocks = snapshot.docs.map((docSnap) => normalizeBlockDoc(docSnap, customerId));

    const providerIds = [...new Set(blocks.map((b) => b.providerId).filter(Boolean))];
    const providerMap = {};
    await Promise.all(
      providerIds.map(async (pid) => {
        try {
          const snap = await getDoc(doc(db, 'providers', pid));
          if (snap.exists()) providerMap[pid] = snap.data();
        } catch (_) { /* ignore */ }
      })
    );

    blocks = blocks.map((b) => {
      const p = providerMap[b.providerId];
      const name = p
        ? [p.firstName, p.lastName].filter(Boolean).join(' ') || p.fullName || p.name
        : null;
      return { ...b, providerName: name, providerPhone: p?.phone || null };
    });

    blocks.sort((a, b) => (b.blockedUntilMs || 0) - (a.blockedUntilMs || 0));
    return { success: true, blocks };
  } catch (error) {
    console.error('Get customer blocked providers error:', error);
    return { success: false, error: error.message, blocks: [] };
  }
};

function providerDisplayName(p) {
  if (!p) return null;
  return [p.firstName, p.lastName].filter(Boolean).join(' ') || p.fullName || p.name || null;
}

/**
 * كل سجلات حظر الرفض بين مزود وعميل (نشط + منتهٍ).
 * يُستخدم في إعدادات التوزيع لإدارة الحظر ورفعه.
 */
export const getAllRejectBlocks = async () => {
  try {
    let docs = [];
    try {
      const snapshot = await getDocs(collectionGroup(db, 'blocked_providers'));
      docs = snapshot.docs;
    } catch (groupErr) {
      console.warn('collectionGroup blocked_providers failed, falling back:', groupErr?.message);
      const customersSnap = await getDocs(collection(db, 'customers'));
      const nested = await Promise.all(
        customersSnap.docs.map(async (cDoc) => {
          const nestedSnap = await getDocs(collection(db, 'customers', cDoc.id, 'blocked_providers'));
          return nestedSnap.docs;
        })
      );
      docs = nested.flat();
    }

    let blocks = docs.map((docSnap) => normalizeBlockDoc(docSnap));

    const customerIds = [...new Set(blocks.map((b) => b.customerId).filter(Boolean))];
    const providerIds = [...new Set(blocks.map((b) => b.providerId).filter(Boolean))];
    const customerMap = {};
    const providerMap = {};

    await Promise.all([
      ...customerIds.map(async (cid) => {
        try {
          const snap = await getDoc(doc(db, 'customers', cid));
          if (snap.exists()) customerMap[cid] = snap.data();
        } catch (_) { /* ignore */ }
      }),
      ...providerIds.map(async (pid) => {
        try {
          const snap = await getDoc(doc(db, 'providers', pid));
          if (snap.exists()) providerMap[pid] = snap.data();
        } catch (_) { /* ignore */ }
      }),
    ]);

    blocks = blocks.map((b) => {
      const c = customerMap[b.customerId];
      const p = providerMap[b.providerId];
      return {
        ...b,
        customerName: c?.name || c?.fullName || null,
        customerPhone: c?.phone || null,
        providerName: providerDisplayName(p),
        providerPhone: p?.phone || null,
      };
    });

    blocks.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return (b.blockedUntilMs || 0) - (a.blockedUntilMs || 0);
    });

    return { success: true, blocks };
  } catch (error) {
    console.error('Get all reject blocks error:', error);
    return { success: false, error: error.message, blocks: [] };
  }
};

/**
 * رفع الحظر عن مزود لعميل معين
 * @param {string} customerId
 * @param {string} providerId
 */
export const unblockProviderForCustomer = async (customerId, providerId) => {
  try {
    const blockRef = doc(db, 'customers', customerId, 'blocked_providers', providerId);
    await deleteDoc(blockRef);
    return { success: true };
  } catch (error) {
    console.error('Unblock provider error:', error);
    throw error;
  }
};

// Provider Groups Management
export const getAllProviderGroups = async () => {
  try {
    const groupsRef = collection(db, 'provider_groups');
    const q = query(groupsRef, orderBy('createdAt', 'desc'));
    const querySnapshot = await getDocs(q);
    const groups = [];
    querySnapshot.forEach((doc) => {
      groups.push({ id: doc.id, ...doc.data() });
    });
    return { success: true, groups };
  } catch (error) {
    console.error('Get provider groups error:', error);
    throw error;
  }
};

export const createProviderGroup = async (groupData) => {
  try {
    const groupsRef = collection(db, 'provider_groups');
    const newGroup = {
      name: groupData.name,
      description: groupData.description || '',
      color: groupData.color || '#6366F1',
      icon: groupData.icon || 'users',
      isVip: groupData.isVip || false,
      priority: groupData.priority || 0, // أولوية المجموعة في التوزيع
      memberIds: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const docRef = await addDoc(groupsRef, newGroup);
    return { success: true, groupId: docRef.id };
  } catch (error) {
    console.error('Create provider group error:', error);
    throw error;
  }
};

export const updateProviderGroup = async (groupId, groupData) => {
  try {
    const groupRef = doc(db, 'provider_groups', groupId);
    await updateDoc(groupRef, {
      name: groupData.name,
      description: groupData.description,
      color: groupData.color,
      icon: groupData.icon,
      isVip: groupData.isVip,
      priority: groupData.priority,
      updatedAt: serverTimestamp(),
    });
    return { success: true };
  } catch (error) {
    console.error('Update provider group error:', error);
    throw error;
  }
};

export const deleteProviderGroup = async (groupId) => {
  try {
    const groupRef = doc(db, 'provider_groups', groupId);

    // إزالة المجموعة من جميع المزوّدين
    const providersSnapshot = await getDocs(
      query(collection(db, 'providers'), where('groupId', '==', groupId))
    );

    const updatePromises = providersSnapshot.docs.map(async (providerDoc) => {
      await updateDoc(doc(db, 'providers', providerDoc.id), {
        groupId: null,
        updatedAt: serverTimestamp(),
      });
    });

    await Promise.all(updatePromises);
    await deleteDoc(groupRef);
    return { success: true };
  } catch (error) {
    console.error('Delete provider group error:', error);
    throw error;
  }
};

export const assignProvidersToGroup = async (providerIds, groupId) => {
  try {
    const updatePromises = providerIds.map(async (providerId) => {
      const providerRef = doc(db, 'providers', providerId);
      await updateDoc(providerRef, {
        groupId: groupId || null,
        type: groupId ? 'vip' : 'general', // تحديث النوع حسب المجموعة
        updatedAt: serverTimestamp(),
      });
    });

    await Promise.all(updatePromises);

    // تحديث قائمة الأعضاء في المجموعة
    if (groupId) {
      const groupRef = doc(db, 'provider_groups', groupId);
      const groupSnap = await getDoc(groupRef);
      if (groupSnap.exists()) {
        const currentMemberIds = groupSnap.data().memberIds || [];
        const updatedMemberIds = [...new Set([...currentMemberIds, ...providerIds])];
        await updateDoc(groupRef, {
          memberIds: updatedMemberIds,
          updatedAt: serverTimestamp(),
        });
      }
    }

    return { success: true };
  } catch (error) {
    console.error('Assign providers to group error:', error);
    throw error;
  }
};

export const removeProviderFromGroup = async (providerId) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    const providerSnap = await getDoc(providerRef);

    if (providerSnap.exists()) {
      const groupId = providerSnap.data().groupId;

      // إزالة المزود من المجموعة
      await updateDoc(providerRef, {
        groupId: null,
        type: 'general',
        updatedAt: serverTimestamp(),
      });

      // إزالة المزود من قائمة أعضاء المجموعة
      if (groupId) {
        const groupRef = doc(db, 'provider_groups', groupId);
        const groupSnap = await getDoc(groupRef);
        if (groupSnap.exists()) {
          const currentMemberIds = groupSnap.data().memberIds || [];
          const updatedMemberIds = currentMemberIds.filter(id => id !== providerId);
          await updateDoc(groupRef, {
            memberIds: updatedMemberIds,
            updatedAt: serverTimestamp(),
          });
        }
      }
    }

    return { success: true };
  } catch (error) {
    console.error('Remove provider from group error:', error);
    throw error;
  }
};

// Orders Management
export const getAllOrders = async () => {
  try {
    const ordersRef = collection(db, 'orders');
    const q = query(ordersRef, orderBy('createdAt', 'desc'));
    const querySnapshot = await getDocs(q);
    const orders = [];
    querySnapshot.forEach((doc) => {
      orders.push({ id: doc.id, ...doc.data() });
    });
    return { success: true, orders };
  } catch (error) {
    console.error('Get orders error:', error);
    throw error;
  }
};

export const getOrderById = async (orderId) => {
  try {
    const orderRef = doc(db, 'orders', orderId);
    const orderSnap = await getDoc(orderRef);
    if (orderSnap.exists()) {
      return { success: true, order: { id: orderSnap.id, ...orderSnap.data() } };
    }
    return { success: false };
  } catch (error) {
    console.error('Get order error:', error);
    throw error;
  }
};

// Statistics - من مجموعتي requests و orders
const ACTIVE_REQUEST_STATUSES = ['searching', 'accepted', 'assigned', 'en_route', 'arrived', 'in_progress', 'pending_legal_docs', 'arriving'];
const CANCELLED_REQUEST_STATUSES = ['canceled_by_provider', 'canceled_by_provider_with_reason', 'canceled_by_client', 'canceled_by_client_with_reason', 'timed_out'];

function toDate(ts) {
  if (!ts) return null;
  if (ts.toMillis) return new Date(ts.toMillis());
  if (ts.toDate) return ts.toDate();
  if (ts.seconds) return new Date(ts.seconds * 1000);
  const d = new Date(ts);
  return isNaN(d.getTime()) ? null : d;
}

const countRequests = async (...constraints) => {
  const snap = await getCountFromServer(query(collection(db, 'requests'), ...constraints));
  return snap.data().count;
};

const startOfLocalDay = (offsetDays = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
};

// الأعداد تُحسب على السيرفر والإيراد من قائمة المكتملة المشتركة — كانت الصفحة تنزّل كل الطلبات والعملاء (~10MB، ١٤ ثانية)
// withCompletedTotals=false: الأعداد فقط (ثانية تقريباً) — الإيراد/العمولة/النشطون null حتى يكتمل التحميل الكامل
export const getDashboardStats = async ({ force = false, withCompletedTotals = true } = {}) => {
  try {
    const cacheKey = withCompletedTotals ? 'getDashboardStats' : 'getDashboardStats:counts';
    if (!force) {
      const cached = getCached(cacheKey, 60_000);
      if (cached) return cached;
    }
    const yesterdayStart = startOfLocalDay(-1);
    const todayStartMs = startOfLocalDay(0).getTime();

    const [
      providersResult,
      customersCount,
      totalOrders,
      completedOrders,
      activeOrders,
      cancelledOrders,
      recentSnap,
      completedByProvider,
    ] = await Promise.all([
      getAllProviders({ force }),
      getCountFromServer(collection(db, 'customers')).then((r) => r.data().count),
      countRequests(),
      countRequests(where('status', '==', 'completed')),
      countRequests(where('status', 'in', ACTIVE_REQUEST_STATUSES)),
      countRequests(where('status', 'in', CANCELLED_REQUEST_STATUSES)),
      getDocs(query(collection(db, 'requests'), where('createdAt', '>=', Timestamp.fromDate(yesterdayStart)))),
      withCompletedTotals ? getProviderIdsWithCompletedOrders() : null,
    ]);

    const providers = providersResult.providers || [];
    // الإيراد والعمولة ومن أكمل طلباً — من قائمة المكتملة المشتركة (مخزّنة ٥ دقائق بين الصفحات)
    const completedTotals = completedByProvider?.completedTotals || null;
    const providersWithCompletedOrders = new Set(completedByProvider?.anyCompletedProviderIds || []);
    const approvedProviders = providers.filter((p) => (p.approvalStatus || p.status) === 'approved');

    const recentOrders = recentSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const todayOrders = [];
    const yesterdayOrders = [];
    recentOrders.forEach((o) => {
      const d = toDate(o.createdAt);
      if (!d) return;
      (d.getTime() >= todayStartMs ? todayOrders : yesterdayOrders).push(o);
    });

    const todayCompleted = todayOrders.filter((o) => o.status === 'completed');
    const yesterdayCompleted = yesterdayOrders.filter((o) => o.status === 'completed');

    const todayCancelled = todayOrders.filter((o) => CANCELLED_REQUEST_STATUSES.includes(o.status));
    const yesterdayCancelled = yesterdayOrders.filter((o) => CANCELLED_REQUEST_STATUSES.includes(o.status));

    const todayRevenue = todayCompleted.reduce((s, o) => s + (Number(o.price) || Number(o.servicePrice) || 0), 0);
    const yesterdayRevenue = yesterdayCompleted.reduce((s, o) => s + (Number(o.price) || Number(o.servicePrice) || 0), 0);

    const todayCommission = todayCompleted.reduce((s, o) => s + (Number(o.commission) || 0), 0);
    const yesterdayCommission = yesterdayCompleted.reduce((s, o) => s + (Number(o.commission) || 0), 0);

    const calcChange = (current, previous) => {
      if (previous === 0 && current === 0) return '0%';
      if (previous === 0) return `+${current}`;
      const pct = Math.round(((current - previous) / previous) * 100);
      return pct >= 0 ? `+${pct}%` : `${pct}%`;
    };

    const stats = {
      totalProviders: providers.length,
      totalCustomers: customersCount,
      approvedProviders: approvedProviders.length,
      // نشط = معتمد ونفّذ طلب مكتمل واحد على الأقل (مو مجرد isActive/isOnline)
      activeProviders: completedByProvider
        ? approvedProviders.filter((p) => providersWithCompletedOrders.has(String(p.id))).length
        : null,
      onlineProviders: approvedProviders.filter((p) => p.isOnline === true).length,
      pendingProviders: providers.filter((p) => (p.approvalStatus || p.status) === 'pending').length,
      totalOrders,
      completedOrders,
      activeOrders,
      cancelledOrders,
      totalRevenue: completedTotals ? Number(completedTotals.revenue) || 0 : null,
      totalCommission: completedTotals ? Number(completedTotals.commission) || 0 : null,
      todayOrders: todayOrders.length,
      // نسب التغيير (اليوم مقارنة بالأمس)
      changeProviders: calcChange(providers.length, providers.length),
      changeOrders: calcChange(todayOrders.length, yesterdayOrders.length),
      changeCompleted: calcChange(todayCompleted.length, yesterdayCompleted.length),
      changeCancelled: calcChange(todayCancelled.length, yesterdayCancelled.length),
      changeRevenue: calcChange(todayRevenue, yesterdayRevenue),
      changeCommission: calcChange(todayCommission, yesterdayCommission),
    };

    return setCached(cacheKey, { success: true, stats });
  } catch (error) {
    console.error('Get stats error:', error);
    throw error;
  }
};

// Recent Activity
export const getRecentActivity = async () => {
  try {
    // الحصول على الطلبات الأخيرة مع تفاصيل الرفض والإلغاء
    const requestsRef = collection(db, 'requests');
    const q = query(requestsRef, orderBy('updatedAt', 'desc'), limit(20));
    const querySnapshot = await getDocs(q);
    const activities = [];

    querySnapshot.forEach((doc) => {
      const data = doc.data();
      const history = Array.isArray(data.history) ? data.history : [];

      // البحث عن أحداث الرفض والإلغاء في history
      const rejectionEvents = history.filter(h =>
        h.action === 'provider_rejection' ||
        h.action === 'provider_cancellation' ||
        ['canceled_by_provider', 'canceled_by_provider_with_reason', 'canceled_by_client', 'canceled_by_client_with_reason'].includes(h.status)
      );

      // إضافة نشاط لكل حدث رفض أو إلغاء
      rejectionEvents.forEach((event, index) => {
        let activityType = 'order';
        let activityTitle = '';

        if (event.action === 'provider_rejection') {
          activityType = 'rejection';
          activityTitle = `رفض من المزود - ${data.serviceName || 'خدمة'}`;
        } else if (event.action === 'provider_cancellation' || ['canceled_by_provider', 'canceled_by_provider_with_reason'].includes(event.status)) {
          // التحقق من أن المزود قبل الطلب أولاً
          const wasAccepted = data.status === 'assigned' ||
            data.status === 'en_route' ||
            data.status === 'arrived' ||
            data.status === 'in_progress' ||
            data.assignedAt ||
            history.some(h => h.status === 'assigned' && h.updatedBy === 'provider');

          if (wasAccepted) {
            activityType = 'provider_cancel_after_accept';
            activityTitle = `رفض المزود بعد قبول الطلب - ${data.serviceName || 'خدمة'}`;
          } else {
            activityType = 'provider_cancel';
            activityTitle = `إلغاء من المزود - ${data.serviceName || 'خدمة'}`;
          }
        } else if (['canceled_by_client', 'canceled_by_client_with_reason'].includes(event.status)) {
          // التحقق من أن العميل ألغى بعد القبول
          const wasAccepted = data.status === 'assigned' ||
            data.status === 'en_route' ||
            data.status === 'arrived' ||
            data.status === 'in_progress' ||
            data.assignedAt ||
            history.some(h => h.status === 'assigned');

          if (wasAccepted) {
            activityType = 'client_cancel_after_accept';
            activityTitle = `إلغاء العميل بعد قبول الطلب - ${data.serviceName || 'خدمة'}`;
          } else {
            activityType = 'client_cancel';
            activityTitle = `إلغاء من العميل - ${data.serviceName || 'خدمة'}`;
          }
        }

        if (activityType !== 'order') {
          // تحديد ما إذا كان الرفض/الإلغاء بعد القبول
          const wasAccepted = data.status === 'assigned' ||
            data.status === 'en_route' ||
            data.status === 'arrived' ||
            data.status === 'in_progress' ||
            data.assignedAt ||
            history.some(h => h.status === 'assigned');

          activities.push({
            id: `${doc.id}-${index}`,
            requestId: doc.id,
            type: activityType,
            title: activityTitle,
            message: event.message || event.reason || event.cancelReason || '',
            location: data.location || 'موقع غير محدد',
            providerName: event.providerName || data.providerName || 'غير محدد',
            customerId: data.customerId,
            status: event.status || data.status,
            timestamp: event.timestamp || data.updatedAt,
            createdAt: event.timestamp || data.updatedAt,
            wasAcceptedAfter: wasAccepted && (
              activityType === 'provider_cancel' ||
              activityType === 'provider_cancel_after_accept' ||
              activityType === 'client_cancel' ||
              activityType === 'client_cancel_after_accept'
            ),
            reason: event.reason || event.cancelReason || '',
          });
        }
      });

      // إضافة الطلب نفسه كأنشطة عادية
      if (data.status && !rejectionEvents.length) {
        activities.push({
          id: doc.id,
          requestId: doc.id,
          type: 'order',
          title: `طلب جديد - ${data.serviceName || 'خدمة'}`,
          location: data.location || 'موقع غير محدد',
          status: data.status,
          createdAt: data.createdAt || data.updatedAt,
        });
      }
    });

    // ترتيب حسب التاريخ
    activities.sort((a, b) => {
      const timeA = a.timestamp?.toMillis?.() ?? (a.timestamp ? new Date(a.timestamp).getTime() : 0);
      const timeB = b.timestamp?.toMillis?.() ?? (b.timestamp ? new Date(b.timestamp).getTime() : 0);
      return timeB - timeA;
    });

    return { success: true, activities: activities.slice(0, 10) };
  } catch (error) {
    console.error('Get recent activity error:', error);
    throw error;
  }
};

// ✅ Real-time Listeners for Admin Dashboard

/**
 * الاستماع للطلبات في الوقت الفعلي (مستمع مشترك — الرجوع للتاب فوري من الكاش)
 * @param {Function} callback - دالة تُستدعى عند كل تحديث
 * @returns {Function} unsubscribe function
 */
/**
 * مستمع لأحدث N طلب فقط — تحميل المجموعة كاملة يستهلك ذاكرة الجوال
 * ويجعل Safari يعيد تحميل الصفحة. مستمع مشترك لكل حد (max).
 */
const recentRequestsListeners = new Map();
export const listenToRecentRequests = (max, callback) => {
  if (!recentRequestsListeners.has(max)) {
    recentRequestsListeners.set(max, createSharedSnapshotListener({
      key: `recentRequests:${max}`,
      keepAliveMs: 120_000,
      // البحث المتدرج يحدّث الطلب كل ~5ث — بدون throttle الصفحة تقفز أثناء التمرير
      throttleMs: 3000,
      setup: (emit) => onSnapshot(
        query(collection(db, 'requests'), orderBy('createdAt', 'desc'), limit(max)),
        (snapshot) => emit(snapshot.docs.map((d) => ({ id: d.id, ...d.data() }))),
        (error) => {
          console.error('Error listening to recent requests:', error);
          emit([]);
        }
      ),
    }));
  }
  return recentRequestsListeners.get(max)(callback);
};

/**
 * كل الطلبات منذ تاريخ معيّن (فلتر الفترة في صفحة الطلبات) — بدون حد 300،
 * حتى تطابق أعداد «أسبوع / شهر / ٩٠ يوم» الواقع.
 */
const requestsSinceListeners = new Map();
export const listenToRequestsSince = (sinceMs, callback) => {
  const key = String(sinceMs);
  if (!requestsSinceListeners.has(key)) {
    requestsSinceListeners.set(key, createSharedSnapshotListener({
      key: `requestsSince:${key}`,
      keepAliveMs: 120_000,
      throttleMs: 3000,
      setup: (emit) => onSnapshot(
        query(
          collection(db, 'requests'),
          where('createdAt', '>=', Timestamp.fromMillis(sinceMs)),
          orderBy('createdAt', 'desc')
        ),
        (snapshot) => emit(snapshot.docs.map((d) => ({ id: d.id, ...d.data() }))),
        (error) => {
          console.error('Error listening to requests since:', error);
          emit([]);
        }
      ),
    }));
  }
  return requestsSinceListeners.get(key)(callback);
};

export const listenToAllRequests = createSharedSnapshotListener({
  key: 'allRequests',
  keepAliveMs: 120_000,
  // البحث المتدرج يحدّث الطلب كل ~5ث — بدون throttle الصفحة تقفز أثناء التمرير
  throttleMs: 3000,
  setup: (emit) => {
    const requestsRef = collection(db, 'requests');
    const q = query(requestsRef, orderBy('createdAt', 'desc'));
    return onSnapshot(
      q,
      (snapshot) => {
        emit(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
      },
      (error) => {
        console.error('Error listening to requests:', error);
        emit([]);
      }
    );
  },
});

/**
 * الاستماع للمزودين الجدد (pending)
 * @param {Function} callback - دالة تُستدعى عند كل تحديث
 * @returns {Function} unsubscribe function
 */
export const listenToPendingProviders = createSharedSnapshotListener({
  key: 'pendingProviders',
  keepAliveMs: 90_000,
  setup: (emit) => {
    const providersRef = collection(db, 'providers');
    const q = query(providersRef, where('status', '==', 'pending'));
    return onSnapshot(
      q,
      (snapshot) => {
        emit(sortProvidersNewestFirst(snapshot.docs.map((d) => ({ id: d.id, ...d.data() }))));
      },
      (error) => {
        console.error('Error listening to pending providers:', error);
        emit([]);
      }
    );
  },
});

/**
 * الاستماع لجميع المزودين في الوقت الفعلي (مستمع مشترك)
 * @param {Function} callback - دالة تُستدعى عند كل تحديث
 * @returns {Function} unsubscribe function
 */
export const listenToAllProviders = createSharedSnapshotListener({
  key: 'allProviders',
  keepAliveMs: 120_000,
  // نبضات GPS للمزودين كثيرة — throttle يمنع وميض الخريطة/القوائم
  throttleMs: 5000,
  setup: (emit) => {
    return onSnapshot(
      collection(db, 'providers'),
      (snapshot) => {
        emit(
          sortProvidersNewestFirst(
            snapshot.docs
              .map((d) => withNormalizedProviderWallet({ ...d.data(), id: d.id }))
              .filter((p) => !p?.mergedInto)
          )
        );
      },
      (error) => {
        console.error('Error listening to providers:', error);
        emit([]);
      }
    );
  },
});

/**
 * إرسال تنبيه Push لمزودين محددين عبر admin_notifications (Cloud Function).
 * @param {{ title: string, message: string, providerIds: string[], templateId?: string }} params
 */
export const sendAdminPushToProviders = async ({ title, message, providerIds, templateId = null, source = 'providers_map' }) => {
  const ids = Array.isArray(providerIds)
    ? [...new Set(providerIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (!title?.trim() || !message?.trim()) {
    throw new Error('العنوان والرسالة مطلوبان');
  }
  if (ids.length === 0) {
    throw new Error('لا يوجد مزودون محددون للإرسال');
  }

  const docRef = await addDoc(collection(db, 'admin_notifications'), {
    title: title.trim(),
    message: message.trim(),
    target: 'provider_direct',
    providerIds: ids,
    providerCities: [],
    providerCityNames: [],
    templateId: templateId || null,
    source,
    createdAt: serverTimestamp(),
    type: 'admin_broadcast',
  });

  return { success: true, id: docRef.id, count: ids.length };
};

/**
 * رسالة SMS جماعية للمزودين عبر Taqnyat (Cloud Function — الأرقام تُقرأ من السيرفر).
 * @param {{ message: string, providerIds: string[], source?: string }} params
 * @returns {Promise<{ sent: number, failed: number, invalidPhones: number, cost: number }>}
 */
export const sendAdminBulkSmsToProviders = async ({ message, providerIds, source = 'dashboard' }) => {
  const fn = httpsCallable(functions, 'adminSendBulkSms', { timeout: 300000 });
  const res = await fn({ message, providerIds, source });
  return res.data;
};

/**
 * طلبات نشطة على الخريطة (مواقع العملاء) — حالة البحث + التتبع الحي
 */
export const listenToActiveMapRequests = (callback) => {
  const ACTIVE_STATUSES = [
    'searching',
    'assigned',
    'en_route',
    'arrived',
    'in_progress',
    'pending_client_confirmation',
    'pending_review',
    'pending_legal_docs',
  ];

  try {
    const requestsRef = collection(db, 'requests');
    // Firestore `in` يدعم حتى 10 قيم
    const q = query(requestsRef, where('status', 'in', ACTIVE_STATUSES));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const requests = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
        callback(requests);
      },
      (error) => {
        console.error('Error listening to active map requests:', error);
        callback([]);
      }
    );

    return unsubscribe;
  } catch (error) {
    console.error('Setup active map requests listener error:', error);
    return () => {};
  }
};

const CUSTOMER_REQUEST_FIELDS = [
  'customerId', 'userId', 'status', 'createdAt',
  'serviceId', 'parentServiceId', 'serviceName', 'category', 'serviceCategory',
];
const REQUESTS_SUMMARY_PAGE_SIZE = 1000;

const readRestValue = (value = {}) => {
  if (value.integerValue != null) return Number(value.integerValue);
  return value.stringValue ?? value.timestampValue ?? value.doubleValue;
};

/**
 * حقول الطلبات اللازمة لإحصائيات العملاء فقط. عبر REST لأن Web SDK لا يدعم اختيار الحقول،
 * وتحميل كل الطلبات كاملة يتجاوز 100MB فيُسقط تبويب Safari على الجوال.
 */
export const getCustomerRequestsSummary = async () => {
  const token = await auth.currentUser?.getIdToken();
  const { projectId } = db.app.options;
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;
  const summaries = [];
  let lastDocumentName = null;

  for (;;) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'requests' }],
          select: { fields: CUSTOMER_REQUEST_FIELDS.map((fieldPath) => ({ fieldPath })) },
          orderBy: [{ field: { fieldPath: '__name__' } }],
          limit: REQUESTS_SUMMARY_PAGE_SIZE,
          ...(lastDocumentName
            ? { startAt: { values: [{ referenceValue: lastDocumentName }], before: false } }
            : {}),
        },
      }),
    });
    if (!response.ok) throw new Error(`requests summary failed: ${response.status}`);

    const documents = (await response.json()).map((row) => row.document).filter(Boolean);
    documents.forEach(({ fields = {} }) => {
      const summary = {};
      CUSTOMER_REQUEST_FIELDS.forEach((field) => {
        if (fields[field]) summary[field] = readRestValue(fields[field]);
      });
      summaries.push(summary);
    });

    if (documents.length < REQUESTS_SUMMARY_PAGE_SIZE) return summaries;
    lastDocumentName = documents[documents.length - 1].name;
  }
};

/**
 * إحصائيات طلبات العملاء من مجموعة requests (customerId أو userId)
 * @param {Array} requests
 * @returns {Map<string, { total: number, completed: number, lastOrderMs: number }>}
 */
// طلب فعلي = مكتمل أو ما زال جارياً. الملغى (بأي طرف) والمنتهي بلا مزود لا يُعد طلباً:
// عميل جديد طلب تجربة وقبله مزود بعد 12ث ثم ألغاه (#100005067) كان يظهر «1 طلب»
const NOT_REAL_ORDER_STATUSES = new Set(['timed_out', 'escalated_to_city_manager']);
export const isRealCustomerOrder = (req) => {
  const status = String(req?.status || '');
  return !status.startsWith('canceled') && !status.startsWith('cancelled') && !NOT_REAL_ORDER_STATUSES.has(status);
};

export const buildCustomerOrderStats = (requests = []) => {
  const stats = new Map();

  for (const req of requests) {
    const customerId = req.customerId || req.userId;
    if (!customerId) continue;

    const current = stats.get(customerId) || { total: 0, completed: 0, attempts: 0, lastOrderMs: 0 };
    const createdMs = req.createdAt?.toMillis?.()
      ?? (typeof req.createdAt?.seconds === 'number' ? req.createdAt.seconds * 1000 : null)
      ?? (req.createdAt ? new Date(req.createdAt).getTime() || 0 : 0);

    if (!isRealCustomerOrder(req)) {
      current.attempts += 1;
      stats.set(customerId, current);
      continue;
    }

    current.total += 1;
    if (req.status === 'completed') current.completed += 1;
    if (createdMs > current.lastOrderMs) current.lastOrderMs = createdMs;

    stats.set(customerId, current);
  }

  return stats;
};

// ✅ Manual Order Management

/**
 * البحث عن مستخدمين بالاسم أو الهاتف في مجموعتي users و customers
 * @param {string} term - كلمة البحث
 * @returns {Promise<Object>}
 */
/**
 * معرّفات الحسابات بالرقم المرجعي (P10001 / C10001 / 10001) — استعلام مباشر لا يقيده حد الـ500.
 */
export const findAccountIdsByNumber = async (term) => {
  const raw = String(term || '').trim().toUpperCase();
  const match = raw.match(/^([PC])?(\d{5,})$/);
  if (!match) return [];
  const [, prefix, digits] = match;
  const lookups = [];
  if (prefix !== 'C') lookups.push(getDocs(query(collection(db, 'providers'), where('providerNumber', '==', `P${digits}`), limit(5))));
  if (prefix !== 'P') lookups.push(getDocs(query(collection(db, 'customers'), where('customerNumber', '==', `C${digits}`), limit(5))));
  const snaps = await Promise.all(lookups.map((p) => p.catch(() => null)));
  return snaps.flatMap((snap) => (snap ? snap.docs.map((d) => d.id) : []));
};

/** 966XXXXXXXXX — صيغة التخزين في customers/providers */
const toPhone966 = (phone) => {
  const clean = String(phone || '').replace(/[^0-9]/g, '');
  if (!clean) return '';
  if (clean.startsWith('00966')) return clean.slice(2);
  if (clean.startsWith('966')) return clean;
  if (clean.startsWith('05') && clean.length === 10) return `966${clean.slice(1)}`;
  if (clean.startsWith('5') && clean.length === 9) return `966${clean}`;
  return clean;
};

/** بادئة الرقم أثناء الكتابة بكل صيغ التخزين المحتملة (966…, 05…, +966…) */
const phonePrefixVariants = (digits) => {
  let core = digits;
  if (core.startsWith('00966')) core = core.slice(5);
  else if (core.startsWith('966')) core = core.slice(3);
  else if (core.startsWith('0')) core = core.slice(1);
  if (!core) return [];
  return [...new Set([`966${core}`, `0${core}`, `+966${core}`])];
};

const phoneRangeQueries = (colName, field, prefixes) =>
  prefixes.map((p) =>
    getDocs(query(collection(db, colName), orderBy(field), startAt(p), endAt(`${p}`), limit(10)))
      .catch(() => null)
  );

/**
 * البحث عن عملاء بالجوال (أي صيغة، وأثناء الكتابة) أو الاسم أو الرقم المرجعي C10001.
 * الجوال يُستعلم مباشرة من Firestore (لا يقيده حد الـ500 للمسح بالاسم).
 */
export const getUsersBySearch = async (term) => {
  try {
    const cleanTerm = String(term || '').trim();
    const searchLower = cleanTerm.toLowerCase();
    const rawDigits = cleanTerm.replace(/\D/g, '');
    const looksLikePhone = rawDigits.length >= 3 && rawDigits.length >= cleanTerm.replace(/[\s+()-]/g, '').length;

    const resultsMap = new Map();
    const addDoc_ = (docSnap) => {
      const data = docSnap?.data?.();
      if (!data || data.mergedInto) return;
      resultsMap.set(docSnap.id, {
        id: docSnap.id,
        name: data.name ||
              [data.firstName, data.lastName].filter(Boolean).join(' ') ||
              data.displayName ||
              'مستخدم',
        phone: data.phone || data.phoneNumber || data.verifiedPhone || '',
        email: data.email || '',
        ...data,
      });
    };

    // 1) الرقم المرجعي C10001 / 10001
    const byNumber = await findAccountIdsByNumber(cleanTerm).catch(() => []);
    for (const id of byNumber) {
      const snap = await getDoc(doc(db, 'customers', id)).catch(() => null);
      if (snap?.exists()) addDoc_(snap);
    }

    // 2) الجوال — استعلامات مباشرة: مطابقة كاملة بكل الصيغ + بادئة أثناء الكتابة
    if (looksLikePhone) {
      const full = toPhone966(rawDigits);
      const exactVariants = full.length === 12
        ? [...new Set([full, `0${full.slice(3)}`, `+${full}`, cleanTerm])]
        : [];
      const prefixes = phonePrefixVariants(rawDigits);
      const tasks = [];
      for (const colName of ['customers', 'users']) {
        if (exactVariants.length) {
          for (const field of ['phone', 'phoneNumber', 'verifiedPhone']) {
            tasks.push(getDocs(query(collection(db, colName), where(field, 'in', exactVariants.slice(0, 10)), limit(10))).catch(() => null));
          }
          tasks.push(getDocs(query(collection(db, colName), where('previousPhones', 'array-contains-any', exactVariants.slice(0, 10)), limit(10))).catch(() => null));
        }
        tasks.push(...phoneRangeQueries(colName, 'phone', prefixes));
        if (colName === 'users') tasks.push(...phoneRangeQueries(colName, 'phoneNumber', prefixes));
      }
      const snaps = await Promise.all(tasks);
      snaps.forEach((snap) => snap && snap.forEach(addDoc_));
    }

    // 3) الاسم/الإيميل — مسح محدود (وأيضاً احتياط للأرقام القديمة بصيغ غير متوقعة)
    if (!looksLikePhone || resultsMap.size === 0) {
      const [usersSnap, customersSnap] = await Promise.all([
        getDocs(query(collection(db, 'users'), limit(500))).catch(() => null),
        getDocs(query(collection(db, 'customers'), limit(500))).catch(() => null),
      ]);
      const searchDigits = rawDigits.replace(/^(00966|966|0)/, '');
      const processDoc = (docSnap) => {
        const data = docSnap.data();
        const storedRaw = String(data.phone || data.phoneNumber || data.verifiedPhone || '').replace(/\D/g, '');
        const phoneMatch = searchDigits.length >= 3 && storedRaw.includes(searchDigits);
        const fullName = [data.firstName, data.lastName].filter(Boolean).join(' ').toLowerCase();
        const textMatch = searchLower.length >= 2 && (
          data.name?.toLowerCase().includes(searchLower) ||
          fullName.includes(searchLower) ||
          data.email?.toLowerCase().includes(searchLower) ||
          data.displayName?.toLowerCase().includes(searchLower)
        );
        if (phoneMatch || textMatch) addDoc_(docSnap);
      };
      usersSnap?.forEach(processDoc);
      customersSnap?.forEach(processDoc);
    }

    // الأقرب للرقم المكتوب أولاً
    const users = Array.from(resultsMap.values()).sort((a, b) => {
      const ap = toPhone966(a.phone), bp = toPhone966(b.phone);
      const target = toPhone966(rawDigits);
      const score = (p) => (p === target ? 0 : p.startsWith(target) ? 1 : 2);
      return score(ap) - score(bp);
    });
    return { success: true, users };
  } catch (error) {
    console.error('Search users error:', error);
    throw error;
  }
};

/**
 * البحث عن مزودين بالاسم أو الهاتف
 * @param {string} term - كلمة البحث
 * @returns {Promise<Object>}
 */
export const getProvidersBySearch = async (term) => {
  try {
    const providersRef = collection(db, 'providers');
    const cleanTerm = String(term || '').trim();
    const searchLower = cleanTerm.toLowerCase();
    const rawDigits = cleanTerm.replace(/\D/g, '');
    const searchDigits = toSaudiLocalPhoneDigits(cleanTerm);
    const looksLikePhone = rawDigits.length >= 3 && rawDigits.length >= cleanTerm.replace(/[\s+()-]/g, '').length;

    const map = new Map();
    const add = (docSnap) => {
      const data = docSnap?.data?.();
      if (!data || data.mergedInto) return;
      map.set(docSnap.id, withNormalizedProviderWallet({ ...data, id: docSnap.id }));
    };

    // الرقم المرجعي P10001
    const byNumber = await findAccountIdsByNumber(cleanTerm).catch(() => []);
    for (const id of byNumber) {
      const snap = await getDoc(doc(db, 'providers', id)).catch(() => null);
      if (snap?.exists()) add(snap);
    }

    // الجوال: مطابقة كاملة بكل الصيغ + بادئة أثناء الكتابة (لا يقيده حد الـ100)
    if (looksLikePhone) {
      const tasks = [];
      if (searchDigits.length >= 9) {
        const variants = [...new Set([`966${searchDigits}`, `0${searchDigits}`, `+966${searchDigits}`, searchDigits])];
        tasks.push(getDocs(query(providersRef, where('phone', 'in', variants))).catch(() => null));
        tasks.push(getDocs(query(providersRef, where('previousPhones', 'array-contains-any', variants))).catch(() => null));
      }
      if (searchDigits) {
        for (const prefix of [`966${searchDigits}`, `0${searchDigits}`, `+966${searchDigits}`]) {
          tasks.push(getDocs(query(providersRef, orderBy('phone'), startAt(prefix), endAt(`${prefix}\uf8ff`), limit(10))).catch(() => null));
        }
      }
      const snaps = await Promise.all(tasks);
      snaps.forEach((snap) => snap && snap.forEach(add));
    }

    // الاسم/الإيميل — مسح محدود كما كان
    if (!looksLikePhone || map.size === 0) {
      const querySnapshot = await getDocs(query(providersRef, limit(500)));
      querySnapshot.forEach((docSnap) => {
        const data = docSnap.data();
        if (data?.mergedInto) return;
        const phoneMatch = phonesMatchForSearch(data.phone, cleanTerm);
        const textMatch = searchLower.length >= 2 && (
          data.firstName?.toLowerCase().includes(searchLower) ||
          data.lastName?.toLowerCase().includes(searchLower) ||
          data.name?.toLowerCase().includes(searchLower) ||
          data.shopName?.toLowerCase().includes(searchLower) ||
          data.email?.toLowerCase().includes(searchLower)
        );
        if (phoneMatch || textMatch) add(docSnap);
      });
    }

    const target = `966${searchDigits}`;
    const providers = Array.from(map.values()).sort((a, b) => {
      const score = (p) => {
        const ph = `966${toSaudiLocalPhoneDigits(p.phone)}`;
        return ph === target ? 0 : ph.startsWith(target) ? 1 : 2;
      };
      return score(a) - score(b);
    });
    return { success: true, providers };
  } catch (error) {
    console.error('Search providers error:', error);
    throw error;
  }
};

/**
 * إنشاء طلب يدوي جديد (مع رقم طلب متسلسل موحد)
 * @param {Object} orderData - بيانات الطلب
 * @returns {Promise<Object>}
 */
/**
 * تحرير المزود من حالة الانشغال العالقة (isBusy / activeRequestId)
 */
export const releaseProviderBusy = async (providerId) => {
  if (!providerId?.trim()) throw new Error('معرّف المزود مطلوب');
  const providerRef = doc(db, 'providers', providerId.trim());
  const snap = await getDoc(providerRef);
  if (!snap.exists()) throw new Error('المزود غير موجود');
  const before = snap.data();
  await updateDoc(providerRef, {
    isBusy: false,
    activeRequestId: deleteField(),
    updatedAt: serverTimestamp(),
  });
  return {
    success: true,
    previous: {
      isBusy: before.isBusy,
      activeRequestId: before.activeRequestId || null,
    },
  };
};

/**
 * فحص قبل إرسال طلب تجريبي — نفس شروط performStagedSearch (يمنع timed_out الفوري)
 */
export const validateProviderForTestDispatch = async (providerId, orderPreview) => {
  if (!providerId?.trim()) {
    return { eligible: false, error: 'اختر مزوداً', checks: [] };
  }
  const [providerSnap, settingsSnap] = await Promise.all([
    getDoc(doc(db, 'providers', providerId.trim())),
    getDoc(doc(db, 'settings', 'distribution')),
  ]);
  if (!providerSnap.exists()) {
    return { eligible: false, error: 'المزود غير موجود', checks: [] };
  }

  const mockRequest = {
    status: 'searching',
    serviceId: orderPreview.serviceId,
    serviceName: orderPreview.serviceName,
    serviceCategory: orderPreview.serviceCategory,
    parentServiceId: orderPreview.parentServiceId ?? null,
    coordinates: orderPreview.coordinates,
    rejectedProviders: [],
  };

  const result = evaluateProviderEligibility(
    providerId.trim(),
    { id: providerSnap.id, ...providerSnap.data() },
    mockRequest,
    settingsSnap.exists() ? settingsSnap.data() : {}
  );

  return {
    eligible: result.eligible,
    checks: result.checks,
    metrics: result.metrics,
    error: result.eligible
      ? null
      : result.checks.filter((c) => c.status === 'fail').map((c) => `${c.label}: ${c.detail}`).join(' — '),
  };
};

/**
 * إنشاء طلب اختبار من لوحة التحكم (searching + تشغيل onRequestCreated)
 */
export const createTestDispatchOrder = async (orderData) => {
  const payload = {
    ...orderData,
    status: 'searching',
    providerIdsToNotify: [],
    notifiedProviders: [],
    source: 'admin_test_lab',
  };
  return createManualOrder(payload);
};

/**
 * إلغاء طلب بحث — نفس مسار تطبيق العميل (canceled_by_client) لتشغيل onRequestUpdated وإيقاف الرنين
 */
export const cancelRequestAsCustomer = async (requestId, cancelReason = null) => {
  if (!requestId) throw new Error('معرف الطلب مطلوب');
  const orderRef = doc(db, 'requests', requestId);
  const snap = await getDoc(orderRef);
  if (!snap.exists()) throw new Error('الطلب غير موجود');

  const requestData = snap.data();
  if (requestData.status !== 'searching') {
    throw new Error(`لا يمكن الإلغاء — الحالة: ${requestData.status}`);
  }

  const currentHistory = Array.isArray(requestData.history) ? requestData.history : [];
  const status =
    cancelReason && cancelReason !== 'other'
      ? 'canceled_by_client_with_reason'
      : 'canceled_by_client';

  await updateDoc(orderRef, {
    status,
    cancelReason: cancelReason || 'other',
    cancelledAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    history: [
      ...currentHistory,
      {
        status,
        message: cancelReason ? `تم إلغاء الطلب. السبب: ${cancelReason}` : 'تم إلغاء الطلب',
        timestamp: new Date().toISOString(),
        updatedBy: 'customer',
        cancelReason: cancelReason || null,
      },
    ],
  });

  return { success: true, status };
};

export const createManualOrder = async (orderData) => {
  try {
    const requestsRef = collection(db, 'requests');
    const counterRef = doc(db, 'settings', 'orderNumberCounter');

    const orderNumber = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(counterRef);
      const current = snap.exists() ? (snap.data().lastOrderNumber || 0) : 0;
      // ensure starts from 23234
      const next = (current < 23233) ? 23234 : current + 1;
      transaction.set(counterRef, { lastOrderNumber: next }, { merge: true });
      return next;
    });

    const initialStatus = orderData.status === 'assigned' && orderData.providerId ? 'assigned' : 'searching';
    const newRequest = {
      ...orderData,
      orderNumber,
      status: initialStatus,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      source: orderData.source || 'admin_panel',
      history: [
        {
          status: 'searching',
          timestamp: new Date().toISOString(),
          message: 'تم إنشاء الطلب يدوياً عن طريق الإدارة',
          updatedBy: 'admin'
        },
        ...(Array.isArray(orderData.history) ? orderData.history : []),
      ]
    };

    const docRef = await addDoc(requestsRef, newRequest);
    return { success: true, id: docRef.id };
  } catch (error) {
    console.error('Create manual order error:', error);
    throw error;
  }
};

/**
 * إنشاء طلب يدوي مسند مباشرة لمزود يختاره الأدمن (بلا بحث/رنين).
 * الطلب يُنشأ بحالة assigned، المزود يُشغل (isBusy/activeRequestId)، ويصله إشعار عبر admin_notifications.
 * إشعار العميل يرسله السيرفر في onRequestCreated عند `adminAssigned`.
 */
export const createAdminAssignedOrder = async (orderData, provider) => {
  if (!provider?.id) throw new Error('اختر المزود أولاً');
  const providerRef = doc(db, 'providers', provider.id);
  const providerSnap = await getDoc(providerRef);
  if (!providerSnap.exists()) throw new Error('المزود غير موجود');
  const pData = providerSnap.data() || {};
  const approval = pData.approvalStatus || pData.status;
  if (approval !== 'approved') throw new Error('المزود غير معتمد — لا يمكن إسناد طلب له');
  if (pData.isActive === false) throw new Error('حساب المزود موقوف (isActive=false)');

  const providerName = [pData.firstName, pData.lastName].filter(Boolean).join(' ') || pData.name || provider.name || 'مزود';
  const providerPhone = pData.phone || provider.phone || '';
  const nowIso = new Date().toISOString();

  const result = await createManualOrder({
    ...orderData,
    status: 'assigned',
    providerId: provider.id,
    providerName,
    providerPhone,
    assignedAt: serverTimestamp(),
    adminAssigned: true,
    adminAssignedAt: nowIso,
    notifiedProviders: [provider.id],
    history: [
      {
        status: 'assigned',
        message: `تم إسناد الطلب من الإدارة إلى ${providerName}`,
        timestamp: nowIso,
        updatedBy: 'admin',
        providerId: provider.id,
        providerName,
      },
      {
        status: 'payment_notice',
        message: 'الدفع عند وصول الفزاع إلى موقعك',
        timestamp: nowIso,
        updatedBy: 'system',
      },
    ],
  });

  await updateDoc(providerRef, {
    isBusy: true,
    activeRequestId: result.id,
    updatedAt: serverTimestamp(),
  }).catch((e) => console.warn('set provider busy on admin assign:', e?.message));

  await addDoc(collection(db, 'admin_notifications'), {
    title: 'طلب جديد مُسند إليك من الإدارة',
    message: `${orderData.serviceName || 'خدمة'} — ${orderData.location || ''}`.trim(),
    target: 'provider_direct',
    providerIds: [provider.id],
    providerCities: [],
    providerCityNames: [],
    source: 'admin_assign',
    requestId: result.id,
    screen: 'Orders',
    createdAt: serverTimestamp(),
    type: 'admin_broadcast',
  }).catch((e) => console.warn('admin assign notification failed:', e?.message));

  return { ...result, providerName };
};

/**
 * تحديث تفاصيل طلب موجود
 * @param {string} orderId - معرف الطلب
 * @param {Object} updateData - البيانات المراد تحديثها
 * @returns {Promise<Object>}
 */
const TERMINAL_ORDER_STATUSES = [
  'completed',
  'timed_out',
  'canceled_by_client',
  'canceled_by_client_with_reason',
  'canceled_by_provider',
  'canceled_by_provider_with_reason',
  'canceled_by_admin',
  'escalated_to_city_manager',
];

export const updateOrderDetails = async (orderId, updateData) => {
  try {
    const orderRef = doc(db, 'requests', orderId);

    const {
      previousServiceName,
      previousServicePrice,
      ...fieldsToSave
    } = updateData || {};

    const updatePayload = {
      ...fieldsToSave,
      updatedAt: serverTimestamp(),
    };

    // إضافة سجل للتغيير في history
    const snap = await getDoc(orderRef);
    if (snap.exists()) {
      const currentData = snap.data();
      const history = Array.isArray(currentData.history) ? [...currentData.history] : [];

      const oldName = (previousServiceName ?? currentData.serviceName ?? '').trim();
      const newName = (fieldsToSave.serviceName ?? '').trim();
      const oldPrice = Number(previousServicePrice ?? currentData.servicePrice ?? currentData.price ?? 0);
      const newPrice = Number(fieldsToSave.servicePrice ?? fieldsToSave.price ?? 0);
      const serviceChanged = oldName && newName && (oldName !== newName || oldPrice !== newPrice);

      if (serviceChanged) {
        history.push({
          action: 'admin_service_change',
          status: currentData.status || fieldsToSave.status || null,
          timestamp: new Date().toISOString(),
          message: `تم تعديل الخدمة من «${oldName}» (${oldPrice} ر.س) إلى «${newName}» (${newPrice} ر.س)`,
          updatedBy: 'admin',
          oldService: { name: oldName, price: oldPrice },
          newService: {
            name: newName,
            price: newPrice,
            serviceId: fieldsToSave.serviceId || null,
            serviceCategory: fieldsToSave.serviceCategory || null,
          },
        });
      } else {
        history.push({
          action: 'admin_update',
          timestamp: new Date().toISOString(),
          message: 'تم تحديث تفاصيل الطلب عن طريق الإدارة',
          updatedBy: 'admin',
          changes: fieldsToSave,
        });
      }
      updatePayload.history = history;

      // عند إلغاء/إكمال الطلب من الأدمن أو تعليقه لعدم الدفع — تحرير انشغال المزود
      if (fieldsToSave.status && (TERMINAL_ORDER_STATUSES.includes(fieldsToSave.status) || fieldsToSave.status === 'pending_payment')) {
        const providerId = currentData.providerId;
        if (providerId) {
          await releaseProviderBusy(providerId).catch((e) =>
            console.warn('releaseProviderBusy on admin update:', e?.message)
          );
        }
        const stuckQ = query(
          collection(db, 'providers'),
          where('activeRequestId', '==', orderId)
        );
        const stuckSnap = await getDocs(stuckQ);
        for (const pDoc of stuckSnap.docs) {
          if (pDoc.id !== providerId) {
            await releaseProviderBusy(pDoc.id).catch(() => {});
          }
        }
      }
    }

    await updateDoc(orderRef, updatePayload);
    return { success: true };
  } catch (error) {
    console.error('updateOrderDetails error:', error);
    throw error;
  }
};

/**
 * تحديث متوسط تقييم المزود من مجموعة ratings
 */
const recalculateProviderRatingAverage = async (providerId) => {
  if (!providerId) return;
  const ratingsRef = collection(db, 'ratings');
  const q = query(ratingsRef, where('providerId', '==', providerId));
  const querySnapshot = await getDocs(q);

  let totalRating = 0;
  let count = 0;
  querySnapshot.forEach((snap) => {
    const value = Number(snap.data()?.rating) || 0;
    if (value > 0) {
      totalRating += value;
      count += 1;
    }
  });

  const average = count > 0 ? totalRating / count : 0;
  await updateDoc(doc(db, 'providers', providerId), {
    rating: {
      average: parseFloat(average.toFixed(2)),
      count,
      total: totalRating,
    },
    ratingUpdatedAt: serverTimestamp(),
  });
};

/**
 * تعديل أو إضافة تقييم الطلب من لوحة الإدارة
 * يحدّث الطلب + مستند ratings + متوسط تقييم المزود
 */
export const updateRequestRating = async (requestId, { rating, comment = '' } = {}) => {
  const ratingNum = Math.round(Number(rating));
  if (!requestId) throw new Error('معرّف الطلب مطلوب');
  if (!Number.isFinite(ratingNum) || ratingNum < 1 || ratingNum > 5) {
    throw new Error('التقييم يجب أن يكون بين 1 و 5');
  }

  const requestRef = doc(db, 'requests', requestId);
  const requestSnap = await getDoc(requestRef);
  if (!requestSnap.exists()) {
    throw new Error('الطلب غير موجود');
  }

  const requestData = requestSnap.data();
  const providerId = requestData.providerId || null;
  const customerId = requestData.customerId || requestData.userId || null;
  const commentText = String(comment || '').trim();
  const adminMeta = {
    ratingUpdatedByAdmin: true,
    ratingUpdatedAtByAdmin: serverTimestamp(),
    ratingUpdatedBy: localStorage.getItem('admin_email') || localStorage.getItem('admin_name') || 'admin',
  };

  const history = Array.isArray(requestData.history) ? [...requestData.history] : [];
  history.push({
    action: 'admin_rating_update',
    timestamp: new Date().toISOString(),
    message: `تم تعديل التقييم من الإدارة إلى ${ratingNum}/5`,
    updatedBy: 'admin',
    previousRating: requestData.rating ?? null,
    previousComment: requestData.ratingComment ?? null,
    rating: ratingNum,
    comment: commentText,
  });

  await updateDoc(requestRef, {
    rated: true,
    rating: ratingNum,
    ratingComment: commentText,
    ratedAt: requestData.ratedAt || serverTimestamp(),
    history,
    updatedAt: serverTimestamp(),
    ...adminMeta,
  });

  // مزامنة مجموعة ratings (إن وُجد تقييم سابق يُحدَّث، وإلا يُنشأ)
  const ratingsQ = query(collection(db, 'ratings'), where('requestId', '==', requestId), limit(1));
  const ratingsSnap = await getDocs(ratingsQ);
  if (!ratingsSnap.empty) {
    const ratingDoc = ratingsSnap.docs[0];
    await updateDoc(ratingDoc.ref, {
      rating: ratingNum,
      comment: commentText,
      updatedAt: serverTimestamp(),
      updatedByAdmin: true,
    });
    const existingProviderId = ratingDoc.data()?.providerId || providerId;
    if (existingProviderId) {
      await recalculateProviderRatingAverage(existingProviderId);
    }
  } else if (providerId) {
    await addDoc(collection(db, 'ratings'), {
      requestId,
      customerId,
      providerId,
      rating: ratingNum,
      comment: commentText,
      createdAt: serverTimestamp(),
      createdByAdmin: true,
      updatedAt: serverTimestamp(),
    });
    await recalculateProviderRatingAverage(providerId);
  }

  return { success: true, rating: ratingNum, comment: commentText };
};

const ADMIN_CANCELABLE_STATUSES = [
  'searching',
  'assigned',
  'en_route',
  'arrived',
  'in_progress',
  'pending_client_confirmation',
  'pending_review',
  'pending_payment',
  'pending_legal_docs',
  'completed',
];

const ALREADY_TERMINAL_STATUSES = [
  'canceled_by_client',
  'canceled_by_client_with_reason',
  'canceled_by_provider',
  'canceled_by_provider_with_reason',
  'canceled_by_admin',
  'timed_out',
  'escalated_to_city_manager',
];

/**
 * إلغاء طلب (نشط أو مكتمل) من الإدارة مع سبب إلزامي
 * @param {string} requestId
 * @param {{ reason?: string }} [options]
 */
export const cancelOrderByAdmin = async (requestId, { reason = '' } = {}) => {
  if (!requestId) throw new Error('معرف الطلب مطلوب');

  const cancelReason = String(reason || '').trim();
  if (!cancelReason) throw new Error('سبب الإلغاء مطلوب');

  const requestRef = doc(db, 'requests', requestId);

  const result = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(requestRef);
    if (!snap.exists()) throw new Error('الطلب غير موجود');

    const data = snap.data() || {};
    const currentStatus = data.status;

    if (ALREADY_TERMINAL_STATUSES.includes(currentStatus)) {
      throw new Error('الطلب ملغى أو منتهٍ مسبقاً');
    }
    if (!ADMIN_CANCELABLE_STATUSES.includes(currentStatus)) {
      throw new Error(`لا يمكن إلغاء الطلب في حالة «${currentStatus}»`);
    }

    const isCompleted = currentStatus === 'completed';
    if (isCompleted && data.commissionRefunded === true) {
      throw new Error('تم استرجاع عمولة هذا الطلب مسبقاً');
    }

    const providerId = data.providerId ? String(data.providerId) : '';
    const orderNumber = data.orderNumber ?? null;
    const orderLabel =
      orderNumber != null && orderNumber !== ''
        ? `#${String(orderNumber).padStart(9, '0')}`
        : requestId.slice(-6).toUpperCase();

    const shouldRefund = isCompleted && data.commissionDeducted === true && !!providerId;
    const refundAmount = shouldRefund
      ? Number(data.commission) > 0
        ? Number(data.commission)
        : 5
      : 0;

    let newBalance = null;
    if (shouldRefund && refundAmount > 0) {
      const providerRef = doc(db, 'providers', providerId);
      const providerSnap = await transaction.get(providerRef);
      if (!providerSnap.exists()) {
        throw new Error('المزود غير موجود — تعذر استرجاع العمولة');
      }

      const providerData = providerSnap.data() || {};
      const currentBalance = Number(providerData.wallet?.balance ?? providerData.walletBalance ?? 0) || 0;
      newBalance = currentBalance + refundAmount;

      transaction.update(providerRef, {
        'wallet.balance': newBalance,
        'wallet.lastUpdated': serverTimestamp(),
        walletBalance: deleteField(),
      });

      const transRef = doc(collection(db, 'providers', providerId, 'transactions'));
      transaction.set(transRef, {
        type: 'refund',
        amount: refundAmount,
        balance: newBalance,
        reason: `استرجاع عمولة طلب رقم ${orderLabel}`,
        requestId,
        orderNumber,
        source: 'admin_panel',
        adminAction: 'cancel_completed_order',
        timestamp: serverTimestamp(),
        createdAt: new Date().toISOString(),
      });
    }

    const history = Array.isArray(data.history) ? [...data.history] : [];
    history.push({
      status: 'canceled_by_admin',
      action: isCompleted ? 'admin_cancel_completed' : 'admin_cancel',
      message: isCompleted && shouldRefund
        ? `تم إلغاء الطلب المكتمل من الإدارة واسترجاع ${refundAmount} ر.س للمزود. السبب: ${cancelReason}`
        : `تم إلغاء الطلب من الإدارة. السبب: ${cancelReason}`,
      timestamp: new Date().toISOString(),
      updatedBy: 'admin',
      cancelReason,
      previousStatus: currentStatus,
      refundAmount: shouldRefund ? refundAmount : 0,
      providerId: providerId || null,
    });

    const requestUpdate = {
      status: 'canceled_by_admin',
      cancelReason,
      cancelledBy: 'admin',
      cancelledAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      history,
      providerIdsToNotify: deleteField(),
    };

    if (isCompleted) {
      requestUpdate.adminCancelledCompleted = true;
      if (shouldRefund) {
        requestUpdate.commissionRefunded = true;
        requestUpdate.commissionRefundedAt = serverTimestamp();
        requestUpdate.commissionRefundAmount = refundAmount;
      }
    }

    transaction.update(requestRef, requestUpdate);

    return {
      providerId: providerId || null,
      orderLabel,
      refunded: shouldRefund,
      refundAmount,
      newBalance,
      wasCompleted: isCompleted,
    };
  });

  if (result.providerId) {
    await releaseProviderBusy(result.providerId).catch((e) =>
      console.warn('releaseProviderBusy on admin cancel:', e?.message)
    );
  }

  try {
    const stuckQ = query(collection(db, 'providers'), where('activeRequestId', '==', requestId));
    const stuckSnap = await getDocs(stuckQ);
    for (const pDoc of stuckSnap.docs) {
      if (pDoc.id !== result.providerId) {
        await releaseProviderBusy(pDoc.id).catch(() => {});
      }
    }
  } catch (stuckErr) {
    console.warn('releaseProviderBusy stuck lookup on admin cancel:', stuckErr?.message);
  }

  return { success: true, ...result };
};

/**
 * إلغاء طلب مكتمل من لوحة التحكم — alias لـ cancelOrderByAdmin
 * @param {string} requestId
 * @param {{ reason?: string }} [options]
 */
export const cancelCompletedOrderByAdmin = async (requestId, { reason = '' } = {}) =>
  cancelOrderByAdmin(requestId, { reason });

/**
 * الحصول على سجل محفظة المزود
 * @param {string} providerId - معرف المزود
 * @returns {Promise<Array>}
 */
export const getProviderWalletHistory = async (providerId) => {
  try {
    const transactionsRef = collection(db, 'providers', providerId, 'transactions');
    const q = query(transactionsRef, orderBy('timestamp', 'desc'), limit(100));
    const querySnapshot = await getDocs(q);

    const history = [];
    querySnapshot.forEach((doc) => {
      history.push({ id: doc.id, ...doc.data() });
    });

    return { success: true, history };
  } catch (error) {
    console.error('Get provider wallet history error:', error);
    throw error;
  }
};

/**
 * سجل جلسات دخول المزود (IP، الجهاز، الموقع)
 */
export const getProviderLoginSessions = async (providerId, maxResults = 50) => {
  try {
    const providerSnap = await getDoc(doc(db, 'providers', providerId));
    const storageId = providerSnap.exists()
      ? (providerSnap.data()?.uid || providerSnap.id)
      : providerId;

    const sessionsRef = collection(db, 'providers', storageId, 'loginSessions');
    const q = query(sessionsRef, orderBy('loggedInAt', 'desc'), limit(maxResults));
    const querySnapshot = await getDocs(q);

    const sessions = [];
    querySnapshot.forEach((docSnap) => {
      sessions.push({ id: docSnap.id, ...docSnap.data() });
    });

    return { success: true, sessions };
  } catch (error) {
    console.error('Get provider login sessions error:', error);
    throw error;
  }
};

/**
 * تعديل رصيد محفظة المزود
 * @param {string} providerId - معرف المزود
 * @param {number} amount - المبلغ
 * @param {string} type - نوع الحركة (addition, deduction, compensation)
 * @param {string} reason - السبب
 * @returns {Promise<Object>}
 */
/** رقم مرجعي لعمليات الإدارة — بنفس نمط Track ID البنكي (FZ…) مع A للتمييز */
const generateAdminReferenceNumber = () => {
  const ts = Date.now().toString(36).toUpperCase();
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(3)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  return `FZA${ts}${rnd}`;
};

/** attachment (اختياري): إيصال/مستند مرجعي { url, type, name } يُحفظ مع العملية */
const isWelcomeReason = (reason) => /ترحيب|ابتدائي/.test(String(reason || ''));

/** وصف أول رصيد ترحيبي سابق (تاريخ + المبلغ) أو null */
const findPreviousWelcomeCredit = async (providerId) => {
  const snap = await getDocs(collection(db, 'providers', providerId, 'transactions'));
  const hit = snap.docs
    .map((d) => d.data())
    .find((t) => t?.type === 'initial'
      || (['addition', 'compensation'].includes(t?.type) && isWelcomeReason(t?.reason) && Number(t?.amount) > 0));
  if (!hit) return null;
  const at = hit.timestamp?.toDate?.() || (hit.createdAt ? new Date(hit.createdAt) : null);
  const when = at && !Number.isNaN(at.getTime()) ? at.toLocaleDateString('en-GB') : 'تاريخ غير معروف';
  return `${hit.amount} ر.س بتاريخ ${when}`;
};

export const adjustProviderWallet = async (providerId, amount, type, reason, attachment = null) => {
  try {
    const pricingSnap = await getDoc(doc(db, 'settings', 'distribution'));
    const pricing = normalizePricing(pricingSnap.exists() ? pricingSnap.data()?.pricing : null);

    if (type === 'addition' || type === 'compensation') {
      const validation = validateTopUpAmount(Number(amount), pricing);
      if (!validation.ok) {
        throw new Error(validation.error);
      }
    }

    const providerRef = doc(db, 'providers', providerId);
    let serviceCreditsAdded = 0;
    let unitValue = pricing.providerCommissionPerOrder;
    let walletAfter = null;

    // الرصيد الترحيبي مرة واحدة للمزود: كان يُضاف يدوياً ثم يضيفه التطبيق تلقائياً (أو يُضاف يدوياً
    // مرة ثانية بعد إعادة الاعتماد) — 74 مزوداً حصلوا عليه مرتين أو أكثر
    const isWelcomeCredit = (type === 'addition' || type === 'compensation') && isWelcomeReason(reason);
    if (isWelcomeCredit) {
      const previous = await findPreviousWelcomeCredit(providerId);
      if (previous) {
        throw new Error(`حصل هذا المزود على الرصيد الترحيبي مسبقاً (${previous}). استخدم سبباً آخر إن كانت إضافة مختلفة.`);
      }
    }

    const result = await runTransaction(db, async (transaction) => {
      const providerDoc = await transaction.get(providerRef);
      if (!providerDoc.exists()) {
        throw new Error('المزود غير موجود');
      }

      const providerData = providerDoc.data();
      const wallet = providerData.wallet || {};
      const currentBalance = wallet.balance ?? providerData.walletBalance ?? 0;
      let newBalance = Number(currentBalance) || 0;
      const walletUpdate = {
        'wallet.lastUpdated': serverTimestamp(),
        walletBalance: deleteField(),
      };

      if (isWelcomeCredit) {
        // فحص السجل خارج المعاملة لا يمنع ضغطتين متتاليتين — العلامة داخلها تمنع
        if (providerData.welcomeCreditGrantedAt) {
          throw new Error('حصل هذا المزود على الرصيد الترحيبي مسبقاً.');
        }
        walletUpdate.welcomeCreditGrantedAt = new Date().toISOString();
        // يمنع تطبيق المزود من إضافة رصيد ترحيبي ثانٍ عند فتحه
        walletUpdate.hasReceivedApprovalBonus = true;
      }

      if (type === 'addition' || type === 'compensation') {
        const applied = applyTopUpCredits(
          { ...wallet, balance: Number(currentBalance) || 0 },
          Number(amount),
          pricing
        );
        if (!applied.ok) throw new Error(applied.error);
        serviceCreditsAdded = applied.serviceCreditsAdded;
        unitValue = applied.unitValue;
        newBalance = applied.newBalance;
        walletUpdate['wallet.balance'] = newBalance;
        walletUpdate['wallet.legacyServiceCredits'] = applied.legacyServiceCredits;
        walletUpdate['wallet.serviceCredits'] = applied.serviceCredits;
        walletAfter = {
          balance: newBalance,
          legacyServiceCredits: applied.legacyServiceCredits,
          serviceCredits: applied.serviceCredits,
        };
      } else if (type === 'deduction') {
        const deductAmount = Number(amount);
        if (!Number.isFinite(deductAmount) || deductAmount <= 0) {
          throw new Error('المبلغ يجب أن يكون أكبر من صفر');
        }
        // خصم يدوي → يُنقص عدد الخدمات بقيمتها: القديمة 5 ر.س والجديدة 10 ر.س.
        // كان يُقسم المبلغ على 10 فقط، فتصفير 340 ر.س (20 قديمة + 24 جديدة) أبقى 4 خدمات برصيد صفر.
        const unit = pricing.providerCommissionPerOrder;
        const legacyUnit = pricing.legacyProviderCommissionPerOrder;
        newBalance = Math.max(0, (Number(currentBalance) || 0) - deductAmount);
        walletUpdate['wallet.balance'] = newBalance;

        const shaped = ensureWalletCreditsShape({ ...wallet, balance: Number(currentBalance) || 0 });
        let legacy = shaped.legacyServiceCredits;
        let neu = shaped.serviceCredits;
        let remaining = deductAmount;
        while (remaining >= legacyUnit && legacy > 0) {
          legacy -= 1;
          remaining -= legacyUnit;
        }
        while (remaining >= unit && neu > 0) {
          neu -= 1;
          remaining -= unit;
        }
        // لا تبقى خدمات لا يغطيها الرصيد بعد الخصم. الجديدة (10) مسجّلة بشحن فعلي،
        // أما القديمة (5) فمقدّرة من الرصيد — فهي التي تُسقط أولاً.
        neu = Math.min(neu, Math.floor(newBalance / unit));
        legacy = Math.min(legacy, Math.floor(Math.max(0, newBalance - neu * unit) / legacyUnit));
        walletUpdate['wallet.legacyServiceCredits'] = legacy;
        walletUpdate['wallet.serviceCredits'] = neu;
        walletAfter = { balance: newBalance, legacyServiceCredits: legacy, serviceCredits: neu };
      }

      transaction.update(providerRef, walletUpdate);

      return { newBalance, walletAfter };
    });

    const referenceNumber = generateAdminReferenceNumber();
    const transactionsRef = collection(db, 'providers', providerId, 'transactions');
    const txPayload = {
      type,
      amount: Number(amount),
      balance: result.newBalance,
      reason,
      referenceNumber,
      timestamp: serverTimestamp(),
      createdAt: new Date().toISOString(),
      source: 'admin_panel',
    };
    if (attachment?.url) txPayload.attachment = attachment;
    if (serviceCreditsAdded > 0) {
      txPayload.serviceCreditsAdded = serviceCreditsAdded;
      txPayload.unitValue = unitValue;
    }
    await addDoc(transactionsRef, txPayload);

    // الشحن/التعويض اليدوي يظهر في «عمليات شحن المزودين» بجانب الشحن البنكي بنفس رقم المرجع
    if (type === 'addition' || type === 'compensation') {
      try {
        await setDoc(doc(db, 'wallet_topups', referenceNumber), {
          uid: providerId,
          source: 'admin_panel',
          adjustmentType: type,
          trackId: referenceNumber,
          referenceNumber,
          amount: Number(amount),
          serviceCredits: serviceCreditsAdded || null,
          state: 'PAID',
          reason: reason || null,
          attachment: attachment?.url ? attachment : null,
          adminEmail: localStorage.getItem('admin_email') || auth.currentUser?.email || null,
          createdAt: serverTimestamp(),
          paidAt: serverTimestamp(),
        });
      } catch (mirrorErr) {
        // لا نُفشل العملية — الرصيد أُضيف والمرجع محفوظ في سجل المزود
        console.warn('wallet_topups admin mirror failed:', mirrorErr?.message || mirrorErr);
      }
    }

    return {
      success: true,
      referenceNumber,
      newBalance: result.newBalance,
      serviceCreditsAdded,
      wallet: result.walletAfter || walletAfter,
    };
  } catch (error) {
    console.error('Adjust provider wallet error:', error);
    throw error;
  }
};

const OPEN_BANK_TOPUP_STATES = ['CREATED', 'PENDING_PAYMENT', 'PROCESSING'];

/** عمليات بنك ما زالت مفتوحة لهذا المزود — التعويض يقدر يغلق واحدة منها */
export async function listOpenBankTopups(providerId) {
  const snap = await getDocs(query(
    collection(db, 'wallet_topups'),
    where('uid', '==', providerId),
    limit(40),
  ));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((row) => row.source !== 'admin_panel'
      && row.gateway === 'alrajhi'
      && OPEN_BANK_TOPUP_STATES.includes(String(row.state || '')))
    .sort((a, b) => providerTimeMs(b.createdAt) - providerTimeMs(a.createdAt));
}

/** يضيف الرصيد ويغلق عملية البنك في السيرفر حتى لا تُشحن تلقائياً مرة ثانية */
export async function compensateStuckBankTopup({ providerId, topupId, amount, reason, attachment = null }) {
  const fn = httpsCallable(functions, 'adminCompensateStuckTopup');
  const res = await fn({
    providerId,
    topupId,
    amount: Number(amount),
    reason,
    attachment,
  });
  return res.data || { success: false };
}

/**
 * الحصول على إحصائيات طلبات المزود
 * @param {string} providerId - معرف المزود
 * @returns {Promise<Object>}
 */
export { resolveProviderOrderOutcome };

/** طلب وصل المزود فرفضه ولم يُسند إليه — حالته العامة (مثل «انتهت المهلة») لا تخصّه */
export const didProviderRejectOrder = (order, providerId) => {
  const pid = String(providerId || '');
  if (!pid || String(order?.providerId || '') === pid) return false;
  const history = Array.isArray(order?.history) ? order.history : [];
  return history.some((h) => String(h?.providerId || '') === pid && h?.action === 'provider_rejection') ||
    (Array.isArray(order?.rejectedProviders) && order.rejectedProviders.map(String).includes(pid));
};

export const PROVIDER_OUTCOME_LABELS = {
  completed: 'مكتمل',
  active: 'نشط',
  provider_cancelled: 'إلغاء/اعتذار من المزود',
  client_cancelled: 'إلغاء من العميل',
  other_cancelled: 'ملغي (إدارة / انتهاء الوقت)',
  other: 'أخرى',
};

export const isCancelledOutcome = (outcome) =>
  outcome === 'provider_cancelled' || outcome === 'client_cancelled' || outcome === 'other_cancelled';

/**
 * كل الطلبات التي تعامل معها المزود — الحالية (providerId) والتي اعتذر عنها
 * (providerId يُمسح عند الاعتذار ويبقى في previousProviderId / cancelledBy).
 * مصدر واحد لصفحتي «المزودون» و«الطلبات» حتى تتطابق الأرقام.
 */
export const getProviderOrderStats = async (providerId, extraOrders = []) => {
  try {
    const allOrders = new Map();
    const add = (id, data) => { if (!allOrders.has(id)) allOrders.set(id, { id, ...data }); };

    const queries = [
      ['requests', 'providerId'],
      ['requests', 'previousProviderId'],
      ['requests', 'cancelledBy'],
      ['orders', 'providerId'],
    ];
    await Promise.all(queries.map(async ([col, field]) => {
      try {
        const snap = await getDocs(query(collection(db, col), where(field, '==', providerId)));
        snap.forEach((d) => add(d.id, d.data()));
      } catch (e) { console.warn(`${col}.${field} query:`, e.message); }
    }));
    (extraOrders || []).forEach((o) => { if (o?.id) add(o.id, o); });

    const counts = { completed: 0, active: 0, provider_cancelled: 0, client_cancelled: 0, other_cancelled: 0, other: 0 };
    const orders = [];

    allOrders.forEach((data) => {
      const providerOutcome = resolveProviderOrderOutcome(data, providerId);
      counts[providerOutcome] = (counts[providerOutcome] || 0) + 1;
      orders.push({ ...data, providerOutcome });
    });
    const completed = counts.completed;
    const active = counts.active;
    const cancelled = counts.provider_cancelled + counts.client_cancelled + counts.other_cancelled;

    orders.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0;
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0;
      return tB - tA;
    });

    return {
      success: true,
      completed,
      cancelled,
      active,
      providerCancelled: counts.provider_cancelled,
      clientCancelled: counts.client_cancelled,
      otherCancelled: counts.other_cancelled,
      total: orders.length,
      orders,
    };
  } catch (error) {
    console.error('Get provider order stats error:', error);
    throw error;
  }
};

/**
 * عدد مرات إلغاء/اعتذار كل مزود خلال آخر N يوم — لكشف من يلغي كثيراً
 * (البعض يلغي بعد الاتفاق مع العميل خارج التطبيق حتى لا تُخصم العمولة).
 * يُحسب من history لأن الطلب يعود للبحث بعد إلغاء المزود.
 * @returns {Promise<Record<string, { count: number, requestIds: string[] }>>}
 */
/** طلبات أُنشئت بين وقتين (ms) — لتقرير ترقيات/تعديلات الخدمة من المزودين */
export const getRequestsCreatedBetween = async (fromMs, toMs = Date.now()) => {
  const snap = await getDocs(query(
    collection(db, 'requests'),
    where('createdAt', '>=', Timestamp.fromMillis(fromMs)),
    where('createdAt', '<=', Timestamp.fromMillis(toMs))
  ));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
};

/** لقطة حالة المزودين وقت البحث + سجل الحلقات — لتشخيص طلب واحد */
export const getRequestDispatchDetails = async (requestId) => {
  const [auditSnap, stagesSnap] = await Promise.all([
    getDoc(doc(db, 'dispatch_audits', requestId)),
    getDocs(collection(db, 'requests', requestId, 'dispatch_log')),
  ]);
  return {
    audit: auditSnap.exists() ? auditSnap.data() : null,
    stages: stagesSnap.docs.map((d) => d.data()).sort((a, b) => (a.stage || 0) - (b.stage || 0)),
  };
};

export const getDispatchAuditsSince = async (fromMs) => {
  const snap = await getDocs(query(
    collection(db, 'dispatch_audits'),
    where('recordedAt', '>=', Timestamp.fromMillis(fromMs))
  ));
  return new Map(snap.docs.map((d) => [d.id, d.data()]));
};

/** المسؤول عن الإلغاء تحدده الإدارة — منفصل عمّن ضغط الإلغاء، ولا يغيّر حالة الطلب */
export const setCancelResponsibility = async (requestId, { party, note = '' }) => {
  const cancelResponsibility = {
    party,
    note: String(note).trim(),
    byEmail: auth.currentUser?.email || null,
    at: new Date().toISOString(),
  };
  await updateDoc(doc(db, 'requests', requestId), { cancelResponsibility });
  return cancelResponsibility;
};

export const getProviderCancellationCounts = async (days = 7) => {
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  // الإلغاء يحدث عادة خلال ساعات من الإنشاء — يوم إضافي هامش أمان
  const createdFrom = Timestamp.fromMillis(cutoffMs - 24 * 60 * 60 * 1000);
  const snap = await getDocs(query(collection(db, 'requests'), where('createdAt', '>=', createdFrom)));

  const toMs = (v) => {
    if (!v) return 0;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : 0;
  };

  const result = {};
  // events: تفاصيل كل إلغاء (للمتابعة)، lastCancelAt: آخر إلغاء — للترتيب «الأحدث»
  const add = (pid, requestId, atMs = 0, reason = null, orderNumber = null) => {
    if (!pid) return;
    const key = String(pid);
    if (!result[key]) result[key] = { count: 0, requestIds: [], events: [], lastCancelAt: 0 };
    if (result[key].requestIds.includes(requestId)) return;
    result[key].count += 1;
    result[key].requestIds.push(requestId);
    result[key].events.push({ requestId, at: atMs, reason, orderNumber });
    if (atMs > result[key].lastCancelAt) result[key].lastCancelAt = atMs;
  };

  snap.forEach((d) => {
    const data = d.data() || {};
    const history = Array.isArray(data.history) ? data.history : [];
    let found = false;
    history.forEach((h) => {
      const isProviderCancel =
        h?.action === 'provider_cancellation' ||
        h?.status === 'canceled_by_provider' ||
        h?.status === 'canceled_by_provider_with_reason';
      if (!isProviderCancel || !h?.providerId) return;
      if (toMs(h.timestamp) && toMs(h.timestamp) < cutoffMs) return;
      add(h.providerId, d.id, toMs(h.timestamp), h.cancelReason || null, data.orderNumber ?? null);
      found = true;
    });
    // احتياط لطلبات بلا سجل: الحالة الحالية إلغاء من المزود
    if (!found && (data.status === 'canceled_by_provider' || data.status === 'canceled_by_provider_with_reason')) {
      const at = toMs(data.cancelledAt) || toMs(data.updatedAt);
      if (!at || at >= cutoffMs) {
        add(data.cancelledBy || data.providerId, d.id, at, data.cancelReason || null, data.orderNumber ?? null);
      }
    }
  });

  return result;
};

// مراحل يكتبها المزود بنفسه من التطبيق — وجودها يثبت تنفيذاً فعلياً وليس إغلاقاً إدارياً
const PROVIDER_WORK_STATUSES = new Set([
  'en_route',
  'arrived',
  'in_progress',
  'pending_client_confirmation',
]);

// طوابع زمنية لا تُكتب إلا من تطبيق المزود عند تنفيذ المراحل
const PROVIDER_WORK_TIMESTAMPS = [
  'enRouteAt',
  'arrivedAt',
  'startedAt',
  'providerCompletedAt',
  'pending_client_confirmation_at',
];

/**
 * هل مرّ الطلب فعلياً بمراحل تنفيذ المزود؟
 * يستبعد الطلبات التي وُضعت حالتها "مكتمل" مباشرة من اللوحة أو أُنشئت للتجربة.
 */
function hasProviderExecutionEvidence(data) {
  if (PROVIDER_WORK_TIMESTAMPS.some((field) => data?.[field])) return true;

  const history = Array.isArray(data?.history) ? data.history : [];
  return history.some((entry) => {
    if (PROVIDER_WORK_STATUSES.has(entry?.status)) return true;
    // مسار فتح السيارة ينتقل إلى completed مباشرة لكن بتوقيع المزود
    return entry?.status === 'completed' && entry?.updatedBy === 'provider';
  });
}

/**
 * عدد الطلبات المنفّذة فعلياً لكل مزود
 * لا يُحتسب الطلب إلا إذا كان مكتملاً ومرّ بمراحل تنفيذ المزود من التطبيق.
 * @returns {Promise<{ success: boolean, providerIds: string[], counts: Record<string, number> }>}
 */
const COMPLETED_ORDERS_CACHE_MS = 5 * 60 * 1000;
let completedOrdersInFlight = null;

// كل الطلبات المكتملة (~4MB) — تُشارَك بين المزودين/الطلبات/الرئيسية بدل تنزيلها في كل صفحة
export const getProviderIdsWithCompletedOrders = async ({ force = false } = {}) => {
  const cacheKey = 'getProviderIdsWithCompletedOrders';
  if (!force) {
    const cached = getCached(cacheKey, COMPLETED_ORDERS_CACHE_MS);
    if (cached) return cached;
    if (completedOrdersInFlight) return completedOrdersInFlight;
  }
  completedOrdersInFlight = loadProviderIdsWithCompletedOrders()
    .then((result) => setCached(cacheKey, result))
    .finally(() => { completedOrdersInFlight = null; });
  return completedOrdersInFlight;
};

const loadProviderIdsWithCompletedOrders = async () => {
  try {
    const seenRequestIds = new Set();
    const counts = {};
    // للرئيسية: إجماليات كل المكتملة + من أكمل طلباً (بدون شرط إثبات التنفيذ)
    const completedTotals = { count: 0, revenue: 0, commission: 0 };
    const anyCompletedProviderIds = new Set();

    const collectFromSnap = (snap) => {
      snap.forEach((d) => {
        if (seenRequestIds.has(d.id)) return;
        seenRequestIds.add(d.id);

        const data = d.data() || {};
        completedTotals.count += 1;
        completedTotals.revenue += Number(data.price) || Number(data.servicePrice) || 0;
        completedTotals.commission += Number(data.commission) || 0;
        const providerId = data.providerId ? String(data.providerId) : '';
        if (!providerId) return;
        anyCompletedProviderIds.add(providerId);
        if (!hasProviderExecutionEvidence(data)) return;

        counts[providerId] = (counts[providerId] || 0) + 1;
      });
    };

    try {
      const requestsSnap = await getDocs(
        query(collection(db, 'requests'), where('status', '==', 'completed'))
      );
      collectFromSnap(requestsSnap);
    } catch (e) {
      console.warn('completed requests query:', e.message);
    }

    try {
      const ordersSnap = await getDocs(
        query(collection(db, 'orders'), where('status', '==', 'completed'))
      );
      collectFromSnap(ordersSnap);
    } catch (e) {
      console.warn('completed orders query:', e.message);
    }

    return {
      success: true,
      providerIds: Object.keys(counts),
      counts,
      completedTotals,
      anyCompletedProviderIds: Array.from(anyCompletedProviderIds),
    };
  } catch (error) {
    console.error('Get providers with completed orders error:', error);
    throw error;
  }
};

/**
 * تبديل حالة VIP للمزود
 * @param {string} providerId - معرف المزود
 * @param {boolean} isVIP - الحالة الجديدة
 * @returns {Promise<Object>}
 */
export const toggleProviderVIP = async (providerId, isVIP) => {
  try {
    const providerRef = doc(db, 'providers', providerId);
    await updateDoc(providerRef, {
      isVIP: isVIP,
      updatedAt: serverTimestamp()
    });
    return { success: true };
  } catch (error) {
    console.error('Toggle provider VIP error:', error);
    throw error;
  }
};

// ——— البانر (شاشة الرئيسية بتطبيق العميل) ———
const BANNERS_COLLECTION = 'banners';
const BANNERS_CONFIG_DOC = 'settings/homeBannersConfig';

export const getBanners = async () => {
  try {
    const q = query(
      collection(db, BANNERS_COLLECTION),
      orderBy('order', 'asc')
    );
    const snapshot = await getDocs(q);
    return snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (error) {
    console.error('getBanners error:', error);
    throw error;
  }
};

export const addBanner = async (data) => {
  try {
    const bannersRef = collection(db, BANNERS_COLLECTION);
    const snapshot = await getDocs(query(bannersRef, orderBy('order', 'desc'), limit(1)));
    const nextOrder = snapshot.empty ? 0 : (snapshot.docs[0].data().order ?? -1) + 1;
    const docRef = await addDoc(bannersRef, {
      imageUrl: data.imageUrl || '',
      linkType: data.linkType || 'none',
      linkValue: data.linkValue || '',
      title: data.title || '',
      subtitle: data.subtitle || '',
      order: nextOrder,
      active: data.active !== false,
      createdAt: serverTimestamp(),
    });
    return { success: true, id: docRef.id };
  } catch (error) {
    console.error('addBanner error:', error);
    throw error;
  }
};

export const updateBanner = async (id, data) => {
  try {
    const bannerRef = doc(db, BANNERS_COLLECTION, id);
    const updateData = {};
    if (data.imageUrl !== undefined) updateData.imageUrl = data.imageUrl;
    if (data.linkType !== undefined) updateData.linkType = data.linkType;
    if (data.linkValue !== undefined) updateData.linkValue = data.linkValue;
    if (data.title !== undefined) updateData.title = data.title;
    if (data.subtitle !== undefined) updateData.subtitle = data.subtitle;
    if (data.order !== undefined) updateData.order = data.order;
    if (data.active !== undefined) updateData.active = data.active;
    if (Object.keys(updateData).length) {
      await updateDoc(bannerRef, updateData);
    }
    return { success: true };
  } catch (error) {
    console.error('updateBanner error:', error);
    throw error;
  }
};

export const deleteBanner = async (id) => {
  try {
    await deleteDoc(doc(db, BANNERS_COLLECTION, id));
    return { success: true };
  } catch (error) {
    console.error('deleteBanner error:', error);
    throw error;
  }
};

export const getBannersConfig = async () => {
  try {
    const configRef = doc(db, 'settings', 'homeBannersConfig');
    const snap = await getDoc(configRef);
    if (!snap.exists()) return { autoPlaySeconds: 5 };
    return { ...snap.data(), autoPlaySeconds: snap.data().autoPlaySeconds ?? 5 };
  } catch (error) {
    console.error('getBannersConfig error:', error);
    return { autoPlaySeconds: 5 };
  }
};

export const updateBannersConfig = async (data) => {
  try {
    const [coll, docId] = BANNERS_CONFIG_DOC.split('/');
    const configRef = doc(db, coll, docId);
    await setDoc(configRef, { ...data, updatedAt: serverTimestamp() }, { merge: true });
    return { success: true };
  } catch (error) {
    console.error('updateBannersConfig error:', error);
    throw error;
  }
};

// طلبات تعديل بيانات المزودين (المعتمدين)
const PROVIDER_PROFILE_CHANGE_REQUESTS = 'providerProfileChangeRequests';

export const getProviderProfileChangeRequests = async (statusFilter = 'all') => {
  try {
    const ref = collection(db, PROVIDER_PROFILE_CHANGE_REQUESTS);
    const q = query(ref, orderBy('requestedAt', 'desc'));
    const snapshot = await getDocs(q);
    const list = [];
    snapshot.forEach((d) => list.push({ id: d.id, ...d.data() }));
    if (statusFilter !== 'all') {
      return list.filter((r) => r.status === statusFilter);
    }
    return list;
  } catch (error) {
    console.error('getProviderProfileChangeRequests error:', error);
    throw error;
  }
};

export const approveProviderProfileChange = async (requestId) => {
  try {
    const requestRef = doc(db, PROVIDER_PROFILE_CHANGE_REQUESTS, requestId);
    const requestSnap = await getDoc(requestRef);
    if (!requestSnap.exists()) throw new Error('طلب غير موجود');
    const data = requestSnap.data();
    if (data.status !== 'pending') throw new Error('تمت معالجة هذا الطلب مسبقاً');

    const providerRef = doc(db, 'providers', data.providerId);
    const providerSnap = await getDoc(providerRef);
    const requested = data.requestedChanges || {};
    const updates = {
      firstName: requested.firstName,
      lastName: requested.lastName,
      phone: requested.phone,
      email: requested.email ?? null,
      nationality: requested.nationality,
      city: requested.city ?? '',
      fullName: [requested.firstName, requested.lastName].filter(Boolean).join(' ').trim() || data.providerName,
      updatedAt: serverTimestamp(),
    };
    await updateDoc(providerRef, updates);
    await recordAccountChange({
      kind: 'providers',
      accountId: data.providerId,
      before: providerSnap.exists() ? providerSnap.data() : (data.currentData || {}),
      updates,
      source: 'profile_change_request',
      note: requestId,
    });
    await updateDoc(requestRef, {
      status: 'approved',
      reviewedAt: serverTimestamp(),
    });

    // إرسال إشعار خارجي للمزود بعد الموافقة
    const pushToken = providerSnap?.data()?.pushToken;
    if (pushToken) {
      try {
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            to: pushToken,
            sound: 'default',
            title: 'تم اعتماد طلب تعديل بياناتك',
            body: 'تمت الموافقة من الإدارة وسيتم تطبيق التعديل على حسابك الآن.',
            data: {
              type: 'profile_change_approved',
              requestId,
              nationality: requested.nationality,
              city: requested.city ?? '',
            },
            priority: 'high',
            ttl: 3600,
            channelId: 'incoming_requests_v2',
            android: {
              priority: 'max',
              sound: 'default',
              channelId: 'incoming_requests_v2',
            },
            _displayInForeground: true,
          }),
        });
      } catch (e) {
        console.warn('Failed to send expo push after approval:', e?.message || e);
      }
    }

    return { success: true };
  } catch (error) {
    console.error('approveProviderProfileChange error:', error);
    throw error;
  }
};

export const rejectProviderProfileChange = async (requestId) => {
  try {
    const requestRef = doc(db, PROVIDER_PROFILE_CHANGE_REQUESTS, requestId);
    const requestSnap = await getDoc(requestRef);
    if (!requestSnap.exists()) throw new Error('طلب غير موجود');
    const data = requestSnap.data();
    if (data.status !== 'pending') throw new Error('تمت معالجة هذا الطلب مسبقاً');
    await updateDoc(requestRef, {
      status: 'rejected',
      reviewedAt: serverTimestamp(),
    });
    return { success: true };
  } catch (error) {
    console.error('rejectProviderProfileChange error:', error);
    throw error;
  }
};

// ─── حظر الأرقام (عميل / مزود) — يمنع OTP لأي تسجيل أو دخول ─────────────────

export const normalizeBanPhone966 = (phone) => {
  const clean = String(phone || '').replace(/[^0-9]/g, '');
  if (!clean) return '';
  if (clean.startsWith('966')) return clean;
  if (clean.startsWith('05') && clean.length === 10) return `966${clean.slice(1)}`;
  if (clean.startsWith('5') && clean.length === 9) return `966${clean}`;
  if (clean.startsWith('0') && clean.length === 10) return `966${clean.slice(1)}`;
  return clean;
};

const formatBanPhoneDisplay = (phone966) => {
  const clean = String(phone966 || '').replace(/[^0-9]/g, '');
  if (clean.startsWith('966') && clean.length >= 12) return `0${clean.slice(3)}`;
  return clean || phone966;
};

/**
 * جلب كل الأرقام المحظورة
 */
export const getBlockedPhones = async () => {
  try {
    const snap = await getDocs(collection(db, 'blocked_phones'));
    const list = [];
    snap.forEach((d) => {
      list.push({ id: d.id, ...d.data() });
    });
    list.sort((a, b) => {
      const ta = a.createdAt?.toMillis?.() || (a.createdAt ? new Date(a.createdAt).getTime() : 0);
      const tb = b.createdAt?.toMillis?.() || (b.createdAt ? new Date(b.createdAt).getTime() : 0);
      return tb - ta;
    });
    return { success: true, blocks: list };
  } catch (error) {
    console.error('getBlockedPhones error:', error);
    return { success: false, error: error.message, blocks: [] };
  }
};

/**
 * التحقق إن الرقم محظور
 */
export const isPhoneBlocked = async (phone) => {
  const key = normalizeBanPhone966(phone);
  if (!key) return false;
  const snap = await getDoc(doc(db, 'blocked_phones', key));
  return snap.exists();
};

/** مستند الحظر (السبب، من حظر، متى) أو null — لعرض السبب لاحقاً في تفاصيل المزود */
export const getPhoneBlock = async (phone) => {
  const key = normalizeBanPhone966(phone);
  if (!key) return null;
  const snap = await getDoc(doc(db, 'blocked_phones', key));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
};

/**
 * حظر رقم — يمنع التسجيل/الدخول من تطبيق العميل والمزود
 * @param {{ phone, reason?, accountKind?, relatedUserId?, relatedUserName?, bannedBy?, bannedByName? }} payload
 */
export const banPhoneNumber = async (payload = {}) => {
  const phone = normalizeBanPhone966(payload.phone);
  if (!phone || phone.length < 12) {
    throw new Error('رقم الجوال غير صالح');
  }

  const existing = await getDoc(doc(db, 'blocked_phones', phone));
  if (existing.exists()) {
    throw new Error('هذا الرقم محظور مسبقاً');
  }

  const nowIso = new Date().toISOString();
  const banDoc = {
    phone,
    phoneDisplay: formatBanPhoneDisplay(phone),
    reason: String(payload.reason || '').trim() || null,
    accountKind: payload.accountKind === 'provider' || payload.accountKind === 'customer'
      ? payload.accountKind
      : 'all',
    relatedUserId: payload.relatedUserId || null,
    relatedUserName: payload.relatedUserName || null,
    bannedBy: payload.bannedBy || null,
    bannedByName: payload.bannedByName || null,
    createdAt: serverTimestamp(),
    createdAtIso: nowIso,
    updatedAt: serverTimestamp(),
  };

  await setDoc(doc(db, 'blocked_phones', phone), banDoc);

  // تعليم الحساب المرتبط (إن وُجد) دون حذفه
  const markBanned = async (collectionName, userId) => {
    if (!userId) return;
    try {
      await updateDoc(doc(db, collectionName, userId), {
        isBanned: true,
        bannedAt: nowIso,
        bannedReason: banDoc.reason,
        ...(collectionName === 'providers'
          ? { isOnline: false, isActive: false }
          : {}),
        updatedAt: nowIso,
      });
    } catch (e) {
      console.warn(`banPhoneNumber: mark ${collectionName}`, e?.message);
    }
  };

  if (payload.relatedUserId && payload.accountKind === 'provider') {
    await markBanned('providers', payload.relatedUserId);
  } else if (payload.relatedUserId && payload.accountKind === 'customer') {
    await markBanned('customers', payload.relatedUserId);
  } else {
    // ابحث عن أي حساب بنفس الرقم وعلّمه
    const variants = [phone];
    if (phone.startsWith('966')) {
      variants.push(`0${phone.slice(3)}`, phone.slice(3));
    }
    for (const col of ['providers', 'customers']) {
      for (const v of variants) {
        try {
          const q = query(collection(db, col), where('phone', '==', v), limit(3));
          const snap = await getDocs(q);
          for (const d of snap.docs) {
            await markBanned(col, d.id);
          }
        } catch (_) { /* ignore */ }
      }
    }
  }

  return { success: true, phone, id: phone };
};

/**
 * إلغاء حظر رقم
 */
export const unbanPhoneNumber = async (phoneOrId) => {
  const phone = normalizeBanPhone966(phoneOrId);
  if (!phone) throw new Error('رقم غير صالح');

  const banRef = doc(db, 'blocked_phones', phone);
  const banSnap = await getDoc(banRef);
  if (!banSnap.exists()) {
    throw new Error('الرقم غير موجود في قائمة الحظر');
  }
  const banData = banSnap.data() || {};
  await deleteDoc(banRef);

  const nowIso = new Date().toISOString();
  const clearBan = async (collectionName, userId) => {
    if (!userId) return;
    try {
      await updateDoc(doc(db, collectionName, userId), {
        isBanned: false,
        bannedAt: deleteField(),
        bannedReason: deleteField(),
        ...(collectionName === 'providers' ? { isActive: true } : {}),
        updatedAt: nowIso,
      });
    } catch (e) {
      console.warn(`unbanPhoneNumber: clear ${collectionName}`, e?.message);
    }
  };

  if (banData.relatedUserId && banData.accountKind === 'provider') {
    await clearBan('providers', banData.relatedUserId);
  } else if (banData.relatedUserId && banData.accountKind === 'customer') {
    await clearBan('customers', banData.relatedUserId);
  } else {
    const variants = [phone];
    if (phone.startsWith('966')) {
      variants.push(`0${phone.slice(3)}`, phone.slice(3));
    }
    for (const col of ['providers', 'customers']) {
      for (const v of variants) {
        try {
          const q = query(collection(db, col), where('phone', '==', v), limit(3));
          const snap = await getDocs(q);
          for (const d of snap.docs) {
            await clearBan(col, d.id);
          }
        } catch (_) { /* ignore */ }
      }
    }
  }

  return { success: true, phone };
};

/**
 * أداء كل مزود خلال آخر N يوماً — لترتيبات «أفضل/أسوأ 20» في صفحة المزودين.
 * - completed: مكتمل بمراحل تنفيذ فعلية من التطبيق (نفس شرط «الأكثر تنفيذاً»)
 * - providerCancels: إلغاء من المزود (من history)
 * - customerCancels: إلغاء العميل بعد تعيين المزود (لا يُحسب إلغاء أثناء البحث)
 * - ratingSum/ratingCount: تقييمات العملاء المنشأة خلال الفترة
 * @returns {Promise<Record<string, { completed, providerCancels, customerCancels, ratingSum, ratingCount }>>}
 */
export const getProviderPerformanceSince = async (days = 30) => {
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const cutoff = Timestamp.fromMillis(cutoffMs);
  const [reqSnap, ratingSnap] = await Promise.all([
    getDocs(query(collection(db, 'requests'), where('createdAt', '>=', cutoff))),
    getDocs(query(collection(db, 'ratings'), where('createdAt', '>=', cutoff))),
  ]);

  const stats = {};
  const entry = (pid) => {
    const key = String(pid);
    if (!stats[key]) {
      stats[key] = { completed: 0, providerCancels: 0, customerCancels: 0, ratingSum: 0, ratingCount: 0 };
    }
    return stats[key];
  };

  reqSnap.forEach((d) => {
    const data = d.data() || {};
    const history = Array.isArray(data.history) ? data.history : [];
    const providerCancelers = new Set();
    let lastAssigned = null;

    history.forEach((h) => {
      if (h?.status === 'assigned' && h?.providerId) lastAssigned = h.providerId;
      const isProviderCancel =
        h?.action === 'provider_cancellation' ||
        h?.status === 'canceled_by_provider' ||
        h?.status === 'canceled_by_provider_with_reason';
      if (isProviderCancel && h?.providerId) providerCancelers.add(String(h.providerId));
      // ألغى المزود فعاد الطلب للبحث — إلغاء العميل بعدها لا يُحسب عليه
      if (isProviderCancel) lastAssigned = null;
    });
    if (providerCancelers.size === 0
      && (data.status === 'canceled_by_provider' || data.status === 'canceled_by_provider_with_reason')) {
      const pid = data.cancelledBy || data.providerId;
      if (pid) providerCancelers.add(String(pid));
    }
    providerCancelers.forEach((pid) => { entry(pid).providerCancels += 1; });

    if (data.status === 'completed' && data.providerId && hasProviderExecutionEvidence(data)) {
      entry(data.providerId).completed += 1;
    }
    if (data.status === 'canceled_by_client' || data.status === 'canceled_by_client_with_reason') {
      // السجل أدق من providerId (قد يبقى اسم مزود ألغى سابقاً)
      const pid = history.length > 0 ? lastAssigned : data.providerId;
      if (pid) entry(pid).customerCancels += 1;
    }
  });

  ratingSnap.forEach((d) => {
    const r = d.data() || {};
    const value = Number(r.rating);
    if (!r.providerId || !Number.isFinite(value) || value <= 0) return;
    const e = entry(r.providerId);
    e.ratingSum += value;
    e.ratingCount += 1;
  });

  return stats;
};

/** إخراج كل الأجهزة من حساب مزود (functions: adminRevokeProviderDevices) */
export const revokeProviderDevices = async (providerId) => {
  const res = await httpsCallable(functions, 'adminRevokeProviderDevices')({ providerId });
  return res.data;
};
