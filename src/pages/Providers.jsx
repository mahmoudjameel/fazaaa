import { ExportButtons } from '../components/ExportButtons';
import { formatPhoneForExport } from '../utils/exportTable';
import { providerCityName } from '../utils/cityLabel';
import React, { useEffect, useRef, useState } from 'react';
import {
  Search, CheckCircle, XCircle, Clock, Eye, Phone, Mail, Star, Power,
  UserCheck, Users, Plus, Edit2, Trash2, Tag, X, FileText, Copy, ShieldBan, ShieldOff, ShieldCheck, Loader2,
  MapPin, Globe, Smartphone, RefreshCw, ExternalLink, Navigation, ShieldAlert, MessageCircle, PauseCircle, LogOut,
} from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  getAllProviders,
  findProvidersByPhone,
  getProviderById,
  updateProvider,
  updateProviderStatus,
  suspendProvider,
  liftProviderSuspension,
  revokeProviderDevices,
  getAllProviderGroups,
  createProviderGroup,
  updateProviderGroup,
  deleteProviderGroup,
  assignProvidersToGroup,
  removeProviderFromGroup,
  updateProviderServiceStatus,
  approveProviderWithAllServices,
  removeProviderService,
  removeProviderDocument,
  setProviderVerified,
  addProviderVerificationFile,
  removeProviderVerificationFile,
  getProviderVerificationFiles,
  MAX_VERIFICATION_FILES,
  addOrUpdateProviderDocument,
  getProviderOrderStats,
  PROVIDER_OUTCOME_LABELS,
  didProviderRejectOrder,
  getProviderCancellationCounts,
  getProviderPerformanceSince,
  getProviderIdsWithCompletedOrders,
  toggleProviderVIP,
  getProviderWalletHistory,
  getProviderLoginSessions,
  adjustProviderWallet,
  listOpenBankTopups,
  compensateStuckBankTopup,
  repairDuplicateProviders,
  repairApprovedProvidersPendingServices,
  permanentlyDeleteProvider,
  getProviderBlocks,
  unblockProviderForCustomer,
  BLOCK_REASON_LABELS,
  banPhoneNumber,
  unbanPhoneNumber,
  isPhoneBlocked,
  getPhoneBlock,
  phonesMatchForSearch,
} from '../services/adminService';
import ProviderProfileRequests from './ProviderProfileRequests';
import {
  resolveProfileDocuments,
  listDocumentsForDisplay,
  getDocumentLabel,
} from '../utils/documentUtils';
import { doc, updateDoc, collection, getDocs, getDoc, onSnapshot } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { db, storage } from '../services/firebase';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import {
  resolveProviderWalletBalance,
  withNormalizedProviderWallet,
  isLowWalletBalance,
  countProviderRemainingServices,
  LOW_BALANCE_SERVICE_THRESHOLD,
  LOW_BALANCE_LABEL,
} from '../utils/providerWallet';
import { hasLocationTrackingIssue, inferLocationTrackingIssue, FRESH_MS, OK_MS } from '../utils/providerLocation';
import { PhoneWithActions } from '../components/PhoneWithActions';
import { normalizePricing, validateTopUpAmount, DEFAULT_PRICING, resolveNextDeductionAmount } from '../utils/providerPricing';
import SAUDI_CITIES_RAW from '../services/cities.json';
import { matchesAccountNumber } from '../utils/accountNumber';

const APPROVAL_STATUS_LABELS = { pending: 'قيد المراجعة', approved: 'موافق عليه', rejected: 'مرفوض', suspended: 'موقوف مؤقتاً' };

export const NATIONALITIES = [
  { value: 'sa', label: 'السعودية' },
  { value: 'ae', label: 'الإمارات' },
  { value: 'kw', label: 'الكويت' },
  { value: 'bh', label: 'البحرين' },
  { value: 'om', label: 'عُمان' },
  { value: 'qa', label: 'قطر' },
  { value: 'jo', label: 'الأردن' },
  { value: 'eg', label: 'مصر' },
  { value: 'ye', label: 'اليمن' },
  { value: 'ma', label: 'المغرب' },
  { value: 'dz', label: 'الجزائر' },
  { value: 'tn', label: 'تونس' },
  { value: 'lb', label: 'لبنان' },
  { value: 'sy', label: 'سوريا' },
  { value: 'sd', label: 'السودان' },
  { value: 'other', label: 'جنسية أخرى' },
];

const SAUDI_CITIES = [...SAUDI_CITIES_RAW]
  .sort((a, b) => (a.name || '').localeCompare((b.name || ''), 'ar'))
  .map((city) => ({ value: city.id, label: city.name }));

const DOCUMENT_TYPE_OPTIONS = [
  { key: 'idImage', label: 'الهوية / الإقامة' },
  { key: 'equipmentPhoto', label: 'صورة العدة' },
];

/**
 * رقم مرجعي موحّد لأي حركة محفظة — نفسه في تطبيق المزود.
 * FZ… شحن بنكي · FZA… إدارة · FZC… عمولة طلب · FZT… حركات قديمة قبل نظام المرجع (مشتق من معرّف السجل)
 */
const resolveTransactionReference = (tx) =>
  tx?.referenceNumber || tx?.trackId || (tx?.id ? `FZT${String(tx.id).slice(-8).toUpperCase()}` : null);

const formatTopupWhen = (value) => {
  const ms = typeof value?.toMillis === 'function'
    ? value.toMillis()
    : (typeof value?.seconds === 'number' ? value.seconds * 1000 : Date.parse(value));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('ar-SA-u-ca-gregory', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

/** أسباب الحظر والإيقاف المحفوظة — تبقى ظاهرة بعد الإجراء ليعرف الأدمن السبب لاحقاً */
const ProviderBlockReasons = ({ provider, phoneBanned, phoneBlock }) => {
  const suspension = provider?.suspension || null;
  const history = Array.isArray(provider?.suspensionHistory) ? provider.suspensionHistory : [];
  const pastSuspensions = history
    .filter((h) => !suspension || h.suspendedAt !== suspension.suspendedAt)
    .sort((a, b) => Date.parse(b.suspendedAt || 0) - Date.parse(a.suspendedAt || 0));
  const banReason = phoneBlock?.reason || provider?.bannedReason || null;
  const banWhen = phoneBlock?.createdAtIso || phoneBlock?.createdAt || provider?.bannedAt || null;
  const banBy = phoneBlock?.bannedByName || phoneBlock?.bannedBy || null;
  const isSuspended = (provider?.approvalStatus || provider?.status) === 'suspended';

  if (!phoneBanned && !isSuspended && !pastSuspensions.length && !banReason) return null;

  return (
    <div className="space-y-2">
      {phoneBanned && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
          <p className="font-bold text-amber-800">الرقم محظور</p>
          <p className="text-gray-800 mt-1 whitespace-pre-wrap">السبب: {banReason || 'لم يُكتب سبب'}</p>
          <p className="text-xs text-gray-500 mt-1">
            {[banWhen && formatTopupWhen(banWhen), banBy && `بواسطة ${banBy}`].filter(Boolean).join(' · ') || '—'}
          </p>
        </div>
      )}
      {isSuspended && suspension && (
        <div className="rounded-lg border border-orange-200 bg-orange-50 p-3 text-sm">
          <p className="font-bold text-orange-800">موقوف حالياً</p>
          <p className="text-gray-800 mt-1 whitespace-pre-wrap">السبب: {suspension.reason || 'لم يُكتب سبب'}</p>
          <p className="text-xs text-gray-500 mt-1">
            {[
              suspension.suspendedAt && `من ${formatTopupWhen(suspension.suspendedAt)}`,
              suspension.until ? `حتى ${formatTopupWhen(suspension.until)}` : 'حتى الرفع اليدوي',
              suspension.byEmail && `بواسطة ${suspension.byEmail}`,
            ].filter(Boolean).join(' · ')}
          </p>
        </div>
      )}
      {pastSuspensions.length > 0 && (
        <details className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">
          <summary className="cursor-pointer font-semibold text-gray-700">
            إيقافات سابقة ({pastSuspensions.length})
          </summary>
          <ul className="mt-2 space-y-2">
            {pastSuspensions.map((h, i) => (
              <li key={`${h.suspendedAt || i}`} className="border-t border-gray-200 pt-2">
                <p className="text-gray-800 whitespace-pre-wrap">السبب: {h.reason || 'لم يُكتب سبب'}</p>
                <p className="text-xs text-gray-500">
                  {[h.suspendedAt && formatTopupWhen(h.suspendedAt), h.byEmail && `بواسطة ${h.byEmail}`].filter(Boolean).join(' · ')}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};



const MONTHLY_RANK_DAYS = 30;
const MONTHLY_RANK_LIMIT = 20;
// تقييم مرجّح: مزود بتقييم واحد 5★ لا يتقدّم على مزود بعشرين تقييماً 4.9★
const RATING_PRIOR_WEIGHT = 3;

/** نسبة الإلغاء (من المزود + من العميل بعد التعيين) من كل الطلبات التي أُسندت إليه */
const monthlyCancelRate = (s) => {
  const cancels = s.providerCancels + s.customerCancels;
  const total = s.completed + cancels;
  return total > 0 ? cancels / total : 0;
};

/**
 * ترتيبات الشهر على القائمة بعد الفلاتر الأخرى — أعلى/أسوأ 20.
 * topRated: التقييم المرجّح · bestPerf: تنفيذ × (1 − نسبة الإلغاء) · worst: إلغاء عالٍ + تقييم ضعيف
 */
const rankMonthly = (list, mode, perf) => {
  const statsOf = (p) => perf[String(p.id)];
  const rated = Object.values(perf).filter((s) => s.ratingCount > 0);
  const globalMean = rated.length
    ? rated.reduce((sum, s) => sum + s.ratingSum, 0) / rated.reduce((sum, s) => sum + s.ratingCount, 0)
    : 4.5;
  const weightedRating = (s) =>
    (s.ratingSum + RATING_PRIOR_WEIGHT * globalMean) / (s.ratingCount + RATING_PRIOR_WEIGHT);

  let scored;
  if (mode === 'topRated') {
    scored = list
      .filter((p) => statsOf(p)?.ratingCount > 0)
      .map((p) => ({ p, score: weightedRating(statsOf(p)), tie: statsOf(p).ratingCount }));
  } else if (mode === 'bestPerf') {
    scored = list
      .filter((p) => statsOf(p)?.completed > 0)
      .map((p) => {
        const s = statsOf(p);
        return { p, score: s.completed * (1 - monthlyCancelRate(s)), tie: s.ratingCount ? weightedRating(s) : 0 };
      });
  } else {
    // worst: طلبان مُسندان على الأقل، وفيه إلغاء أو تقييم دون 4
    scored = list
      .filter((p) => {
        const s = statsOf(p);
        if (!s || s.completed + s.providerCancels + s.customerCancels < 2) return false;
        const lowRating = s.ratingCount > 0 && s.ratingSum / s.ratingCount < 4;
        return s.providerCancels + s.customerCancels > 0 || lowRating;
      })
      .map((p) => {
        const s = statsOf(p);
        const ratingPenalty = s.ratingCount > 0 ? (5 - weightedRating(s)) / 4 : 0;
        return { p, score: monthlyCancelRate(s) + ratingPenalty, tie: s.providerCancels + s.customerCancels };
      });
  }
  return scored
    .sort((a, b) => (b.score - a.score) || (b.tie - a.tie))
    .slice(0, MONTHLY_RANK_LIMIT)
    .map(({ p }) => p);
};

export const Providers = () => {
  const location = useLocation();
  const [providers, setProviders] = useState([]);
  const [filteredProviders, setFilteredProviders] = useState([]);
  const [groups, setGroups] = useState([]);
  const [mainServices, setMainServices] = useState([]); // الخدمات الرئيسية من emergency-services
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [verifiedFilter, setVerifiedFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [serviceFilter, setServiceFilter] = useState('all');
  const [cityFilter, setCityFilter] = useState('all');
  const [nationalityFilter, setNationalityFilter] = useState('all');
  // كثيرو الإلغاء: 'all' | '7' | '30' (أيام) — ٣ إلغاءات فأكثر خلال الفترة
  const [cancelFreqFilter, setCancelFreqFilter] = useState('all');
  const [cancelCounts, setCancelCounts] = useState({});
  const [loadingCancelCounts, setLoadingCancelCounts] = useState(false);
  const CANCEL_THRESHOLD = 3;
  // فلاتر الأداء — تعمل معاً: ترتيب مركّب من المعايير المفعّلة
  const [perfMostExecuted, setPerfMostExecuted] = useState(false);
  const [perfLeastCancel, setPerfLeastCancel] = useState(false);
  const [perfTopRated, setPerfTopRated] = useState(false);
  const [perfCancelCounts, setPerfCancelCounts] = useState(null);
  // ترتيب الشهر (آخر 30 يوماً): none | topRated | bestPerf | worst — أعلى/أسوأ 20
  const [monthlyRank, setMonthlyRank] = useState('none');
  const [monthlyPerf, setMonthlyPerf] = useState(null);
  const [loadingMonthlyPerf, setLoadingMonthlyPerf] = useState(false);
  const [loadingPerfCancel, setLoadingPerfCancel] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState(null);
  const [selectedProvidersForGroup, setSelectedProvidersForGroup] = useState([]);
  const [lowBalanceFilter, setLowBalanceFilter] = useState(false);
  const [executedOrdersFilter, setExecutedOrdersFilter] = useState(false);
  const [locationIssueFilter, setLocationIssueFilter] = useState(false);
  const [providerIdsWithCompletedOrders, setProviderIdsWithCompletedOrders] = useState(null);
  const [executedOrdersCounts, setExecutedOrdersCounts] = useState({});
  const [loadingExecutedOrdersFilter, setLoadingExecutedOrdersFilter] = useState(false);
  const [hasAddPermission, setHasAddPermission] = useState(false);
  const [providersSection, setProvidersSection] = useState('list'); // 'list' | 'profile_requests'
  const navigate = useNavigate();

  // Groups Management
  const [showGroupsSection, setShowGroupsSection] = useState(false);
  const [isGroupModalOpen, setIsGroupModalOpen] = useState(false);
  const [isAssignGroupModalOpen, setIsAssignGroupModalOpen] = useState(false);
  const [selectedGroup, setSelectedGroup] = useState(null);
  const [groupFormData, setGroupFormData] = useState({
    name: '',
    description: '',
    color: '#6366F1',
    icon: 'users',
    isVip: false,
    priority: 0,
  });
  const [isUploading, setIsUploading] = useState(false);

  // Provider Detail Modal State
  const [activeTab, setActiveTab] = useState('info'); // 'info', 'wallet', 'orders', 'logins'
  // المزود المفتوح حالياً — نتيجة طلب بطيء لمزود سابق لا تُكتب فوق بيانات الجديد
  const openedProviderIdRef = useRef(null);
  openedProviderIdRef.current = selectedProvider?.id || null;
  const isStillOpen = (providerId) => openedProviderIdRef.current === providerId;
  const appliedHighlightRef = useRef(null);
  // ?tab=orders مع ?highlight — يُطبَّق بعد إعادة ضبط التبويب عند تبديل المزود
  const pendingHighlightTabRef = useRef(null);
  const [walletHistory, setWalletHistory] = useState([]);
  const [loadingWallet, setLoadingWallet] = useState(false);
  const [loginSessions, setLoginSessions] = useState([]);
  const [loadingLoginSessions, setLoadingLoginSessions] = useState(false);
  const [orderStats, setOrderStats] = useState(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [ordersFilter, setOrdersFilter] = useState('all');
  const [walletAdjustment, setWalletAdjustment] = useState({ amount: '', type: 'addition', reason: '' });
  const [openBankTopups, setOpenBankTopups] = useState([]);
  const [loadingOpenTopups, setLoadingOpenTopups] = useState(false);
  const [settlesTopupId, setSettlesTopupId] = useState('');
  const [openTopupReload, setOpenTopupReload] = useState(0);
  // إيصال/مستند مرجعي اختياري لعملية الرصيد (صورة أو PDF) — مثال: إيصال إرجاع مبلغ لمزود
  const [walletReceiptFile, setWalletReceiptFile] = useState(null);
  const [walletAmountError, setWalletAmountError] = useState('');
  const [pricingSettings, setPricingSettings] = useState({ ...DEFAULT_PRICING });
  const [isAdjustingWallet, setIsAdjustingWallet] = useState(false);
  const [updatingServiceId, setUpdatingServiceId] = useState(null);
  const [editProviderForm, setEditProviderForm] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [repairingDuplicates, setRepairingDuplicates] = useState(false);
  const [repairingServices, setRepairingServices] = useState(false);
  const [approvingAll, setApprovingAll] = useState(false);
  // الإيقاف المؤقت: { provider, reason, days } — days='' يعني حتى الرفع اليدوي
  const [suspendForm, setSuspendForm] = useState(null);
  const [suspending, setSuspending] = useState(false);
  const [deletingDocKey, setDeletingDocKey] = useState(null);
  const [removingServiceId, setRemovingServiceId] = useState(null);
  const [uploadingDocument, setUploadingDocument] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [addDocType, setAddDocType] = useState(DOCUMENT_TYPE_OPTIONS[0].key);
  const [addDocFile, setAddDocFile] = useState(null);
  const [showDeleteProviderModal, setShowDeleteProviderModal] = useState(false);
  const [deletingProvider, setDeletingProvider] = useState(false);
  const [providerPhoneBanned, setProviderPhoneBanned] = useState(false);
  const [banningProviderPhone, setBanningProviderPhone] = useState(false);
  const [providerPhoneBlock, setProviderPhoneBlock] = useState(null);
  const [providerBlocks, setProviderBlocks] = useState([]);
  const [loadingProviderBlocks, setLoadingProviderBlocks] = useState(false);
  const [unblockingBlockKey, setUnblockingBlockKey] = useState(null);
  const [locationClock, setLocationClock] = useState(Date.now());
  const isSuperAdmin = typeof window !== 'undefined' && localStorage.getItem('admin_role') === 'super_admin';

  useEffect(() => {
    if (selectedProvider) {
      setEditProviderForm(null);
      setAddDocFile(null);
      setAddDocType(DOCUMENT_TYPE_OPTIONS[0].key);
    }
    setSettlesTopupId('');
    setOpenBankTopups([]);
    // مبلغ/سبب كُتب لمزود سابق لا يُنفَّذ على الجديد بالخطأ
    setWalletAdjustment({ amount: '', type: 'addition', reason: '' });
    setWalletReceiptFile(null);
    setSuspendForm(null);
  }, [selectedProvider?.id]);

  useEffect(() => {
    if (activeTab !== 'wallet' || walletAdjustment.type !== 'compensation' || !selectedProvider?.id) {
      return undefined;
    }
    let cancelled = false;
    setLoadingOpenTopups(true);
    listOpenBankTopups(selectedProvider.id)
      .then((rows) => { if (!cancelled) setOpenBankTopups(rows); })
      .catch(() => { if (!cancelled) setOpenBankTopups([]); })
      .finally(() => { if (!cancelled) setLoadingOpenTopups(false); });
    return () => { cancelled = true; };
  }, [activeTab, walletAdjustment.type, selectedProvider?.id, openTopupReload]);

  // تحديث تسميات «قبل X دقيقة» أثناء فتح التفاصيل
  useEffect(() => {
    if (!selectedProvider?.id) return undefined;
    const id = setInterval(() => setLocationClock(Date.now()), 15000);
    return () => clearInterval(id);
  }, [selectedProvider?.id]);

  // تحديث مباشر لآخر موقع / نبضة القلب أثناء فتح تفاصيل المزود
  useEffect(() => {
    if (!selectedProvider?.id) return undefined;
    const providerId = selectedProvider.id;
    const unsubscribe = onSnapshot(
      doc(db, 'providers', providerId),
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data() || {};
        setSelectedProvider((prev) => {
          if (!prev || prev.id !== providerId) return prev;
          return {
            ...prev,
            location: data.location ?? prev.location,
            locationCoordinates: data.locationCoordinates ?? prev.locationCoordinates,
            coordinates: data.coordinates ?? prev.coordinates,
            locationUpdatedAt: data.locationUpdatedAt ?? prev.locationUpdatedAt,
            lastHeartbeat: data.lastHeartbeat ?? prev.lastHeartbeat,
            heartbeatSource: data.heartbeatSource ?? prev.heartbeatSource,
            clientAppState: data.clientAppState ?? prev.clientAppState,
            clientAppStateAt: data.clientAppStateAt ?? prev.clientAppStateAt,
            isOnline: data.isOnline ?? prev.isOnline,
            availabilityStatus: data.availabilityStatus ?? prev.availabilityStatus,
            isBusy: data.isBusy ?? prev.isBusy,
            activeRequestId: data.activeRequestId ?? prev.activeRequestId,
          };
        });
      },
      (err) => console.warn('provider location live watch:', err?.message || err)
    );
    return () => unsubscribe();
  }, [selectedProvider?.id]);

  useEffect(() => {
    fetchProviders();
    fetchGroups();
    fetchMainServices();
    getDoc(doc(db, 'settings', 'distribution')).then((snap) => {
      if (snap.exists()) {
        setPricingSettings(normalizePricing(snap.data()?.pricing));
      }
    }).catch(() => {});

    // التحقق من الصلاحيات
    const role = localStorage.getItem('admin_role');
    const permissionsStr = localStorage.getItem('admin_permissions');
    if (role === 'super_admin') {
      setHasAddPermission(true);
    } else if (permissionsStr) {
      try {
        const permissions = JSON.parse(permissionsStr);
        setHasAddPermission(permissions.includes('add_provider') || permissions.includes('all'));
      } catch (e) {
        console.error('Error parsing permissions', e);
      }
    }

    // Parse query params for dashboard deep links
    const params = new URLSearchParams(location.search);
    const status = params.get('status');
    if (status === 'active') {
      setStatusFilter('approved');
      // Note: We might need a separate bit of state for isActive filter if we want to be exact
    } else if (status) {
      setStatusFilter(status);
    }
    if (params.get('locationIssue') === '1') {
      setLocationIssueFilter(true);
      setStatusFilter('approved');
    }
    const searchQ = params.get('search');
    if (searchQ) setSearchTerm(searchQ);
  }, [location.search]);

  useEffect(() => {
    const highlightId = new URLSearchParams(location.search).get('highlight');
    // مرة واحدة لكل رابط — وإلا كل تحديث لقائمة المزودين يعيد فتح المزود الأول فوق الذي اخترته
    if (!highlightId || providers.length === 0 || appliedHighlightRef.current === highlightId) return;
    const provider = providers.find((p) => p.id === highlightId);
    if (provider) {
      appliedHighlightRef.current = highlightId;
      const tab = new URLSearchParams(location.search).get('tab');
      pendingHighlightTabRef.current = ['info', 'wallet', 'orders', 'logins'].includes(tab) ? tab : null;
      setSelectedProvider(provider);
      if (pendingHighlightTabRef.current) setActiveTab(pendingHighlightTabRef.current);
    }
  }, [providers, location.search]);

  // جلب الخدمات الرئيسية من emergency-services
  const fetchMainServices = async () => {
    try {
      const servicesRef = collection(db, 'emergency-services');
      const querySnapshot = await getDocs(servicesRef);
      const services = [];
      querySnapshot.forEach((doc) => {
        const data = doc.data();
        if (data.isActive !== false) {
          services.push({
            id: doc.id, // Firebase document ID
            serviceId: data.id || doc.id, // Service ID
            name: data.name || '',
          });
        }
      });
      setMainServices(services);
    } catch (error) {
      console.error('Error fetching main services:', error);
    }
  };

  // العودة للتبويب بعد دقيقة أو أكثر → قائمة جديدة (المزود الذي سجّل أمامك يظهر)
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastProvidersFetchRef.current > 60_000) {
        fetchProviders();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  // البحث برقم جوال كامل غير موجود في القائمة المحمّلة → سؤال Firestore مباشرة وإضافته
  const [phoneLookupState, setPhoneLookupState] = useState('idle');
  useEffect(() => {
    const digits = String(searchTerm || '').replace(/\D/g, '');
    if (digits.length < 9) {
      setPhoneLookupState('idle');
      return undefined;
    }
    let cancelled = false;
    setPhoneLookupState('searching');
    const timer = setTimeout(async () => {
      try {
        const found = await findProvidersByPhone(searchTerm);
        if (cancelled) return;
        setProviders((prev) => {
          const known = new Set(prev.map((p) => String(p.id)));
          const fresh = found.filter((p) => !known.has(String(p.id)));
          return fresh.length ? [...fresh, ...prev] : prev;
        });
        setPhoneLookupState(found.length ? 'found' : 'not_found');
      } catch (e) {
        console.warn('findProvidersByPhone:', e?.message || e);
        if (!cancelled) setPhoneLookupState('idle');
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [searchTerm]);

  useEffect(() => {
    filterProviders();
  }, [providers, mainServices, searchTerm, statusFilter, verifiedFilter, typeFilter, groupFilter, serviceFilter, cityFilter, nationalityFilter, lowBalanceFilter, pricingSettings, executedOrdersFilter, locationIssueFilter, providerIdsWithCompletedOrders, executedOrdersCounts, cancelFreqFilter, cancelCounts, perfMostExecuted, perfLeastCancel, perfTopRated, perfCancelCounts, monthlyRank, monthlyPerf]);

  // أداء آخر 30 يوماً — يُحمّل مرة واحدة عند اختيار أي ترتيب شهري
  useEffect(() => {
    if (monthlyRank === 'none' || monthlyPerf) return undefined;
    let cancelled = false;
    setLoadingMonthlyPerf(true);
    getProviderPerformanceSince(MONTHLY_RANK_DAYS)
      .then((stats) => { if (!cancelled) setMonthlyPerf(stats || {}); })
      .catch((e) => {
        console.error('Error loading monthly provider performance:', e);
        if (!cancelled) setMonthlyPerf({});
      })
      .finally(() => { if (!cancelled) setLoadingMonthlyPerf(false); });
    return () => { cancelled = true; };
  }, [monthlyRank, monthlyPerf]);

  // إلغاءات المزود (كل الوقت) — تُحمّل مرة واحدة عند تفعيل «الأقل إلغاءً»
  useEffect(() => {
    if (!perfLeastCancel || perfCancelCounts) return undefined;
    let cancelled = false;
    setLoadingPerfCancel(true);
    getProviderCancellationCounts(3650)
      .then((counts) => { if (!cancelled) setPerfCancelCounts(counts || {}); })
      .catch((e) => {
        console.error('Error loading all-time cancellation counts:', e);
        if (!cancelled) setPerfCancelCounts({});
      })
      .finally(() => { if (!cancelled) setLoadingPerfCancel(false); });
    return () => { cancelled = true; };
  }, [perfLeastCancel, perfCancelCounts]);

  useEffect(() => {
    if (cancelFreqFilter === 'all') {
      setCancelCounts({});
      return undefined;
    }
    let cancelled = false;
    setLoadingCancelCounts(true);
    getProviderCancellationCounts(Number(cancelFreqFilter))
      .then((counts) => { if (!cancelled) setCancelCounts(counts || {}); })
      .catch((e) => {
        console.error('Error loading cancellation counts:', e);
        if (!cancelled) alert('تعذر تحميل إحصائيات الإلغاء');
      })
      .finally(() => { if (!cancelled) setLoadingCancelCounts(false); });
    return () => { cancelled = true; };
  }, [cancelFreqFilter]);

  // تحميل قائمة من نفّذوا طلبات — للإحصائيات وللفلتر
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingExecutedOrdersFilter(true);
      try {
        const result = await getProviderIdsWithCompletedOrders();
        if (!cancelled) {
          setProviderIdsWithCompletedOrders(new Set(result.providerIds || []));
          setExecutedOrdersCounts(result.counts || {});
        }
      } catch (error) {
        console.error('Error loading providers with completed orders:', error);
        if (!cancelled) {
          setProviderIdsWithCompletedOrders(new Set());
          setExecutedOrdersCounts({});
        }
      } finally {
        if (!cancelled) setLoadingExecutedOrdersFilter(false);
      }
    })();

    return () => { cancelled = true; };
  }, []);

  const getProviderApprovalStatus = (provider) =>
    provider?.approvalStatus || provider?.status;

  const approvedProvidersCount = providers.filter(
    (p) => getProviderApprovalStatus(p) === 'approved'
  ).length;

  const activeProvidersCount = providers.filter((p) => {
    if (getProviderApprovalStatus(p) !== 'approved') return false;
    if (!providerIdsWithCompletedOrders) return false;
    return providerIdsWithCompletedOrders.has(String(p.id));
  }).length;

  const getProviderServiceList = (provider) => {
    const services = provider?.services || {};

    if (Array.isArray(services)) {
      return services.map((s) => ({
        id: String(typeof s === 'string' ? s : s?.id || s),
        status: 'approved',
      }));
    }

    if (typeof services === 'object' && services !== null) {
      return Object.entries(services)
        .filter(([, data]) => data !== null && !Array.isArray(data) && typeof data === 'object')
        .map(([id, data]) => ({
          id: String(id),
          status: data?.status || 'pending',
        }));
    }

    return [];
  };

  const getServiceNameById = (serviceId) => {
    const normalizedId = String(serviceId || '');
    const mainService = mainServices.find((s) => s.id === normalizedId || s.serviceId === normalizedId);
    if (mainService) return mainService.name;

    const oldServiceNames = {
      tires: '🚗 كفرات',
      battery: '🔋 بطاريات',
      locksmith: '🔐 أقفال',
      fuel: '⛽ تعبئة وقود',
    };

    return oldServiceNames[normalizedId] || normalizedId;
  };

  const getServiceFilterOptions = () => {
    const map = new Map();

    mainServices.forEach((service) => {
      const id = String(service.id || service.serviceId || '');
      if (id) map.set(id, service.name || id);
    });

    providers.forEach((provider) => {
      getProviderServiceList(provider).forEach((service) => {
        const id = String(service.id || '');
        if (!id || map.has(id)) return;
        map.set(id, getServiceNameById(id));
      });
    });

    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  };

  const normalizeCityText = (value) => String(value || '').trim().toLowerCase();

  const lastProvidersFetchRef = useRef(0);
  const fetchProviders = async () => {
    try {
      // force: بعد اعتماد/تعديل كانت تعود نسخة الكاش (45ث) فلا يظهر التغيير ولا المزود الجديد
      const result = await getAllProviders({ force: true });
      lastProvidersFetchRef.current = Date.now();
      const normalized = (result.providers || []).map((p) => withNormalizedProviderWallet(p));
      setProviders(normalized);
    } catch (error) {
      console.error('Error fetching providers:', error);
    } finally {
      setLoading(false);
    }
  };

  const handlePermanentDeleteProvider = async () => {
    if (!selectedProvider) return;
    setDeletingProvider(true);
    try {
      await permanentlyDeleteProvider(selectedProvider.id);
      alert('تم', 'تم حذف المزود');
      setShowDeleteProviderModal(false);
      setSelectedProvider(null);
      await fetchProviders();
    } catch (error) {
      const msg = error?.message || error?.details || 'فشل الحذف';
      alert('خطأ', msg);
    } finally {
      setDeletingProvider(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const checkBan = async () => {
      if (!selectedProvider?.phone) {
        setProviderPhoneBanned(false);
        setProviderPhoneBlock(null);
        return;
      }
      try {
        const block = await getPhoneBlock(selectedProvider.phone);
        if (!cancelled) {
          setProviderPhoneBlock(block);
          setProviderPhoneBanned(!!block || !!selectedProvider.isBanned);
        }
      } catch (_) {
        if (!cancelled) {
          setProviderPhoneBlock(null);
          setProviderPhoneBanned(!!selectedProvider.isBanned);
        }
      }
    };
    checkBan();
    return () => { cancelled = true; };
  }, [selectedProvider?.id, selectedProvider?.phone, selectedProvider?.isBanned]);

  const handleBanProviderPhone = async () => {
    if (!selectedProvider?.phone) {
      alert('لا يوجد رقم جوال لهذا الحساب');
      return;
    }
    const reason = window.prompt('سبب الحظر (اختياري):', '') ?? null;
    if (reason === null) return;
    if (!window.confirm(`حظر الرقم ${selectedProvider.phone}؟ لن يستطيع التسجيل أو الدخول كعميل أو مزود.`)) return;
    setBanningProviderPhone(true);
    try {
      const name = selectedProvider.fullName
        || [selectedProvider.firstName, selectedProvider.lastName].filter(Boolean).join(' ')
        || null;
      await banPhoneNumber({
        phone: selectedProvider.phone,
        reason,
        accountKind: 'provider',
        relatedUserId: selectedProvider.id,
        relatedUserName: name,
        bannedBy: localStorage.getItem('admin_email') || null,
        bannedByName: localStorage.getItem('admin_name') || null,
      });
      setProviderPhoneBanned(true);
      setProviderPhoneBlock({
        reason: String(reason || '').trim() || null,
        createdAtIso: new Date().toISOString(),
        bannedByName: localStorage.getItem('admin_name') || null,
        bannedBy: localStorage.getItem('admin_email') || null,
      });
      setSelectedProvider((prev) => (prev ? { ...prev, isBanned: true, isOnline: false, isActive: false } : prev));
      alert('تم حظر الرقم بنجاح');
    } catch (error) {
      alert(error?.message || 'فشل الحظر');
    } finally {
      setBanningProviderPhone(false);
    }
  };

  const handleUnbanProviderPhone = async () => {
    if (!selectedProvider?.phone) return;
    if (!window.confirm(`إلغاء الحظر عن ${selectedProvider.phone}؟`)) return;
    setBanningProviderPhone(true);
    try {
      await unbanPhoneNumber(selectedProvider.phone);
      setProviderPhoneBanned(false);
      setProviderPhoneBlock(null);
      setSelectedProvider((prev) => (prev ? { ...prev, isBanned: false, bannedReason: null, isActive: true } : prev));
      alert('تم إلغاء الحظر');
    } catch (error) {
      alert(error?.message || 'فشل إلغاء الحظر');
    } finally {
      setBanningProviderPhone(false);
    }
  };

  // تبديل المزود: امسح بيانات السابق فوراً ثم حمّل الجديد (الطلبات وسجل الدخول عند فتح تبويبهما فقط)
  useEffect(() => {
    setWalletHistory([]);
    setOrderStats(null);
    setOrdersFilter('all');
    setProviderBlocks([]);
    setLoginSessions([]);
    setActiveTab(pendingHighlightTabRef.current || 'info');
    pendingHighlightTabRef.current = null;
    // تحميل سابق انقطع بالتبديل لا يُبقي مؤشر التحميل عالقاً
    setLoadingWallet(false);
    setLoadingStats(false);
    setLoadingProviderBlocks(false);
    setLoadingLoginSessions(false);
    if (selectedProvider?.id) {
      fetchWalletData();
      fetchProviderBlocks();
    }
  }, [selectedProvider?.id]);

  useEffect(() => {
    if (activeTab === 'orders' && selectedProvider?.id && orderStats?.providerId !== selectedProvider.id) {
      fetchOrderStats();
    }
  }, [activeTab, selectedProvider?.id]);

  const fetchProviderBlocks = async () => {
    if (!selectedProvider?.id) return;
    const providerId = selectedProvider.id;
    setLoadingProviderBlocks(true);
    try {
      const result = await getProviderBlocks(providerId);
      if (!isStillOpen(providerId)) return;
      if (result.success) {
        setProviderBlocks(result.blocks || []);
      } else {
        setProviderBlocks([]);
      }
    } catch (error) {
      console.error('Error fetching provider blocks:', error);
      if (isStillOpen(providerId)) setProviderBlocks([]);
    } finally {
      if (isStillOpen(providerId)) setLoadingProviderBlocks(false);
    }
  };

  const handleUnblockProvider = async (customerId, providerId) => {
    const key = `${customerId}:${providerId}`;
    if (!window.confirm('رفع الحظر؟ سيتمكن المزود من استقبال طلبات هذا العميل فوراً.')) return;
    setUnblockingBlockKey(key);
    try {
      await unblockProviderForCustomer(customerId, providerId);
      setProviderBlocks((prev) => prev.filter(
        (b) => !(b.customerId === customerId && b.providerId === providerId)
      ));
    } catch (error) {
      console.error('Unblock error:', error);
      alert(error?.message || 'فشل رفع الحظر');
    } finally {
      setUnblockingBlockKey(null);
    }
  };

  const formatBlockUntil = (block) => {
    if (!block.blockedUntilMs) return '—';
    const d = new Date(block.blockedUntilMs);
    return isNaN(d.getTime()) ? '—' : format(d, 'dd MMM yyyy, HH:mm', { locale: ar });
  };

  const fetchWalletData = async () => {
    if (!selectedProvider?.id) return;
    const providerId = selectedProvider.id;
    setLoadingWallet(true);
    try {
      const [historyResult, providerResult] = await Promise.all([
        getProviderWalletHistory(providerId),
        getProviderById(providerId),
      ]);

      if (!isStillOpen(providerId)) return;
      const history = historyResult.success ? historyResult.history : [];
      setWalletHistory(history);

      if (providerResult.success && providerResult.provider) {
        const normalized = withNormalizedProviderWallet(providerResult.provider, history);
        setSelectedProvider((prev) => (prev?.id === providerId ? normalized : prev));
        setProviders((prev) => prev.map((p) => (p.id === providerId ? normalized : p)));
      } else if (history.length > 0) {
        setSelectedProvider((prev) =>
          prev?.id === providerId ? withNormalizedProviderWallet(prev, history) : prev
        );
      }
    } catch (error) {
      console.error('Error fetching wallet data:', error);
    } finally {
      if (isStillOpen(providerId)) setLoadingWallet(false);
    }
  };

  const fetchOrderStats = async () => {
    if (!selectedProvider?.id) return;
    const providerId = selectedProvider.id;
    setLoadingStats(true);
    setOrdersFilter('all');
    try {
      const result = await getProviderOrderStats(providerId);
      if (result.success && isStillOpen(providerId)) {
        setOrderStats({ ...result, providerId });
      }
    } catch (error) {
      console.error('Error fetching order stats:', error);
    } finally {
      if (isStillOpen(providerId)) setLoadingStats(false);
    }
  };

  const fetchLoginSessions = async () => {
    if (!selectedProvider?.id) return;
    const providerId = selectedProvider.id;
    setLoadingLoginSessions(true);
    try {
      const result = await getProviderLoginSessions(providerId);
      if (isStillOpen(providerId)) setLoginSessions(result.success ? result.sessions : []);
    } catch (error) {
      console.error('Error fetching login sessions:', error);
      if (isStillOpen(providerId)) setLoginSessions([]);
    } finally {
      if (isStillOpen(providerId)) setLoadingLoginSessions(false);
    }
  };

  const formatSessionDate = (ts) => {
    // locationUpdatedAt/lastHeartbeat يكتبهما تطبيق المزود نصاً ISO لا Timestamp
    const d = timestampToDate(ts);
    if (!d) return '—';
    return format(d, 'dd MMM yyyy, HH:mm', { locale: ar });
  };

  const pickProviderCoords = (provider) => {
    if (!provider) return null;
    const candidates = [
      provider.location,
      provider.locationCoordinates,
      provider.coordinates,
      provider.lastKnownLocation,
    ];
    for (const c of candidates) {
      const lat = Number(c?.latitude ?? c?.lat);
      const lng = Number(c?.longitude ?? c?.lng ?? c?.lon);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { latitude: lat, longitude: lng };
      }
    }
    return null;
  };

  const timestampToDate = (ts) => {
    if (!ts) return null;
    if (ts?.toDate) return ts.toDate();
    if (typeof ts?.seconds === 'number') return new Date(ts.seconds * 1000);
    if (typeof ts === 'string' || typeof ts === 'number') {
      const d = new Date(ts);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
  };

  /** «15 يوليو 2026 · منذ 3 أشهر» — لتاريخ التسجيل والاعتماد */
  const formatJoinDate = (ts) => {
    const d = timestampToDate(ts);
    if (!d) return null;
    const days = Math.floor((Date.now() - d.getTime()) / 86400000);
    const since = days < 1 ? 'اليوم'
      : days < 30 ? `منذ ${days} يوم`
        : days < 365 ? `منذ ${Math.floor(days / 30)} شهر`
          : `منذ ${Math.floor(days / 365)} سنة${days % 365 >= 30 ? ` و${Math.floor((days % 365) / 30)} شهر` : ''}`;
    return `${format(d, 'd MMMM yyyy', { locale: ar })} · ${since}`;
  };

  const formatRelativeAgo = (ts) => {
    const d = timestampToDate(ts);
    if (!d) return null;
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return `قبل ${diffSec} ثانية`;
    if (diffSec < 3600) return `قبل ${Math.floor(diffSec / 60)} دقيقة`;
    if (diffSec < 86400) return `قبل ${Math.floor(diffSec / 3600)} ساعة`;
    return `قبل ${Math.floor(diffSec / 86400)} يوم`;
  };

  const heartbeatSourceLabel = (source) => {
    const map = {
      background: 'خلفية',
      foreground: 'واجهة',
      start: 'بدء',
      'bg-simulator': 'محاكي',
      location_update: 'تحديث موقع',
      live_tracking_start: 'تتبع حي',
    };
    return map[source] || source || '—';
  };

  const refreshSelectedProvider = async () => {
    if (!selectedProvider) return;
    const providerId = selectedProvider.id;
    try {
      const res = await getProviderById(providerId);
      if (res.success && res.provider) {
        setSelectedProvider((prev) => (prev?.id === providerId ? res.provider : prev));
        setProviders(prev => prev.map(p => p.id === res.provider.id ? res.provider : p));
      }
    } catch (e) {
      console.error('Refresh provider error', e);
    }
  };

  const handleUpdateServiceStatus = async (serviceId, status) => {
    if (!selectedProvider) return;
    setUpdatingServiceId(`${serviceId}:${status}`);
    try {
      await updateProviderServiceStatus(selectedProvider.id, serviceId, status);
      await refreshSelectedProvider();
      alert(status === 'approved' ? 'تم إضافة/تفعيل الخدمة للمزوّد بنجاح' : 'تم تحديث حالة الخدمة بنجاح');
    } catch (error) {
      console.error('Error updating provider service:', error);
      alert('فشل تحديث الخدمة، حاول مرة أخرى');
    } finally {
      setUpdatingServiceId(null);
    }
  };

  const handleRemoveService = async (serviceId) => {
    if (!selectedProvider || !window.confirm('هل أنت متأكد من حذف هذه الخدمة من المزود؟')) return;
    setRemovingServiceId(serviceId);
    try {
      await removeProviderService(selectedProvider.id, serviceId);
      await refreshSelectedProvider();
      alert('تم حذف الخدمة من المزود');
    } catch (error) {
      console.error('Error removing provider service:', error);
      alert('فشل حذف الخدمة');
    } finally {
      setRemovingServiceId(null);
    }
  };

  const handleDeleteDocument = async (docKey) => {
    if (!selectedProvider || !window.confirm('هل أنت متأكد من حذف هذا المستند/الصورة؟')) return;
    setDeletingDocKey(docKey);
    try {
      await removeProviderDocument(selectedProvider.id, docKey);
      await refreshSelectedProvider();
      alert('تم حذف المستند');
    } catch (error) {
      console.error('Error deleting document:', error);
      alert('فشل حذف المستند');
    } finally {
      setDeletingDocKey(null);
    }
  };

  const getFileType = (file) => {
    if (!file) return 'image';
    const t = (file.type || '').toLowerCase();
    if (t.includes('pdf')) return 'pdf';
    if (t.includes('word') || t.includes('document') || file.name?.toLowerCase().endsWith('.doc') || file.name?.toLowerCase().endsWith('.docx')) return 'word';
    return 'image';
  };

  // ── توثيق مزود خدمة: تفعيل/إلغاء + حتى ملفين اختياريين ──
  const handleToggleVerified = async () => {
    if (!selectedProvider) return;
    const next = selectedProvider.isVerifiedProvider !== true;
    if (!next && !window.confirm('إلغاء توثيق المزود؟ ستختفي شارة «موثّق» من تطبيقه.')) return;
    setVerifyBusy(true);
    try {
      await setProviderVerified(selectedProvider.id, next);
      await refreshSelectedProvider();
    } catch (error) {
      alert('تعذّر الحفظ: ' + (error.message || ''));
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleAddVerificationFiles = async (fileList) => {
    if (!selectedProvider || !fileList?.length) return;
    const room = MAX_VERIFICATION_FILES - getProviderVerificationFiles(selectedProvider).length;
    const files = Array.from(fileList).slice(0, Math.max(0, room));
    if (!files.length) {
      alert(`الحد الأقصى ${MAX_VERIFICATION_FILES} ملفات — احذف ملفاً أولاً`);
      return;
    }
    setVerifyBusy(true);
    try {
      for (const file of files) {
        const storageRef = ref(storage, `providers/${selectedProvider.id}/verification/${Date.now()}_${file.name}`);
        await uploadBytes(storageRef, file);
        await addProviderVerificationFile(selectedProvider.id, {
          url: await getDownloadURL(storageRef),
          type: getFileType(file),
          name: file.name,
        });
      }
      await refreshSelectedProvider();
    } catch (error) {
      alert('فشل رفع الملف: ' + (error.message || ''));
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleRemoveVerificationFile = async (file) => {
    if (!selectedProvider || !window.confirm('حذف هذا الملف من التوثيق؟')) return;
    setVerifyBusy(true);
    try {
      await removeProviderVerificationFile(selectedProvider.id, file);
      await refreshSelectedProvider();
    } catch (error) {
      alert('فشل الحذف: ' + (error.message || ''));
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleAddDocument = async (e) => {
    e.preventDefault();
    if (!selectedProvider || !addDocFile) {
      alert('اختر نوع المستند وملفاً لرفعه');
      return;
    }
    setUploadingDocument(true);
    try {
      const path = `providers/${selectedProvider.id}/documents/${addDocType}_${Date.now()}_${addDocFile.name}`;
      const storageRef = ref(storage, path);
      await uploadBytes(storageRef, addDocFile);
      const url = await getDownloadURL(storageRef);
      const type = getFileType(addDocFile);
      await addOrUpdateProviderDocument(selectedProvider.id, addDocType, type === 'image' ? url : { url, type });
      await refreshSelectedProvider();
      setAddDocFile(null);
      alert('تم إضافة المستند بنجاح');
    } catch (error) {
      console.error('Error adding document:', error);
      alert('فشل رفع المستند: ' + (error.message || 'حاول مرة أخرى'));
    } finally {
      setUploadingDocument(false);
    }
  };

  const handleSaveEditProvider = async (e) => {
    e.preventDefault();
    if (!selectedProvider || !editProviderForm) return;
    setSavingEdit(true);
    try {
      const providerType = editProviderForm.providerType === 'non_saudi' ? 'non_saudi' : 'saudi';
      await updateProvider(selectedProvider.id, {
        firstName: editProviderForm.firstName,
        lastName: editProviderForm.lastName,
        phone: editProviderForm.phone,
        email: editProviderForm.email || null,
        nationality: editProviderForm.nationality,
        city: editProviderForm.city || '',
        providerType,
        shopName: providerType === 'non_saudi' ? (editProviderForm.shopName?.trim() || '') : '',
        freelanceDocumentNumber:
          providerType === 'saudi' ? (editProviderForm.freelanceDocumentNumber?.trim() || '') : '',
      });
      await refreshSelectedProvider();
      setEditProviderForm(null);
      alert('تم حفظ التعديلات');
    } catch (error) {
      console.error('Error updating provider:', error);
      alert('فشل حفظ التعديلات');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleAdjustWallet = async (e) => {
    e.preventDefault();
    const rawAmount = Number(walletAdjustment.amount);

    // التحقق من صحة المبلغ: مطلوب، أكبر من صفر، ومضاعفات سعر الخدمة الحالي
    if (!walletAdjustment.amount || isNaN(rawAmount)) {
      setWalletAmountError('يرجى إدخال المبلغ');
      return;
    }
    if (rawAmount <= 0) {
      setWalletAmountError('المبلغ يجب أن يكون أكبر من صفر');
      return;
    }
    if (walletAdjustment.type === 'addition' || walletAdjustment.type === 'compensation') {
      const validation = validateTopUpAmount(rawAmount, pricingSettings);
      if (!validation.ok) {
        setWalletAmountError(validation.error);
        return;
      }
    }
    if (!walletAdjustment.reason) {
      setWalletAmountError('');
      alert('يرجى كتابة سبب العملية');
      return;
    }

    setWalletAmountError('');

    setIsAdjustingWallet(true);
    try {
      let attachment = null;
      if (walletReceiptFile) {
        const receiptRef = ref(
          storage,
          `providers/${selectedProvider.id}/wallet_receipts/${Date.now()}_${walletReceiptFile.name}`
        );
        await uploadBytes(receiptRef, walletReceiptFile);
        attachment = {
          url: await getDownloadURL(receiptRef),
          type: getFileType(walletReceiptFile),
          name: walletReceiptFile.name,
        };
      }
      const linkedTopup = walletAdjustment.type === 'compensation' && settlesTopupId
        ? openBankTopups.find((row) => row.id === settlesTopupId)
        : null;
      if (walletAdjustment.type === 'compensation' && settlesTopupId && !linkedTopup) {
        alert('عملية البنك لم تعد معلّقة. اخترها من جديد.');
        return;
      }
      const result = linkedTopup
        ? await compensateStuckBankTopup({
          providerId: selectedProvider.id,
          topupId: linkedTopup.id,
          amount: Number(linkedTopup.amount),
          reason: walletAdjustment.reason,
          attachment,
        })
        : await adjustProviderWallet(
          selectedProvider.id,
          walletAdjustment.amount,
          walletAdjustment.type,
          walletAdjustment.reason,
          attachment
        );

      if (result.success) {
        alert(
          (linkedTopup
            ? `تم التعويض وإغلاق عملية البنك — أُضيفت ${result.serviceCreditsAdded} خدمة`
            : (result.serviceCreditsAdded > 0
              ? `تم الشحن بنجاح — أُضيفت ${result.serviceCreditsAdded} خدمة`
              : 'تم تحديث الرصيد بنجاح'))
          + (result.referenceNumber ? `\nرقم المرجع: ${result.referenceNumber}` : '')
        );
        setWalletAdjustment({ amount: '', type: 'addition', reason: '' });
        setSettlesTopupId('');
        setOpenTopupReload((n) => n + 1);
        setWalletReceiptFile(null);
        const updatedProvider = { ...selectedProvider };
        if (!updatedProvider.wallet) updatedProvider.wallet = {};
        updatedProvider.wallet.balance = result.newBalance;
        if (result.wallet) {
          updatedProvider.wallet.legacyServiceCredits = result.wallet.legacyServiceCredits;
          updatedProvider.wallet.serviceCredits = result.wallet.serviceCredits;
        } else if (result.serviceCreditsAdded > 0) {
          updatedProvider.wallet.serviceCredits =
            (updatedProvider.wallet.serviceCredits || 0) + result.serviceCreditsAdded;
        }
        setSelectedProvider(updatedProvider);
        setProviders(prev => prev.map(p => p.id === updatedProvider.id ? updatedProvider : p));
        fetchWalletData();
      }
    } catch (error) {
      alert('حدث خطأ: ' + error.message);
    } finally {
      setIsAdjustingWallet(false);
    }
  };

  const fetchGroups = async () => {
    try {
      const result = await getAllProviderGroups();
      setGroups(result.groups);
    } catch (error) {
      console.error('Error fetching groups:', error);
    }
  };

  const filterProviders = () => {
    let filtered = providers;

    // Filter by search term
    if (searchTerm) {
      const searchLower = searchTerm.toLowerCase();
      filtered = filtered.filter(p =>
        (p.firstName + ' ' + p.lastName).toLowerCase().includes(searchLower) ||
        p.email?.toLowerCase().includes(searchLower) ||
        phonesMatchForSearch(p.phone, searchTerm) ||
        matchesAccountNumber(p.providerNumber, searchTerm)
      );
    }

    // فلتر الرصيد المنخفض: خدمتان أو أقل — للمعتمدين الذين نفّذوا طلباً واحداً على الأقل.
    // الفلتر لمتابعة الاستهلاك: المعتمد الذي لم ينفّذ أي طلب (الجديد) لا يدخل حتى لو رصيده 0،
    // حتى لا يُحسب «مستهلكاً» وهو لم يعمل بعد. ينتظر تحميل قائمة المنفّذين.
    if (lowBalanceFilter) {
      filtered = !providerIdsWithCompletedOrders ? [] : filtered.filter((p) => {
        const approvalStatus = p.approvalStatus || p.status;
        if (approvalStatus !== 'approved') return false;
        if (!providerIdsWithCompletedOrders.has(String(p.id))) return false;
        return isLowWalletBalance(p, LOW_BALANCE_SERVICE_THRESHOLD, pricingSettings);
      });
      // الأكثر إلحاحاً أولاً: الطلبات المتبقية (تحترم الرصيد القديم 5 والجديد 10) ثم الرصيد
      filtered = filtered
        .map((p) => ({ p, left: countProviderRemainingServices(p, pricingSettings), bal: resolveProviderWalletBalance(p) }))
        .sort((a, b) => a.left - b.left || a.bal - b.bal)
        .map(({ p }) => p);
    }

    // مزودون نفّذوا طلباً واحداً على الأقل مرّ بمراحل التنفيذ من تطبيق المزود
    if (executedOrdersFilter) {
      if (!providerIdsWithCompletedOrders) {
        filtered = [];
      } else {
        filtered = filtered
          .filter((p) => providerIdsWithCompletedOrders.has(String(p.id)))
          .sort(
            (a, b) =>
              (executedOrdersCounts[String(b.id)] || 0) - (executedOrdersCounts[String(a.id)] || 0)
          );
      }
    }

    if (locationIssueFilter) {
      filtered = filtered.filter((p) => {
        const approvalStatus = p.approvalStatus || p.status;
        if (approvalStatus !== 'approved') return false;
        return hasLocationTrackingIssue(p);
      });
    }

    if (verifiedFilter !== 'all') {
      filtered = filtered.filter((p) => (p.isVerifiedProvider === true) === (verifiedFilter === 'verified'));
    }

    if (statusFilter !== 'all') {
      // استخدام approvalStatus بدلاً من status (status قد يكون "online"/"offline")
      filtered = filtered.filter((p) => {
        const approvalStatus = p.approvalStatus || p.status;
        // إذا كانت statusFilter هي pending/approved/rejected، استخدم approvalStatus
        // إذا كانت statusFilter هي online/offline، استخدم status
        if (['pending', 'approved', 'rejected', 'suspended'].includes(statusFilter)) {
          return approvalStatus === statusFilter;
        }
        return p.status === statusFilter;
      });
    }

    if (typeFilter !== 'all') {
      filtered = filtered.filter((p) => p.type === typeFilter);
    }

    if (groupFilter !== 'all') {
      if (groupFilter === 'no-group') {
        filtered = filtered.filter((p) => !p.groupId);
      } else {
        filtered = filtered.filter((p) => p.groupId === groupFilter);
      }
    }

    if (serviceFilter !== 'all') {
      filtered = filtered.filter((p) => {
        const providerApprovalStatus = p.approvalStatus || p.status;
        if (providerApprovalStatus !== 'approved') return false;

        const providerServices = getProviderServiceList(p);
        return providerServices.some((service) => String(service.id) === String(serviceFilter) && service.status === 'approved');
      });
    }

    if (cityFilter !== 'all') {
      // اسم المدينة العربي للفلتر المحدد
      const selectedCityLabel =
        SAUDI_CITIES.find((city) => city.value === cityFilter)?.label || cityFilter;
      const selectedCityValueNorm = normalizeCityText(cityFilter);
      const selectedCityLabelNorm = normalizeCityText(selectedCityLabel);

      filtered = filtered.filter((p) => {
        // ① مطابقة cityName (الاسم العربي المخزون مباشرة — المزودون الجدد)
        if (p.cityName) {
          const providerCityNameNorm = normalizeCityText(p.cityName);
          if (providerCityNameNorm === selectedCityLabelNorm) return true;
        }
        // ② مطابقة city عبر ID أو بحث في SAUDI_CITIES (المزودون القدامى)
        const providerCityRaw = p.city || '';
        if (!providerCityRaw) return false;
        const providerCityLabel =
          SAUDI_CITIES.find((city) => city.value === providerCityRaw)?.label || providerCityRaw;
        return (
          normalizeCityText(providerCityRaw) === selectedCityValueNorm ||
          normalizeCityText(providerCityLabel) === selectedCityLabelNorm
        );
      });
    }

    if (nationalityFilter !== 'all') {
      if (nationalityFilter === 'unset') {
        filtered = filtered.filter((p) => !p.nationality);
      } else {
        const selectedNat =
          NATIONALITIES.find((n) => n.value === nationalityFilter) || null;
        const selectedLabel = selectedNat?.label || nationalityFilter;
        filtered = filtered.filter((p) => {
          const raw = (p.nationality || '').toString().trim();
          if (!raw) return false;
          return (
            raw === nationalityFilter ||
            raw === selectedLabel ||
            raw.toLowerCase() === nationalityFilter.toLowerCase()
          );
        });
      }
    }

    if (cancelFreqFilter !== 'all') {
      filtered = filtered
        .filter((p) => (cancelCounts[String(p.id)]?.count || 0) >= CANCEL_THRESHOLD)
        .sort((a, b) => (cancelCounts[String(b.id)]?.count || 0) - (cancelCounts[String(a.id)]?.count || 0));
    }

    // فلاتر الأداء: كل معيار مفعّل يعطي درجة ترتيب (0..1) والنتيجة مجموعها —
    // مثلاً «الأكثر تنفيذاً + الأعلى تقييماً» يرفع الشغيل ذا التقييم العالي للأعلى
    if (perfMostExecuted || perfLeastCancel || perfTopRated) {
      if (perfMostExecuted) filtered = filtered.filter((p) => getExecutedCount(p) > 0);
      if (perfTopRated) filtered = filtered.filter((p) => getProviderRatingAvg(p) > 0);
      if (perfLeastCancel && !perfCancelCounts) {
        filtered = [];
      } else {
        const criteria = [];
        if (perfMostExecuted) criteria.push((p) => getExecutedCount(p));
        if (perfTopRated) criteria.push((p) => getProviderRatingAvg(p));
        if (perfLeastCancel) criteria.push((p) => -getProviderCancelRate(p));
        const scores = new Map(filtered.map((p) => [p.id, 0]));
        criteria.forEach((valueOf) => {
          const values = filtered.map(valueOf);
          const min = Math.min(...values);
          const span = Math.max(...values) - min || 1;
          filtered.forEach((p, i) => scores.set(p.id, scores.get(p.id) + (values[i] - min) / span));
        });
        filtered = [...filtered].sort((a, b) => scores.get(b.id) - scores.get(a.id));
      }
    }

    if (monthlyRank !== 'none') {
      filtered = monthlyPerf ? rankMonthly(filtered, monthlyRank, monthlyPerf) : [];
    }

    setFilteredProviders(filtered);
  };

  const buildProviderExportColumns = () => [
    { header: 'الاسم', value: (p) => [p.firstName, p.lastName].filter(Boolean).join(' ') || p.name || '' },
    { header: 'اسم المنشأة', value: (p) => p.shopName || '' },
    { header: 'الجوال', value: (p) => formatPhoneForExport(p.phone) },
    { header: 'المدينة', value: (p) => providerCityName(p) },
    { header: 'حالة الاعتماد', value: (p) => APPROVAL_STATUS_LABELS[p.approvalStatus] || p.approvalStatus || '' },
    { header: 'موثّق', value: (p) => (p.isVerifiedProvider === true ? 'نعم' : 'لا') },
    { header: 'طلبات منفذة', value: (p) => getExecutedCount(p) },
    { header: 'التقييم', value: (p) => { const avg = getProviderRatingAvg(p); return avg > 0 ? Number(avg.toFixed(1)) : null; } },
    { header: 'الرصيد', value: (p) => Number(p.wallet?.balance) || 0 },
  ];

  const getMonthlyStats = (p) => monthlyPerf?.[String(p.id)] || null;

  const getExecutedCount = (p) => executedOrdersCounts[String(p.id)] || 0;
  const getProviderRatingAvg = (p) => {
    const r = p?.rating;
    const n = Number(typeof r === 'object' && r ? r.average : r);
    return Number.isFinite(n) ? n : 0;
  };
  const getProviderCancelCount = (p) => perfCancelCounts?.[String(p.id)]?.count || 0;
  /** نسبة الإلغاء من المزود = إلغاءات ÷ (منفّذ + إلغاءات) — أعدل من العدد الخام */
  const getProviderCancelRate = (p) => {
    const c = getProviderCancelCount(p);
    const total = c + getExecutedCount(p);
    return total > 0 ? c / total : 0;
  };

  const handleStatusChange = async (providerId, newStatus) => {
    try {
      await updateProviderStatus(providerId, newStatus);
      setProviders((prev) =>
        prev.map((p) => (p.id === providerId ? { ...p, approvalStatus: newStatus, suspension: null } : p))
      );
      setSelectedProvider(null);
      alert(`تم ${newStatus === 'approved' ? 'قبول' : newStatus === 'rejected' ? 'رفض' : 'إعادة'} المزود بنجاح`);
    } catch (error) {
      console.error('Error updating provider status:', error);
      alert('فشل تحديث حالة المزود');
    }
  };

  const handleConfirmSuspend = async () => {
    if (!suspendForm?.provider) return;
    const reason = String(suspendForm.reason || '').trim();
    if (!reason) {
      alert('اكتب سبب الإيقاف — يظهر للمزود في التطبيق');
      return;
    }
    const { provider } = suspendForm;
    if ((provider.isBusy || provider.activeRequestId)
      && !window.confirm('المزود لديه طلب نشط الآن. الإيقاف يمنعه من الطلبات الجديدة فقط، والطلب الحالي يبقى معه. متابعة؟')) {
      return;
    }
    setSuspending(true);
    try {
      const days = suspendForm.days ? Number(suspendForm.days) : null;
      const { suspension } = await suspendProvider(provider.id, { reason, days });
      setProviders((prev) => prev.map((p) => (p.id === provider.id
        ? { ...p, approvalStatus: 'suspended', status: 'suspended', isOnline: false, suspension }
        : p)));
      setSuspendForm(null);
      alert('تم إيقاف المزود مؤقتاً');
    } catch (error) {
      console.error('Suspend provider error:', error);
      alert(error?.message || 'فشل إيقاف المزود');
    } finally {
      setSuspending(false);
    }
  };

  const handleRevokeDevices = async (provider) => {
    const name = provider.fullName || provider.firstName || 'المزود';
    if (!window.confirm(`إخراج كل الأجهزة من حساب ${name}؟\nيخرج أي جوال داخل على الحساب، ولا يصله رنين ولا إشعارات حتى يدخل صاحبه من جديد برمز التحقق.`)) return;
    try {
      await revokeProviderDevices(provider.id);
      alert('تم: الأجهزة الحديثة تخرج فوراً، والنسخ القديمة خلال ساعة كحد أقصى');
    } catch (error) {
      console.error('Revoke devices error:', error);
      alert(error?.message || 'تعذر إخراج الأجهزة');
    }
  };

  const handleLiftSuspension = async (provider) => {
    if (!window.confirm(`رفع الإيقاف عن ${provider.fullName || provider.firstName || 'المزود'} وإعادته معتمداً؟`)) return;
    try {
      await liftProviderSuspension(provider.id);
      setProviders((prev) => prev.map((p) => (p.id === provider.id
        ? { ...p, approvalStatus: 'approved', status: 'approved', suspension: null }
        : p)));
      alert('تم رفع الإيقاف');
    } catch (error) {
      console.error('Lift suspension error:', error);
      alert(error?.message || 'فشل رفع الإيقاف');
    }
  };

  const formatSuspensionUntil = (suspension) => {
    if (!suspension?.until) return 'حتى الرفع اليدوي';
    const d = new Date(suspension.until);
    return Number.isNaN(d.getTime())
      ? ''
      : `حتى ${d.toLocaleString('ar-SA-u-ca-gregory', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
  };

  const handleApproveProviderAndAllServices = async () => {
    if (!selectedProvider) return;
    if (!window.confirm('سيتم قبول المزود واعتماد جميع خدماته دفعة واحدة. هل تريد المتابعة؟')) return;
    setApprovingAll(true);
    try {
      await approveProviderWithAllServices(selectedProvider.id);
      await Promise.all([fetchProviders(), refreshSelectedProvider()]);
      alert('تم', 'تم قبول المزود وجميع خدماته بنجاح');
    } catch (error) {
      console.error('Approve all error:', error);
      alert('خطأ', 'تعذر تنفيذ القبول الشامل');
    } finally {
      setApprovingAll(false);
    }
  };

  // قبول سريع من قائمة المزودين — يقبل المزود + جميع خدماته دفعة واحدة
  const handleQuickApproveAll = async (providerId) => {
    if (!window.confirm('سيتم قبول المزود واعتماد جميع خدماته دفعة واحدة. هل تريد المتابعة؟')) return;
    try {
      const result = await approveProviderWithAllServices(providerId);
      await fetchProviders();
      if (selectedProvider?.id === providerId) {
        await refreshSelectedProvider();
      } else if (result?.services) {
        setProviders((prev) =>
          prev.map((p) =>
            p.id === providerId
              ? { ...p, approvalStatus: 'approved', status: 'approved', services: result.services }
              : p
          )
        );
      }
      alert('تم قبول المزود وجميع خدماته بنجاح');
    } catch (error) {
      console.error('Quick approve all error:', error);
      alert('فشل قبول المزود');
    }
  };

  const handleRepairApprovedServices = async () => {
    if (
      !window.confirm(
        'سيتم اعتماد جميع الخدمات للمزودين المعتمدين مسبقاً وخدماتهم ما زالت «قيد المراجعة». هل تريد المتابعة؟'
      )
    ) {
      return;
    }
    setRepairingServices(true);
    try {
      const result = await repairApprovedProvidersPendingServices();
      await fetchProviders();
      if (selectedProvider) await refreshSelectedProvider();
      alert(
        `تمت المزامنة\n\n` +
          `عدد المزودين المفحوصين: ${result.scanned}\n` +
          `عدد المزودين الذين تم إصلاح خدماتهم: ${result.fixed}`
      );
    } catch (error) {
      console.error('Repair approved services error:', error);
      alert('فشل مزامنة خدمات المزودين المعتمدين');
    } finally {
      setRepairingServices(false);
    }
  };

  const toggleProviderType = async (providerId) => {
    try {
      const provider = providers.find(p => p.id === providerId);
      const newType = provider.type === 'vip' ? 'general' : 'vip';
      const providerRef = doc(db, 'providers', providerId);
      const now = new Date().toISOString();
      await updateDoc(providerRef, {
        type: newType,
        updatedAt: now
      });

      const updatedProviders = providers.map(p =>
        p.id === providerId ? { ...p, type: newType, updatedAt: now } : p
      );
      setProviders(updatedProviders);

      if (selectedProvider && selectedProvider.id === providerId) {
        setSelectedProvider(prev => ({ ...prev, type: newType, updatedAt: now }));
      }
    } catch (error) {
      console.error('Error updating provider type:', error);
      alert('فشل تحديث نوع المزود');
    }
  };

  const toggleProviderActivation = async (providerId) => {
    try {
      const provider = providers.find(p => p.id === providerId);
      const newStatus = provider.isActive === false ? true : false;
      const providerRef = doc(db, 'providers', providerId);
      await updateDoc(providerRef, {
        isActive: newStatus,
        updatedAt: new Date().toISOString()
      });
      setProviders(providers.map(p => p.id === providerId ? { ...p, isActive: newStatus, updatedAt: new Date().toISOString() } : p));
    } catch (error) {
      console.error('Error updating provider activation:', error);
      alert('فشل تحديث تفعيل المزود');
    }
  };

  // Groups Management Functions
  const handleCreateGroup = async () => {
    try {
      if (!groupFormData.name.trim()) {
        alert('يرجى إدخال اسم المجموعة');
        return;
      }
      await createProviderGroup(groupFormData);
      await fetchGroups();
      setIsGroupModalOpen(false);
      setGroupFormData({
        name: '',
        description: '',
        color: '#6366F1',
        icon: 'users',
        isVip: false,
        priority: 0,
      });
      alert('تم إنشاء المجموعة بنجاح');
    } catch (error) {
      console.error('Error creating group:', error);
      alert('فشل إنشاء المجموعة');
    }
  };

  const handleUpdateGroup = async () => {
    try {
      if (!selectedGroup || !groupFormData.name.trim()) {
        alert('يرجى إدخال اسم المجموعة');
        return;
      }
      await updateProviderGroup(selectedGroup.id, groupFormData);
      await fetchGroups();
      setIsGroupModalOpen(false);
      setSelectedGroup(null);
      setGroupFormData({
        name: '',
        description: '',
        color: '#6366F1',
        icon: 'users',
        isVip: false,
        priority: 0,
      });
      alert('تم تحديث المجموعة بنجاح');
    } catch (error) {
      console.error('Error updating group:', error);
      alert('فشل تحديث المجموعة');
    }
  };

  const handleDeleteGroup = async (groupId) => {
    if (!confirm('هل أنت متأكد من حذف هذه المجموعة؟ سيتم إزالة جميع المزوّدين من المجموعة.')) {
      return;
    }
    try {
      await deleteProviderGroup(groupId);
      await fetchGroups();
      await fetchProviders();
      alert('تم حذف المجموعة بنجاح');
    } catch (error) {
      console.error('Error deleting group:', error);
      alert('فشل حذف المجموعة');
    }
  };

  const handleAssignToGroup = async (groupId) => {
    if (selectedProvidersForGroup.length === 0) {
      alert('يرجى اختيار مزودين للتعيين');
      return;
    }
    try {
      const providerIds = selectedProvidersForGroup.map(p => p.id);
      await assignProvidersToGroup(providerIds, groupId || null);
      await fetchProviders();
      await fetchGroups();
      setSelectedProvidersForGroup([]);
      setIsAssignGroupModalOpen(false);
      alert('تم تعيين المزوّدين بنجاح');
    } catch (error) {
      console.error('Error assigning providers to group:', error);
      alert('فشل تعيين المزوّدين');
    }
  };

  const handleRemoveFromGroup = async (providerId) => {
    try {
      await removeProviderFromGroup(providerId);
      await fetchProviders();
      await fetchGroups();
      alert('تم إزالة المزود من المجموعة بنجاح');
    } catch (error) {
      console.error('Error removing provider from group:', error);
      alert('فشل إزالة المزود من المجموعة');
    }
  };


  const openGroupModal = (group = null) => {
    if (group) {
      setSelectedGroup(group);
      setGroupFormData({
        name: group.name || '',
        description: group.description || '',
        color: group.color || '#6366F1',
        icon: group.icon || 'users',
        isVip: group.isVip || false,
        priority: group.priority || 0,
      });
    } else {
      setSelectedGroup(null);
      setGroupFormData({
        name: '',
        description: '',
        color: '#6366F1',
        icon: 'users',
        isVip: false,
        priority: 0,
      });
    }
    setIsGroupModalOpen(true);
  };

  const getStatusBadge = (status) => {
    const badges = {
      pending: { text: 'قيد المراجعة', color: 'bg-yellow-100 text-yellow-700', icon: Clock },
      approved: { text: 'موافق عليه', color: 'bg-green-100 text-green-700', icon: CheckCircle },
      rejected: { text: 'مرفوض', color: 'bg-red-100 text-red-700', icon: XCircle },
      suspended: { text: 'موقوف مؤقتاً', color: 'bg-orange-100 text-orange-700', icon: PauseCircle },
    };
    return badges[status] || { text: status, color: 'bg-gray-100 text-gray-700', icon: Clock };
  };

  const getTypeBadge = (type) => {
    const badges = {
      vip: { text: 'VIP', color: 'bg-purple-100 text-purple-700', icon: Star },
      general: { text: 'عام', color: 'bg-blue-100 text-blue-700', icon: UserCheck },
    };
    return badges[type] || { text: 'عام', color: 'bg-blue-100 text-blue-700', icon: UserCheck };
  };

  const getGroupBadge = (groupId) => {
    const group = groups.find(g => g.id === groupId);
    if (!group) return null;
    return {
      text: group.name,
      color: group.color || '#6366F1',
      isVip: group.isVip || false,
    };
  };

  const handleRepairDuplicates = async () => {
    if (!window.confirm('سيتم فحص جميع المزودين ودمج السجلات المكررة حسب رقم الجوال. هل تريد المتابعة؟')) return;
    setRepairingDuplicates(true);
    try {
      const result = await repairDuplicateProviders();
      await fetchProviders();
      alert(
        `تم الإصلاح بنجاح\n\n` +
        `عدد السجلات المفحوصة: ${result.scanned}\n` +
        `مجموعات التكرار: ${result.duplicateGroups}\n` +
        `السجلات المدمجة: ${result.mergedRecords}\n` +
        `الطلبات التي تم تصحيحها: ${result.fixedRequests}`
      );
    } catch (error) {
      console.error('Repair duplicates error:', error);
      alert('فشل إصلاح التكرارات');
    } finally {
      setRepairingDuplicates(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-gray-500">جاري التحميل...</div>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-black text-gray-800 mb-2">إدارة المزودين</h1>
          <p className="text-gray-600">عرض وإدارة جميع مزودي الخدمة</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <button
            onClick={() => navigate('/admin/providers-map')}
            className="flex items-center gap-2 px-6 py-3 bg-teal-600 text-white rounded-lg hover:bg-teal-700 transition-all font-semibold shadow-md"
          >
            <MapPin size={20} />
            خريطة المزودين
          </button>
          <button
            onClick={() => navigate('/admin/provider-documents')}
            className="flex items-center gap-2 px-6 py-3 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-all font-semibold shadow-md"
          >
            <MessageCircle size={20} />
            إرسال وثائق واتساب
          </button>
          {hasAddPermission && (
            <button
              onClick={() => navigate('/admin/add-provider')}
              className="flex items-center gap-2 px-6 py-3 bg-teal-500 text-white rounded-lg hover:bg-teal-600 transition-all font-semibold shadow-md"
            >
              <Plus size={20} />
              إضافة مزود يدوياً
            </button>
          )}
          <button
            onClick={handleRepairDuplicates}
            disabled={repairingDuplicates}
            className="flex items-center gap-2 px-6 py-3 bg-amber-500 text-white rounded-lg hover:bg-amber-600 transition-all font-semibold shadow-md disabled:opacity-60"
          >
            <Tag size={20} />
            {repairingDuplicates ? 'جاري الإصلاح...' : 'إصلاح التكرار'}
          </button>
          <button
            onClick={handleRepairApprovedServices}
            disabled={repairingServices}
            className="flex items-center gap-2 px-6 py-3 bg-amber-500 text-white rounded-lg hover:bg-amber-600 transition-all font-semibold shadow-md disabled:opacity-60"
            title="اعتماد خدمات المزودين المعتمدين الذين ما زالت خدماتهم قيد المراجعة"
          >
            <CheckCircle size={20} />
            {repairingServices ? 'جاري المزامنة...' : 'مزامنة خدمات المعتمدين'}
          </button>
          <button
            onClick={() => setShowGroupsSection(!showGroupsSection)}
            className="flex items-center gap-2 px-6 py-3 bg-purple-500 text-white rounded-lg hover:bg-purple-600 transition-all font-semibold shadow-md"
          >
            <Users size={20} />
            {showGroupsSection ? 'إخفاء المجموعات' : 'إدارة المجموعات'}
          </button>
        </div>
      </div>

      {/* تبويب: قائمة المزودين | طلبات تعديل البروفايل */}
      <div className="flex gap-2 mb-6">
        <button
          type="button"
          onClick={() => setProvidersSection('list')}
          className={`px-5 py-2.5 rounded-xl font-bold transition-all ${providersSection === 'list' ? 'bg-teal-500 text-white shadow-md' : 'bg-white text-gray-600 hover:bg-gray-50 border border-gray-200'}`}
        >
          قائمة المزودين
        </button>
        <button
          type="button"
          onClick={() => setProvidersSection('profile_requests')}
          className={`px-5 py-2.5 rounded-xl font-bold transition-all ${providersSection === 'profile_requests' ? 'bg-teal-500 text-white shadow-md' : 'bg-white text-gray-600 hover:bg-gray-50 border border-gray-200'}`}
        >
          طلبات تعديل البروفايل
        </button>
      </div>

      {providersSection === 'profile_requests' ? (
        <ProviderProfileRequests />
      ) : (
        <>
          {/* Groups Management Section */}
          {showGroupsSection && (
            <div className="bg-white rounded-2xl shadow-lg p-6 mb-6">
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-2xl font-bold text-gray-800">إدارة المجموعات</h2>
                <button
                  onClick={() => openGroupModal()}
                  className="flex items-center gap-2 px-4 py-2 bg-teal-500 text-white rounded-lg hover:bg-teal-600 transition-all"
                >
                  <Plus size={18} />
                  إضافة مجموعة جديدة
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {groups.map((group) => (
                  <div
                    key={group.id}
                    className="border-2 border-gray-200 rounded-xl p-4 hover:border-purple-300 transition-all"
                    style={{ borderLeftColor: group.color, borderLeftWidth: '4px' }}
                  >
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <div
                          className="w-10 h-10 rounded-lg flex items-center justify-center text-white"
                          style={{ backgroundColor: group.color }}
                        >
                          <Users size={20} />
                        </div>
                        <div>
                          <h3 className="font-bold text-gray-800">{group.name}</h3>
                          {group.isVip && (
                            <span className="text-xs text-purple-600 font-semibold">VIP</span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => openGroupModal(group)}
                          className="p-1 text-blue-600 hover:bg-blue-50 rounded"
                        >
                          <Edit2 size={16} />
                        </button>
                        <button
                          onClick={() => handleDeleteGroup(group.id)}
                          className="p-1 text-red-600 hover:bg-red-50 rounded"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                    {group.description && (
                      <p className="text-sm text-gray-600 mb-2">{group.description}</p>
                    )}
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-gray-500">
                        عدد الأعضاء: <span className="font-semibold">{group.memberIds?.length || 0}</span>
                      </span>
                      <span className="text-gray-500">
                        الأولوية: <span className="font-semibold">{group.priority || 0}</span>
                      </span>
                    </div>
                  </div>
                ))}
                {groups.length === 0 && (
                  <div className="col-span-full text-center py-8 text-gray-500">
                    لا توجد مجموعات. قم بإضافة مجموعة جديدة.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Stats Cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 md:gap-6 mb-6">
            <div className="bg-white rounded-2xl p-4 md:p-6 shadow-lg">
              <div className="flex items-center justify-between mb-2">
                <UserCheck className="text-blue-500" size={20} />
                <span className="text-xs md:text-sm text-gray-600">إجمالي المزودين</span>
              </div>
              <p className="text-2xl md:text-3xl font-black text-gray-800">{providers.length}</p>
              <p className="text-[11px] text-gray-400 mt-1">كل الحسابات بما فيها غير المعتمدة</p>
            </div>
            <div className="bg-white rounded-2xl p-4 md:p-6 shadow-lg">
              <div className="flex items-center justify-between mb-2">
                <ShieldCheck className="text-indigo-500" size={20} />
                <span className="text-xs md:text-sm text-gray-600">معتمدون</span>
              </div>
              <p className="text-2xl md:text-3xl font-black text-gray-800">{approvedProvidersCount}</p>
              <p className="text-[11px] text-gray-400 mt-1">موافقة الإدارة فقط</p>
            </div>
            <div className="bg-white rounded-2xl p-4 md:p-6 shadow-lg">
              <div className="flex items-center justify-between mb-2">
                <CheckCircle className="text-green-500" size={20} />
                <span className="text-xs md:text-sm text-gray-600">نشطون</span>
              </div>
              <p className="text-2xl md:text-3xl font-black text-gray-800">
                {providerIdsWithCompletedOrders ? activeProvidersCount : '…'}
              </p>
              <p className="text-[11px] text-gray-400 mt-1">معتمدون ونفّذوا طلب واحد على الأقل</p>
            </div>
            <div className="bg-white rounded-2xl p-4 md:p-6 shadow-lg">
              <div className="flex items-center justify-between mb-2">
                <Star className="text-purple-500" size={20} />
                <span className="text-xs md:text-sm text-gray-600">مزودين VIP</span>
              </div>
              <p className="text-2xl md:text-3xl font-black text-gray-800">
                {providers.filter((p) => p.type === 'vip').length}
              </p>
            </div>
          </div>

          {/* Filters */}
          <div className="bg-white rounded-2xl shadow-lg p-4 md:p-6 mb-6 overflow-hidden">
            <div className="flex flex-col gap-3">
              <div className="relative w-full min-w-0">
                <Search className="absolute right-3 top-1/2 transform -translate-y-1/2 text-gray-400" size={20} />
                <input
                  type="text"
                  placeholder="ابحث عن مزود بالاسم أو رقم الجوال..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full pr-10 pl-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                />
              </div>
              {phoneLookupState === 'searching' && (
                <p className="text-xs text-gray-500">جاري البحث عن الرقم في كل المزودين…</p>
              )}
              {phoneLookupState === 'not_found' && (
                <p className="text-xs font-bold text-amber-700">
                  هذا الرقم غير مسجّل كمزود. إن كان سجّل للتو من التطبيق فلم يكتمل تسجيله — لا تضفه يدوياً قبل التأكد معه.
                </p>
              )}

              <ExportButtons baseName="providers" columns={buildProviderExportColumns} rows={filteredProviders} className="justify-end" />

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                <select
                  value={verifiedFilter}
                  onChange={(e) => setVerifiedFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">الموثقون وغير الموثقين</option>
                  <option value="verified">مزودون موثقون</option>
                  <option value="not_verified">غير موثقين</option>
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع الحالات</option>
                  <option value="pending">قيد المراجعة</option>
                  <option value="approved">موافق عليه</option>
                  <option value="rejected">مرفوض</option>
                  <option value="suspended">موقوف مؤقتاً</option>
                </select>
                <select
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع الأنواع</option>
                  <option value="vip">VIP</option>
                  <option value="general">عام</option>
                </select>
                <select
                  value={groupFilter}
                  onChange={(e) => setGroupFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع المجموعات</option>
                  <option value="no-group">بدون مجموعة</option>
                  {groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
                <select
                  value={serviceFilter}
                  onChange={(e) => setServiceFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع الخدمات</option>
                  {getServiceFilterOptions().map((service) => (
                    <option key={service.id} value={service.id}>
                      {service.name}
                    </option>
                  ))}
                </select>
                <select
                  value={cityFilter}
                  onChange={(e) => setCityFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع مدن العمل</option>
                  {SAUDI_CITIES.map((city) => (
                    <option key={city.value} value={city.value}>
                      {city.label}
                    </option>
                  ))}
                </select>
                <div className="relative min-w-0">
                  <select
                    value={cancelFreqFilter}
                    onChange={(e) => setCancelFreqFilter(e.target.value)}
                    className={`w-full min-w-0 px-4 py-3 border-2 rounded-lg focus:outline-none text-sm md:text-base ${cancelFreqFilter !== 'all' ? 'border-rose-400 bg-rose-50 text-rose-800 font-bold' : 'border-gray-200 focus:border-teal-400'}`}
                  >
                    <option value="all">كثيرو الإلغاء — الكل</option>
                    <option value="7">ألغى ٣ مرات فأكثر خلال أسبوع</option>
                    <option value="30">ألغى ٣ مرات فأكثر خلال شهر</option>
                  </select>
                  {loadingCancelCounts && (
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-rose-600">جاري الحساب…</span>
                  )}
                </div>
                <select
                  value={nationalityFilter}
                  onChange={(e) => setNationalityFilter(e.target.value)}
                  className="w-full min-w-0 px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm md:text-base"
                >
                  <option value="all">جميع الجنسيات</option>
                  <option value="unset">بدون جنسية</option>
                  {NATIONALITIES.map((n) => (
                    <option key={n.value} value={n.value}>
                      {n.label}
                    </option>
                  ))}
                </select>
                <div className="flex items-center gap-2 px-4 py-3 bg-red-50 rounded-lg border border-red-100 sm:col-span-2 lg:col-span-1 xl:col-span-2 min-w-0">
                  <input
                    type="checkbox"
                    id="lowBalance"
                    checked={lowBalanceFilter}
                    onChange={(e) => setLowBalanceFilter(e.target.checked)}
                    className="w-4 h-4 flex-shrink-0 text-red-600 rounded focus:ring-red-500 cursor-pointer"
                  />
                  <label htmlFor="lowBalance" className="text-sm font-bold text-red-700 cursor-pointer truncate">
                    رصيد منخفض — نفّذوا طلبات (يكفي {LOW_BALANCE_LABEL})
                  </label>
                  {lowBalanceFilter && loadingExecutedOrdersFilter && (
                    <Loader2 size={14} className="animate-spin text-red-600 flex-shrink-0" />
                  )}
                  {lowBalanceFilter && !loadingExecutedOrdersFilter && (
                    <span className="text-xs font-semibold text-red-600 bg-white px-2 py-0.5 rounded-full border border-red-100 flex-shrink-0">
                      {filteredProviders.length}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 px-4 py-3 bg-teal-50 rounded-lg border border-teal-100 sm:col-span-2 lg:col-span-1 xl:col-span-2 min-w-0">
                  <input
                    type="checkbox"
                    id="executedOrders"
                    checked={executedOrdersFilter}
                    onChange={(e) => setExecutedOrdersFilter(e.target.checked)}
                    className="w-4 h-4 flex-shrink-0 text-teal-600 rounded focus:ring-teal-500 cursor-pointer"
                  />
                  <label htmlFor="executedOrders" className="text-sm font-bold text-teal-800 cursor-pointer truncate">
                    مزودون سبق لهم تنفيذ طلبات
                  </label>
                  {loadingExecutedOrdersFilter && (
                    <Loader2 size={14} className="animate-spin text-teal-600 flex-shrink-0" />
                  )}
                  {executedOrdersFilter && !loadingExecutedOrdersFilter && (
                    <span className="text-xs font-semibold text-teal-700 bg-white px-2 py-0.5 rounded-full border border-teal-100 flex-shrink-0">
                      {filteredProviders.length}
                    </span>
                  )}
                </div>
                <div className="sm:col-span-2 lg:col-span-3 xl:col-span-4 flex flex-wrap items-center gap-2 px-4 py-3 bg-indigo-50 rounded-lg border border-indigo-100 min-w-0">
                  <span className="text-sm font-black text-indigo-900 ml-1">الأداء (تعمل معاً):</span>
                  {[
                    { id: 'perfMostExecuted', label: 'الأكثر تنفيذاً', on: perfMostExecuted, set: setPerfMostExecuted },
                    { id: 'perfLeastCancel', label: 'الأقل إلغاءً (من المزود)', on: perfLeastCancel, set: setPerfLeastCancel },
                    { id: 'perfTopRated', label: 'الأعلى تقييماً', on: perfTopRated, set: setPerfTopRated },
                  ].map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => f.set(!f.on)}
                      className={`px-3 py-1.5 rounded-full text-sm font-bold border transition-all ${
                        f.on ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                      }`}
                    >
                      {f.on ? '✓ ' : ''}{f.label}
                    </button>
                  ))}
                  {(loadingPerfCancel || (perfMostExecuted && loadingExecutedOrdersFilter)) && (
                    <Loader2 size={14} className="animate-spin text-indigo-600" />
                  )}
                  {(perfMostExecuted || perfLeastCancel || perfTopRated) && (
                    <span className="text-xs font-semibold text-indigo-700 bg-white px-2 py-0.5 rounded-full border border-indigo-100">
                      {filteredProviders.length}
                    </span>
                  )}
                </div>
                <div className="sm:col-span-2 lg:col-span-3 xl:col-span-4 flex flex-wrap items-center gap-2 px-4 py-3 bg-emerald-50 rounded-lg border border-emerald-100 min-w-0">
                  <span className="text-sm font-black text-emerald-900 ml-1">ترتيب الشهر (آخر 30 يوم):</span>
                  {[
                    { id: 'topRated', label: `أعلى ${MONTHLY_RANK_LIMIT} تقييماً`, tone: 'good' },
                    { id: 'bestPerf', label: `أفضل ${MONTHLY_RANK_LIMIT}: تنفيذ عالٍ وإلغاء قليل`, tone: 'good' },
                    { id: 'worst', label: `أسوأ ${MONTHLY_RANK_LIMIT}: تقييم ضعيف وإلغاء عالٍ`, tone: 'bad' },
                  ].map((f) => {
                    const on = monthlyRank === f.id;
                    const onCls = f.tone === 'bad' ? 'bg-rose-600 text-white border-rose-600' : 'bg-emerald-600 text-white border-emerald-600';
                    const offCls = f.tone === 'bad'
                      ? 'bg-white text-rose-700 border-rose-200 hover:bg-rose-50'
                      : 'bg-white text-emerald-800 border-emerald-200 hover:bg-emerald-100';
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setMonthlyRank(on ? 'none' : f.id)}
                        className={`px-3 py-1.5 rounded-full text-sm font-bold border transition-all ${on ? onCls : offCls}`}
                      >
                        {on ? '✓ ' : ''}{f.label}
                      </button>
                    );
                  })}
                  {loadingMonthlyPerf && <Loader2 size={14} className="animate-spin text-emerald-600" />}
                  {monthlyRank !== 'none' && !loadingMonthlyPerf && (
                    <span className="text-xs font-semibold text-emerald-700 bg-white px-2 py-0.5 rounded-full border border-emerald-100">
                      {filteredProviders.length}
                    </span>
                  )}
                  {monthlyRank !== 'none' && (
                    <span className="w-full text-xs text-emerald-800">
                      الإلغاء يشمل إلغاء المزود وإلغاء العميل بعد تعيين المزود. الترتيب من الأعلى للأقل، ويطبَّق على نتيجة الفلاتر الأخرى (الحالة، المدينة…).
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 px-4 py-3 bg-orange-50 rounded-lg border border-orange-100 sm:col-span-2 lg:col-span-1 xl:col-span-2 min-w-0">
                  <input
                    type="checkbox"
                    id="locationIssue"
                    checked={locationIssueFilter}
                    onChange={(e) => setLocationIssueFilter(e.target.checked)}
                    className="w-4 h-4 flex-shrink-0 text-orange-600 rounded focus:ring-orange-500 cursor-pointer"
                  />
                  <label htmlFor="locationIssue" className="text-sm font-bold text-orange-800 cursor-pointer truncate">
                    مشكلة تتبع الموقع — بدون «دائماً» أو موقع قديم
                  </label>
                  {locationIssueFilter && (
                    <span className="text-xs font-semibold text-orange-700 bg-white px-2 py-0.5 rounded-full border border-orange-100 flex-shrink-0">
                      {filteredProviders.length}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Providers List */}
          <div className="bg-white rounded-2xl shadow-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="px-4 py-4 text-center text-sm font-semibold text-gray-700">#</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">المزود</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">الرصيد</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">الخدمات</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">المجموعة</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">النوع</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">الحالة</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">التفعيل</th>
                    <th className="px-6 py-4 text-right text-sm font-semibold text-gray-700">التاريخ</th>
                    <th className="px-6 py-4 text-center text-sm font-semibold text-gray-700">الإجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-200">
                  {filteredProviders.length === 0 ? (
                    <tr>
                      <td colSpan="10" className="px-6 py-12 text-center text-gray-500">
                        {loadingExecutedOrdersFilter
                          ? 'جاري تحميل المزودين الذين نفّذوا طلبات...'
                          : executedOrdersFilter
                            ? 'لا يوجد مزودون نفّذوا طلباً فعلياً'
                            : lowBalanceFilter
                              ? `لا يوجد مزودون نفّذوا طلبات ورصيدهم يكفي ${LOW_BALANCE_LABEL}`
                              : locationIssueFilter
                                ? 'لا يوجد مزودون معتمدون بمشكلة في تتبع الموقع'
                                : 'لا توجد نتائج'}
                      </td>
                    </tr>
                  ) : (
                    filteredProviders.map((provider, index) => {
                      // استخدام approvalStatus بدلاً من status (status قد يكون "online"/"offline")
                      const approvalStatus = provider.approvalStatus || provider.status;
                      const statusBadge = getStatusBadge(approvalStatus);
                      const typeBadge = getTypeBadge(provider.type);
                      const groupBadge = getGroupBadge(provider.groupId);
                      const StatusIcon = statusBadge.icon;
                      const TypeIcon = typeBadge.icon;
                      const walletBalance = resolveProviderWalletBalance(provider);
                      const remainingServices = countProviderRemainingServices(provider, pricingSettings);
                      const isLowBalance = isLowWalletBalance(provider, LOW_BALANCE_SERVICE_THRESHOLD, pricingSettings);
                      const executedOrdersCount = executedOrdersCounts[String(provider.id)] || 0;
                      const locationIssue = inferLocationTrackingIssue(provider);
                      return (
                        <tr key={provider.id} className="hover:bg-gray-50">
                          <td className="px-4 py-4 text-center">
                            <span className="inline-flex min-w-8 h-8 items-center justify-center rounded-full bg-gray-100 text-sm font-black text-gray-700">
                              {new Intl.NumberFormat('ar-SA').format(index + 1)}
                            </span>
                          </td>
                          <td className="px-6 py-4">
                            <div>
                              <div className="flex items-center gap-2">
                                <p className="font-semibold text-gray-800">
                                  {provider.firstName} {provider.lastName}
                                </p>
                                {provider.registrationMethod === 'phone_otp' && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                                    <Phone size={10} className="ml-1" />
                                    OTP
                                  </span>
                                )}
                                {cancelFreqFilter !== 'all' && (cancelCounts[String(provider.id)]?.count || 0) > 0 && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-rose-100 text-rose-800">
                                    ألغى {cancelCounts[String(provider.id)].count} مرات خلال {cancelFreqFilter === '7' ? 'أسبوع' : 'شهر'}
                                  </span>
                                )}
                                {executedOrdersCount > 0 && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-teal-100 text-teal-800">
                                    نفّذ {executedOrdersCount} طلب
                                  </span>
                                )}
                                {perfTopRated && getProviderRatingAvg(provider) > 0 && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-amber-100 text-amber-800">
                                    ★ {getProviderRatingAvg(provider).toFixed(1)}
                                  </span>
                                )}
                                {monthlyRank !== 'none' && getMonthlyStats(provider) && (() => {
                                  const ms = getMonthlyStats(provider);
                                  return (
                                    <span className="inline-flex flex-wrap items-center gap-1 px-2 py-0.5 rounded text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-100">
                                      <span>#{index + 1}</span>
                                      {ms.ratingCount > 0 && (
                                        <span>· ★ {(ms.ratingSum / ms.ratingCount).toFixed(1)} ({ms.ratingCount})</span>
                                      )}
                                      <span>· نفّذ {ms.completed}</span>
                                      <span className={ms.providerCancels ? 'text-rose-700' : ''}>· ألغى {ms.providerCancels}</span>
                                      <span className={ms.customerCancels ? 'text-rose-700' : ''}>· ألغى العميل {ms.customerCancels}</span>
                                    </span>
                                  );
                                })()}
                                {perfLeastCancel && perfCancelCounts && (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-rose-50 text-rose-700">
                                    ألغى {getProviderCancelCount(provider)} ({Math.round(getProviderCancelRate(provider) * 100)}٪)
                                  </span>
                                )}
                                {locationIssue && (
                                  <span
                                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-bold bg-orange-100 text-orange-800"
                                    title={locationIssue.hint}
                                  >
                                    <ShieldAlert size={10} />
                                    {locationIssue.label}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-2 mt-1 text-sm text-gray-500">
                                <Phone size={14} />
                                <span className="font-medium">{provider.phone}</span>
                              </div>
                              {provider.email ? (
                                <div className="flex items-center gap-2 mt-1 text-sm text-gray-500">
                                  <Mail size={14} />
                                  <span>{provider.email}</span>
                                </div>
                              ) : (
                                <div className="flex items-center gap-2 mt-1 text-xs text-gray-400 italic">
                                  <Mail size={12} />
                                  <span>لا يوجد بريد إلكتروني</span>
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="px-6 py-4">
                            <span
                              className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold ${
                                isLowBalance
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-emerald-50 text-emerald-700'
                              }`}
                            >
                              {remainingServices} خدمات
                            </span>
                            <span className="block mt-1 text-xs text-gray-500">
                              {walletBalance.toFixed(2)} ر.س
                            </span>
                          </td>
                          <td className="px-6 py-4">
                            <div className="flex flex-wrap gap-2">
                              {(() => {
                                const serviceList = getProviderServiceList(provider);

                                return serviceList.map((service) => {
                                  const serviceId = String(service.id || '');
                                  const serviceName = getServiceNameById(serviceId);

                                  const statusColors = {
                                    approved: 'bg-green-100 text-green-700',
                                    pending: 'bg-yellow-100 text-yellow-700',
                                    rejected: 'bg-red-100 text-red-700',
                                  };

                                  return (
                                    <span
                                      key={serviceId}
                                      className={`px-2 py-1 ${statusColors[service.status] || 'bg-gray-100 text-gray-700'} text-xs rounded-full`}
                                      title={`حالة: ${service.status === 'approved' ? 'مقبولة' : service.status === 'pending' ? 'قيد المراجعة' : 'مرفوضة'}`}
                                    >
                                      {serviceName}
                                    </span>
                                  );
                                });
                              })()}
                            </div>
                          </td>
                          <td className="px-6 py-4">
                            {groupBadge ? (
                              <span
                                className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold text-white"
                                style={{ backgroundColor: groupBadge.color }}
                              >
                                <Tag size={12} />
                                {groupBadge.text}
                              </span>
                            ) : (
                              <span className="text-sm text-gray-400">بدون مجموعة</span>
                            )}
                          </td>
                          <td className="px-6 py-4">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleProviderType(provider.id);
                              }}
                              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold transition-all hover:opacity-80 ${typeBadge.color}`}
                              title="تبديل النوع (VIP / عام)"
                            >
                              <TypeIcon size={14} />
                              {typeBadge.text}
                            </button>
                          </td>
                          <td className="px-6 py-4">
                            <span
                              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold ${statusBadge.color}`}
                            >
                              <StatusIcon size={14} />
                              {statusBadge.text}
                            </span>
                            {approvalStatus === 'suspended' && provider.suspension && (
                              <div className="mt-1 text-[11px] text-orange-700 max-w-[180px]" title={provider.suspension.reason || ''}>
                                <div>{formatSuspensionUntil(provider.suspension)}</div>
                                <div className="truncate text-gray-500">{provider.suspension.reason}</div>
                              </div>
                            )}
                          </td>
                          <td className="px-6 py-4">
                            <button
                              onClick={() => toggleProviderActivation(provider.id)}
                              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold transition-all ${provider.isActive !== false
                                ? 'bg-green-100 text-green-700 hover:bg-green-200'
                                : 'bg-red-100 text-red-700 hover:bg-red-200'
                                }`}
                            >
                              <Power size={14} />
                              {provider.isActive !== false ? 'نشط' : 'معطل'}
                            </button>
                          </td>
                          <td className="px-6 py-4 text-sm text-gray-600">
                            {provider.createdAt
                              ? (() => {
                                const date = new Date(provider.createdAt);
                                return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy', { locale: ar });
                              })()
                              : '-'}
                          </td>
                          <td className="px-6 py-4">
                            <div className="flex items-center justify-center gap-2">
                              <button
                                onClick={() => setSelectedProvider(provider)}
                                className="p-2 text-green-600 hover:bg-green-50 rounded-lg"
                                title="عرض التفاصيل"
                              >
                                <Eye size={18} />
                              </button>
                              <button
                                onClick={() => {
                                  setSelectedProvidersForGroup([provider]);
                                  setIsAssignGroupModalOpen(true);
                                }}
                                className="p-2 text-purple-600 hover:bg-purple-50 rounded-lg"
                                title="تعيين لمجموعة"
                              >
                                <Users size={18} />
                              </button>
                              {provider.groupId && (
                                <button
                                  onClick={() => handleRemoveFromGroup(provider.id)}
                                  className="p-2 text-red-600 hover:bg-red-50 rounded-lg"
                                  title="إزالة من المجموعة"
                                >
                                  <X size={18} />
                                </button>
                              )}
                              {(() => {
                                // استخدام approvalStatus بدلاً من status
                                const approvalStatus = provider.approvalStatus || provider.status;
                                return (
                                  <>
                                    {approvalStatus === 'pending' && (
                                      <>
                                        <button
                                          onClick={() => handleQuickApproveAll(provider.id)}
                                          className="inline-flex items-center gap-1.5 min-w-[88px] justify-center px-3 py-2 bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 shadow-sm transition-all text-xs font-bold"
                                          title="قبول المزود وجميع خدماته دفعة واحدة"
                                        >
                                          <CheckCircle size={14} />
                                          قبول
                                        </button>
                                        <button
                                          onClick={() => handleStatusChange(provider.id, 'rejected')}
                                          className="inline-flex items-center gap-1.5 min-w-[88px] justify-center px-3 py-2 bg-rose-600 text-white rounded-xl hover:bg-rose-700 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <XCircle size={14} />
                                          رفض
                                        </button>
                                      </>
                                    )}
                                    {approvalStatus === 'approved' && (
                                      <>
                                        <button
                                          onClick={() => handleStatusChange(provider.id, 'rejected')}
                                          className="inline-flex items-center gap-1.5 min-w-[88px] justify-center px-3 py-2 bg-rose-600 text-white rounded-xl hover:bg-rose-700 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <XCircle size={14} />
                                          رفض
                                        </button>
                                        <button
                                          onClick={() => setSuspendForm({ provider, reason: '', days: '3' })}
                                          className="inline-flex items-center gap-1.5 min-w-[110px] justify-center px-3 py-2 bg-orange-600 text-white rounded-xl hover:bg-orange-700 shadow-sm transition-all text-xs font-bold"
                                          title="إيقاف استقبال الطلبات ومنع أي تعديل على الحساب أو المستندات"
                                        >
                                          <PauseCircle size={14} />
                                          إيقاف مؤقت
                                        </button>
                                        <button
                                          onClick={() => handleStatusChange(provider.id, 'pending')}
                                          className="inline-flex items-center gap-1.5 min-w-[110px] justify-center px-3 py-2 bg-amber-500 text-white rounded-xl hover:bg-amber-600 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <Clock size={14} />
                                          إعادة للمراجعة
                                        </button>
                                      </>
                                    )}
                                    {approvalStatus === 'suspended' && (
                                      <>
                                        <button
                                          onClick={() => handleLiftSuspension(provider)}
                                          className="inline-flex items-center gap-1.5 min-w-[110px] justify-center px-3 py-2 bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <CheckCircle size={14} />
                                          رفع الإيقاف
                                        </button>
                                        <button
                                          onClick={() => handleStatusChange(provider.id, 'rejected')}
                                          className="inline-flex items-center gap-1.5 min-w-[88px] justify-center px-3 py-2 bg-rose-600 text-white rounded-xl hover:bg-rose-700 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <XCircle size={14} />
                                          رفض
                                        </button>
                                      </>
                                    )}
                                    {(approvalStatus === 'approved' || approvalStatus === 'suspended') && (
                                      <button
                                        onClick={() => handleRevokeDevices(provider)}
                                        className="inline-flex items-center gap-1.5 min-w-[110px] justify-center px-3 py-2 bg-slate-700 text-white rounded-xl hover:bg-slate-800 shadow-sm transition-all text-xs font-bold"
                                        title="يُخرج أي جوال داخل على هذا الحساب ويوقف إشعاراته — لمن يتشارك حسابه"
                                      >
                                        <LogOut size={14} />
                                        إخراج كل الأجهزة
                                      </button>
                                    )}
                                    {approvalStatus === 'rejected' && (
                                      <>
                                        <button
                                          onClick={() => handleQuickApproveAll(provider.id)}
                                          className="inline-flex items-center gap-1.5 min-w-[88px] justify-center px-3 py-2 bg-emerald-600 text-white rounded-xl hover:bg-emerald-700 shadow-sm transition-all text-xs font-bold"
                                          title="قبول المزود وجميع خدماته دفعة واحدة"
                                        >
                                          <CheckCircle size={14} />
                                          قبول
                                        </button>
                                        <button
                                          onClick={() => handleStatusChange(provider.id, 'pending')}
                                          className="inline-flex items-center gap-1.5 min-w-[110px] justify-center px-3 py-2 bg-amber-500 text-white rounded-xl hover:bg-amber-600 shadow-sm transition-all text-xs font-bold"
                                        >
                                          <Clock size={14} />
                                          إعادة للمراجعة
                                        </button>
                                      </>
                                    )}
                                  </>
                                );
                              })()}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Add Provider Modal */}
          {/* Modal removed - moved to AddProvider.jsx */}

          {/* Group Modal */}
          {isGroupModalOpen && (
            <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-6">
              <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full">
                <div className="p-6 border-b border-gray-200">
                  <div className="flex items-center justify-between">
                    <h2 className="text-2xl font-bold text-gray-800">
                      {selectedGroup ? 'تعديل المجموعة' : 'إضافة مجموعة جديدة'}
                    </h2>
                    <button
                      onClick={() => {
                        setIsGroupModalOpen(false);
                        setSelectedGroup(null);
                      }}
                      className="text-gray-500 hover:text-gray-700"
                    >
                      <X size={24} />
                    </button>
                  </div>
                </div>
                <div className="p-6 space-y-4">
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 mb-2">اسم المجموعة *</label>
                    <input
                      type="text"
                      value={groupFormData.name}
                      onChange={(e) => setGroupFormData({ ...groupFormData, name: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none"
                      placeholder="مثال: مجموعة VIP المميزة"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 mb-2">الوصف</label>
                    <textarea
                      value={groupFormData.description}
                      onChange={(e) => setGroupFormData({ ...groupFormData, description: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none"
                      rows="3"
                      placeholder="وصف المجموعة..."
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-semibold text-gray-700 mb-2">اللون</label>
                      <input
                        type="color"
                        value={groupFormData.color}
                        onChange={(e) => setGroupFormData({ ...groupFormData, color: e.target.value })}
                        className="w-full h-12 border-2 border-gray-200 rounded-lg cursor-pointer"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-semibold text-gray-700 mb-2">الأولوية</label>
                      <input
                        type="number"
                        value={groupFormData.priority}
                        onChange={(e) => setGroupFormData({ ...groupFormData, priority: parseInt(e.target.value) || 0 })}
                        className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none"
                        min="0"
                      />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={groupFormData.isVip}
                      onChange={(e) => setGroupFormData({ ...groupFormData, isVip: e.target.checked })}
                      className="w-5 h-5 rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                    />
                    <label className="text-sm font-semibold text-gray-700">مجموعة VIP</label>
                  </div>
                  <div className="flex gap-3 pt-4">
                    <button
                      onClick={selectedGroup ? handleUpdateGroup : handleCreateGroup}
                      className="flex-1 px-6 py-3 bg-teal-500 text-white rounded-lg hover:bg-teal-600 transition-all font-semibold"
                    >
                      {selectedGroup ? 'تحديث' : 'إنشاء'}
                    </button>
                    <button
                      onClick={() => {
                        setIsGroupModalOpen(false);
                        setSelectedGroup(null);
                      }}
                      className="flex-1 px-6 py-3 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition-all font-semibold"
                    >
                      إلغاء
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Assign Group Modal */}
          {isAssignGroupModalOpen && (
            <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-6">
              <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full">
                <div className="p-6 border-b border-gray-200">
                  <div className="flex items-center justify-between">
                    <h2 className="text-2xl font-bold text-gray-800">تعيين لمجموعة</h2>
                    <button
                      onClick={() => {
                        setIsAssignGroupModalOpen(false);
                        setSelectedProvidersForGroup([]);
                      }}
                      className="text-gray-500 hover:text-gray-700"
                    >
                      <X size={24} />
                    </button>
                  </div>
                </div>
                <div className="p-6 space-y-4">
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 mb-2">اختر المجموعة</label>
                    <select
                      onChange={(e) => {
                        const groupId = e.target.value === 'none' ? null : e.target.value;
                        handleAssignToGroup(groupId);
                      }}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none"
                    >
                      <option value="none">إزالة من المجموعات (عام)</option>
                      {groups.map((group) => (
                        <option key={group.id} value={group.id}>
                          {group.name} {group.isVip && '(VIP)'}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="pt-4 border-t border-gray-200">
                    <p className="text-sm text-gray-600 mb-2">
                      المزوّدون المحددون: {selectedProvidersForGroup.length}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* تأكيد الحذف النهائي */}
          {suspendForm && (
            <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4">
              <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6">
                <h3 className="text-lg font-bold text-gray-900 mb-1">إيقاف مؤقت للمزود</h3>
                <p className="text-sm text-gray-600 mb-4">
                  {suspendForm.provider.fullName || suspendForm.provider.firstName || 'مزود'}{' '}
                  <span dir="ltr">({suspendForm.provider.phone})</span>
                </p>
                <div className="text-xs text-orange-800 bg-orange-50 border border-orange-200 rounded-lg p-3 mb-4 leading-6">
                  لن تصله طلبات جديدة، ولن يستطيع تعديل بياناته أو خدماته أو مستنداته، ويبقى مسجّلاً
                  ويرى سبب الإيقاف ومدته. بياناته وخدماته المعتمدة تبقى كما هي.
                </div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">المدة</label>
                <select
                  value={suspendForm.days}
                  onChange={(e) => setSuspendForm((f) => ({ ...f, days: e.target.value }))}
                  className="w-full px-3 py-2.5 border-2 border-gray-200 rounded-lg mb-3 focus:border-orange-400 focus:outline-none"
                >
                  <option value="1">يوم واحد</option>
                  <option value="3">3 أيام</option>
                  <option value="7">أسبوع</option>
                  <option value="14">أسبوعان</option>
                  <option value="30">شهر</option>
                  <option value="">حتى الرفع اليدوي</option>
                </select>
                <label className="block text-sm font-semibold text-gray-700 mb-1">السبب (يظهر للمزود)</label>
                <textarea
                  value={suspendForm.reason}
                  onChange={(e) => setSuspendForm((f) => ({ ...f, reason: e.target.value }))}
                  rows={3}
                  maxLength={300}
                  placeholder="مثال: تكرار إلغاء الطلبات بعد القبول"
                  className="w-full px-3 py-2.5 border-2 border-gray-200 rounded-lg mb-5 focus:border-orange-400 focus:outline-none text-sm"
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={suspending}
                    onClick={handleConfirmSuspend}
                    className="flex-1 py-2.5 bg-orange-600 text-white rounded-xl font-semibold hover:bg-orange-700 disabled:opacity-50"
                  >
                    {suspending ? 'جاري الإيقاف...' : 'إيقاف'}
                  </button>
                  <button
                    type="button"
                    disabled={suspending}
                    onClick={() => setSuspendForm(null)}
                    className="flex-1 py-2.5 bg-gray-200 text-gray-800 rounded-xl font-semibold hover:bg-gray-300"
                  >
                    إلغاء
                  </button>
                </div>
              </div>
            </div>
          )}

          {showDeleteProviderModal && selectedProvider && (
            <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4">
              <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-6">
                <h3 className="text-lg font-bold text-gray-900 mb-2">حذف المزود؟</h3>
                <p className="text-sm text-gray-600 mb-5">
                  {selectedProvider.fullName || selectedProvider.firstName || 'مزود'}{' '}
                  <span dir="ltr">({selectedProvider.phone})</span>
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={deletingProvider}
                    onClick={handlePermanentDeleteProvider}
                    className="flex-1 py-2.5 bg-red-600 text-white rounded-xl font-semibold hover:bg-red-700 disabled:opacity-50"
                  >
                    {deletingProvider ? 'جاري الحذف...' : 'حذف نهائي'}
                  </button>
                  <button
                    type="button"
                    disabled={deletingProvider}
                    onClick={() => setShowDeleteProviderModal(false)}
                    className="flex-1 py-2.5 bg-gray-200 text-gray-800 rounded-xl font-semibold hover:bg-gray-300"
                  >
                    إلغاء
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Provider Details Modal */}
          {selectedProvider && (
            <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4 md:p-6">
              <div className="bg-white rounded-2xl shadow-2xl max-w-4xl w-full max-h-[90vh] overflow-auto">
                <div className="p-4 md:p-6 border-b border-gray-200 sticky top-0 bg-white z-10">
                  <div className="flex items-center justify-between mb-4">
                    <h2 className="text-xl md:text-2xl font-bold text-gray-800">تفاصيل المزود</h2>
                    <button
                      onClick={() => setSelectedProvider(null)}
                      className="text-gray-500 hover:text-gray-700"
                    >
                      <XCircle size={24} />
                    </button>
                  </div>

                  {/* Tabs */}
                  <div className="flex gap-2 p-1 bg-gray-100 rounded-xl">
                    <button
                      onClick={() => setActiveTab('info')}
                      className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg font-bold transition-all ${activeTab === 'info' ? 'bg-white text-teal-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                      <Users size={18} />
                      <span>المعلومات</span>
                    </button>
                    <button
                      onClick={() => setActiveTab('wallet')}
                      className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg font-bold transition-all ${activeTab === 'wallet' ? 'bg-white text-teal-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                      <Tag size={18} />
                      <span>المحفظة</span>
                      <span className="bg-teal-50 text-teal-700 px-2 py-0.5 rounded-full text-xs">
                        {resolveProviderWalletBalance(selectedProvider, walletHistory).toFixed(1)}
                      </span>
                    </button>
                    <button
                      onClick={() => setActiveTab('orders')}
                      className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg font-bold transition-all ${activeTab === 'orders' ? 'bg-white text-teal-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                      <CheckCircle size={18} />
                      <span>الطلبات</span>
                      {orderStats && (
                        <span className="bg-gray-200 text-gray-700 px-2 py-0.5 rounded-full text-xs">
                          {orderStats.total}
                        </span>
                      )}
                    </button>
                    <button
                      onClick={() => { setActiveTab('logins'); fetchLoginSessions(); }}
                      className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg font-bold transition-all ${activeTab === 'logins' ? 'bg-white text-teal-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                      <Smartphone size={18} />
                      <span>سجل الدخول</span>
                      {loginSessions.length > 0 && (
                        <span className="bg-gray-200 text-gray-700 px-2 py-0.5 rounded-full text-xs">
                          {loginSessions.length}
                        </span>
                      )}
                    </button>
                  </div>
                </div>
                <div className="p-4 md:p-6 space-y-6">
                  {activeTab === 'info' && (
                    <div className="space-y-6 animate-in fade-in duration-300">
                      {editProviderForm ? (
                        <form onSubmit={handleSaveEditProvider} className="bg-gray-50 rounded-2xl p-6 border border-gray-200 space-y-4">
                          <h3 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
                            <Edit2 size={20} />
                            تعديل بيانات المزود
                          </h3>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-1">
                                {editProviderForm.providerType === 'non_saudi' ? 'الاسم الأول للمفوض' : 'الاسم الأول'}
                              </label>
                              <input
                                type="text"
                                value={editProviderForm.firstName}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, firstName: e.target.value }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              />
                            </div>
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-1">
                                {editProviderForm.providerType === 'non_saudi' ? 'الاسم الأخير للمفوض' : 'الاسم الأخير'}
                              </label>
                              <input
                                type="text"
                                value={editProviderForm.lastName}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, lastName: e.target.value }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              />
                            </div>
                            <div className="md:col-span-2">
                              <label className="block text-sm font-semibold text-gray-700 mb-1">صفة التسجيل</label>
                              <select
                                value={editProviderForm.providerType || 'saudi'}
                                onChange={(e) => setEditProviderForm(f => ({
                                  ...f,
                                  providerType: e.target.value,
                                  nationality: e.target.value === 'saudi' ? 'sa' : (f.nationality === 'sa' ? '' : f.nationality),
                                }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              >
                                <option value="saudi">سعودي</option>
                                <option value="non_saudi">غير سعودي (مفوّض منشأة)</option>
                              </select>
                            </div>
                            {editProviderForm.providerType === 'non_saudi' ? (
                              <div className="md:col-span-2">
                                <label className="block text-sm font-semibold text-gray-700 mb-1">اسم المحل / المنشأة</label>
                                <input
                                  type="text"
                                  required
                                  value={editProviderForm.shopName || ''}
                                  onChange={(e) => setEditProviderForm(f => ({ ...f, shopName: e.target.value }))}
                                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                                />
                              </div>
                            ) : (
                              <div className="md:col-span-2">
                                <label className="block text-sm font-semibold text-gray-700 mb-1">رقم وثيقة العمل الحر</label>
                                <input
                                  type="text"
                                  value={editProviderForm.freelanceDocumentNumber || ''}
                                  onChange={(e) => setEditProviderForm(f => ({ ...f, freelanceDocumentNumber: e.target.value }))}
                                  className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                                  placeholder="اختياري"
                                />
                              </div>
                            )}
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-1">رقم الهاتف</label>
                              <input
                                type="text"
                                value={editProviderForm.phone}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, phone: e.target.value }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              />
                            </div>
                            <div>
                              <label className="block text-sm font-semibold text-gray-700 mb-1">البريد الإلكتروني</label>
                              <input
                                type="text"
                                value={editProviderForm.email || ''}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, email: e.target.value || null }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                                placeholder="اختياري"
                              />
                            </div>
                            <div className="md:col-span-2">
                              <label className="block text-sm font-semibold text-gray-700 mb-1">الجنسية</label>
                              <select
                                value={editProviderForm.nationality || ''}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, nationality: e.target.value }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              >
                                {NATIONALITIES.map((n) => (
                                  <option key={n.value} value={n.value}>{n.label}</option>
                                ))}
                              </select>
                            </div>
                            <div className="md:col-span-2">
                              <label className="block text-sm font-semibold text-gray-700 mb-1">المدينة</label>
                              <select
                                value={editProviderForm.city || ''}
                                onChange={(e) => setEditProviderForm(f => ({ ...f, city: e.target.value }))}
                                className="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500"
                              >
                                <option value="">اختر المدينة</option>
                                {SAUDI_CITIES.map((city) => (
                                  <option key={city.value} value={city.value}>
                                    {city.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                          <div className="flex gap-2 pt-2">
                            <button
                              type="submit"
                              disabled={savingEdit}
                              className="px-4 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 disabled:opacity-50 font-semibold"
                            >
                              {savingEdit ? 'جاري الحفظ...' : 'حفظ'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditProviderForm(null)}
                              className="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 font-semibold"
                            >
                              إلغاء
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                          <div className="md:col-span-2 rounded-xl border border-teal-100 bg-teal-50 p-4">
                            <h3 className="font-bold text-teal-800 mb-3">بيانات التسجيل والمفوّض</h3>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                              <div>
                                <p className="text-sm font-semibold text-gray-600 mb-1">تاريخ التسجيل</p>
                                <p className="text-gray-900 font-bold">
                                  {formatJoinDate(selectedProvider.createdAt || selectedProvider.registeredAt) || 'غير معروف'}
                                </p>
                              </div>
                              <div>
                                <p className="text-sm font-semibold text-gray-600 mb-1">تاريخ الاعتماد (الانضمام الفعلي)</p>
                                <p className="text-gray-900 font-bold">
                                  {formatJoinDate(selectedProvider.approvedAt || selectedProvider.accountActivatedAt)
                                    || ((selectedProvider.approvalStatus || selectedProvider.status) === 'approved' ? 'معتمد (التاريخ غير مسجّل)' : 'لم يُعتمد بعد')}
                                </p>
                              </div>
                              <div>
                                <p className="text-sm font-semibold text-gray-600 mb-1">صفة التسجيل</p>
                                <span className="inline-flex px-3 py-1 rounded-full bg-white text-teal-800 font-bold text-sm border border-teal-200">
                                  {selectedProvider.providerType === 'non_saudi' ? 'غير سعودي — مفوّض منشأة' : 'سعودي'}
                                </span>
                              </div>
                              {selectedProvider.providerType === 'non_saudi' ? (
                                <>
                                  <div>
                                    <p className="text-sm font-semibold text-gray-600 mb-1">اسم المحل / المنشأة</p>
                                    <p className="text-gray-900 font-bold">{selectedProvider.shopName || 'غير محدد'}</p>
                                  </div>
                                  <div>
                                    <p className="text-sm font-semibold text-gray-600 mb-1">اسم المفوض</p>
                                    <p className="text-gray-900 font-medium">
                                      {[selectedProvider.firstName, selectedProvider.lastName].filter(Boolean).join(' ') || 'غير محدد'}
                                    </p>
                                  </div>
                                </>
                              ) : (
                                <div>
                                  <p className="text-sm font-semibold text-gray-600 mb-1">رقم وثيقة العمل الحر</p>
                                  <p className="text-gray-900 font-medium" dir="ltr">
                                    {selectedProvider.freelanceDocumentNumber || 'لم يتم إدخالها'}
                                  </p>
                                </div>
                              )}
                            </div>
                          </div>

                          {(() => {
                            const coords = pickProviderCoords(selectedProvider);
                            const locationAt = selectedProvider.locationUpdatedAt || selectedProvider.location?.timestamp;
                            const heartbeatAt = selectedProvider.lastHeartbeat;
                            const freshestAt = (() => {
                              const a = timestampToDate(locationAt);
                              const b = timestampToDate(heartbeatAt);
                              if (a && b) return a.getTime() >= b.getTime() ? locationAt : heartbeatAt;
                              return locationAt || heartbeatAt;
                            })();
                            const ageLabel = formatRelativeAgo(freshestAt);
                            const ageMs = (() => {
                              void locationClock;
                              const d = timestampToDate(freshestAt);
                              return d ? Date.now() - d.getTime() : null;
                            })();
                            const freshness =
                              ageMs == null ? 'unknown'
                                : ageMs <= FRESH_MS ? 'fresh'
                                  : ageMs <= OK_MS ? 'ok'
                                    : 'stale';
                            const freshnessUi = {
                              fresh: { label: 'حديث', className: 'bg-green-100 text-green-700 border-green-200' },
                              ok: { label: 'بديل', className: 'bg-amber-100 text-amber-800 border-amber-200' },
                              stale: { label: 'قديم', className: 'bg-red-100 text-red-700 border-red-200' },
                              unknown: { label: 'غير معروف', className: 'bg-gray-100 text-gray-600 border-gray-200' },
                            }[freshness];
                            const mapsUrl = coords
                              ? `https://www.google.com/maps?q=${coords.latitude},${coords.longitude}`
                              : null;
                            const embedUrl = coords
                              ? `https://maps.google.com/maps?q=${coords.latitude},${coords.longitude}&z=15&output=embed`
                              : null;

                            return (
                              <div className="md:col-span-2 rounded-xl border border-sky-100 bg-sky-50 p-4">
                                <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                                  <h3 className="font-bold text-sky-900 flex items-center gap-2">
                                    <Navigation size={18} />
                                    آخر موقع حي
                                  </h3>
                                  <div className="flex items-center gap-2">
                                    <span className={`inline-flex px-2.5 py-1 rounded-full text-xs font-bold border ${freshnessUi.className}`}>
                                      {freshnessUi.label}
                                      {ageLabel ? ` · ${ageLabel}` : ''}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={refreshSelectedProvider}
                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white text-sky-700 border border-sky-200 hover:bg-sky-100 text-xs font-bold"
                                      title="تحديث يدوي"
                                    >
                                      <RefreshCw size={14} />
                                      تحديث
                                    </button>
                                  </div>
                                </div>

                                {coords ? (
                                  <>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                                      <div className="bg-white rounded-lg border border-sky-100 p-3">
                                        <p className="text-xs font-semibold text-gray-500 mb-1">الإحداثيات</p>
                                        <p className="font-mono text-sm text-gray-900" dir="ltr">
                                          {coords.latitude.toFixed(6)}, {coords.longitude.toFixed(6)}
                                        </p>
                                      </div>
                                      <div className="bg-white rounded-lg border border-sky-100 p-3">
                                        <p className="text-xs font-semibold text-gray-500 mb-1">آخر تحديث موقع</p>
                                        <p className="text-sm text-gray-900">
                                          {formatSessionDate(locationAt)}
                                          {formatRelativeAgo(locationAt) ? (
                                            <span className="text-gray-500"> · {formatRelativeAgo(locationAt)}</span>
                                          ) : null}
                                        </p>
                                      </div>
                                      <div className="bg-white rounded-lg border border-sky-100 p-3">
                                        <p className="text-xs font-semibold text-gray-500 mb-1">آخر نبضة (Heartbeat)</p>
                                        <p className="text-sm text-gray-900">
                                          {formatSessionDate(heartbeatAt)}
                                          {formatRelativeAgo(heartbeatAt) ? (
                                            <span className="text-gray-500"> · {formatRelativeAgo(heartbeatAt)}</span>
                                          ) : null}
                                        </p>
                                      </div>
                                      <div className="bg-white rounded-lg border border-sky-100 p-3">
                                        <p className="text-xs font-semibold text-gray-500 mb-1">مصدر التحديث / حالة التطبيق</p>
                                        <p className="text-sm text-gray-900">
                                          {heartbeatSourceLabel(selectedProvider.heartbeatSource)}
                                          {' · '}
                                          {selectedProvider.clientAppState === 'background'
                                            ? 'خلفية'
                                            : selectedProvider.clientAppState === 'active'
                                              ? 'واجهة'
                                              : (selectedProvider.clientAppState || '—')}
                                          {' · '}
                                          {selectedProvider.isOnline
                                            ? (selectedProvider.availabilityStatus === 'available' ? 'متاح' : 'متصل')
                                            : 'غير متصل'}
                                        </p>
                                      </div>
                                    </div>

                                    <div className="rounded-xl overflow-hidden border border-sky-200 mb-3 bg-white">
                                      <iframe
                                        title="موقع المزود"
                                        src={embedUrl}
                                        className="w-full h-48 border-0"
                                        loading="lazy"
                                        referrerPolicy="no-referrer-when-downgrade"
                                      />
                                    </div>

                                    <div className="flex flex-wrap gap-2">
                                      <a
                                        href={mapsUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-2 px-4 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 font-semibold text-sm"
                                      >
                                        <ExternalLink size={16} />
                                        فتح على Google Maps
                                      </a>
                                      <a
                                        href={`https://www.google.com/maps/dir/?api=1&destination=${coords.latitude},${coords.longitude}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-2 px-4 py-2 bg-white text-teal-700 border border-teal-200 rounded-lg hover:bg-teal-50 font-semibold text-sm"
                                      >
                                        <MapPin size={16} />
                                        اتجاهات
                                      </a>
                                    </div>
                                    <p className="text-xs text-sky-800/70 mt-2">
                                      التحديث مباشر من Firestore — حرّك جهاز المزود وراقب تغيّر الإحداثيات هنا.
                                    </p>
                                  </>
                                ) : (
                                  <div className="bg-white rounded-lg border border-dashed border-sky-200 p-4 text-center">
                                    <MapPin size={22} className="mx-auto text-sky-400 mb-2" />
                                    <p className="text-sm font-semibold text-gray-700">لا يوجد موقع محفوظ لهذا المزود</p>
                                    <p className="text-xs text-gray-500 mt-1">
                                      اطلب منه تفعيل «متاح» مع صلاحية الموقع دائماً، ثم حدّث الصفحة.
                                    </p>
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">الرقم المرجعي</h3>
                            <p className="text-gray-800 font-bold tracking-wide" dir="ltr">
                              {selectedProvider.providerNumber ? <Link to={`/admin/account-history?q=${selectedProvider.providerNumber}`} className="text-teal-700 underline decoration-dotted hover:text-teal-900" title="سجل الحساب">{selectedProvider.providerNumber}</Link> : '—'}
                            </p>
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">
                              {selectedProvider.providerType === 'non_saudi' ? 'اسم المفوض' : 'الاسم'}
                            </h3>
                            <p className="text-gray-800 font-medium">
                              {selectedProvider.firstName} {selectedProvider.lastName}
                            </p>
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">رقم الهاتف</h3>
                            <PhoneWithActions phone={selectedProvider.phone} />
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">البريد الإلكتروني</h3>
                            <p className="text-gray-800">{selectedProvider.email || 'لا يوجد'}</p>
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">الجنسية</h3>
                            <p className="text-gray-800">{NATIONALITIES.find(n => n.value === selectedProvider.nationality)?.label || selectedProvider.nationality || 'غير محدد'}</p>
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">المدينة</h3>
                            <p className="text-gray-800">{SAUDI_CITIES.find((c) => c.value === selectedProvider.city)?.label || selectedProvider.city || 'غير محددة'}</p>
                          </div>
                          <div>
                            <h3 className="font-semibold text-gray-700 mb-2">نوع المزود</h3>
                            <div className="flex items-center gap-3">
                              <span
                                className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold ${getTypeBadge(selectedProvider.type).color}`}
                              >
                                {getTypeBadge(selectedProvider.type).text}
                              </span>
                              <button
                                onClick={() => toggleProviderType(selectedProvider.id)}
                                className="text-xs px-3 py-1 bg-gray-100 text-gray-600 rounded-lg hover:bg-gray-200 transition-colors"
                              >
                                تعديل إلى {selectedProvider.type === 'vip' ? 'عام' : 'VIP'}
                              </button>
                            </div>
                          </div>
                          <div className="md:col-span-2">
                            <button
                              onClick={() => setEditProviderForm({
                                firstName: selectedProvider.firstName || '',
                                lastName: selectedProvider.lastName || '',
                                phone: selectedProvider.phone || '',
                                email: selectedProvider.email || '',
                                nationality: selectedProvider.nationality || '',
                                city: selectedProvider.city || '',
                                providerType: selectedProvider.providerType || 'saudi',
                                shopName: selectedProvider.shopName || '',
                                freelanceDocumentNumber: selectedProvider.freelanceDocumentNumber || '',
                              })}
                              className="inline-flex items-center gap-2 px-4 py-2 bg-teal-50 text-teal-700 rounded-lg hover:bg-teal-100 font-semibold"
                            >
                              <Edit2 size={18} />
                              تعديل البيانات
                            </button>
                          </div>
                        </div>
                      )}

                      <div>
                        <h3 className="font-semibold text-gray-700 mb-4">إدارة الخدمات</h3>
                        <div className="mb-4">
                          <button
                            onClick={handleApproveProviderAndAllServices}
                            disabled={approvingAll}
                            className="inline-flex items-center gap-2 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-60 font-semibold"
                          >
                            <CheckCircle size={18} />
                            {approvingAll ? 'جاري القبول...' : 'قبول المزود والخدمات'}
                          </button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          {mainServices.map((service) => {
                            const providerService =
                              selectedProvider.services?.[service.id] ||
                              selectedProvider.services?.[service.serviceId];
                            const isRequested = !!providerService;
                            const status =
                              typeof providerService === 'object'
                                ? providerService.status
                                : providerService === true
                                  ? 'approved'
                                  : 'pending';

                            return (
                              <div
                                key={service.id}
                                className="border border-gray-200 rounded-xl p-4 flex items-center justify-between"
                              >
                                <div>
                                  <p className="font-bold text-gray-800">{service.name}</p>
                                  {isRequested ? (
                                    <span
                                      className={`text-xs px-2 py-0.5 rounded-full ${status === 'approved'
                                          ? 'bg-green-100 text-green-700'
                                          : status === 'rejected'
                                            ? 'bg-red-100 text-red-700'
                                            : 'bg-yellow-100 text-yellow-700'
                                        }`}
                                    >
                                      {status === 'approved'
                                        ? '✅ مقبول'
                                        : status === 'rejected'
                                          ? '❌ مرفوض'
                                          : '⏳ قيد المراجعة'}
                                    </span>
                                  ) : (
                                    <span className="text-xs text-gray-400 font-medium">غير مشترك</span>
                                  )}
                                </div>

                                {/* أزرار التحكم */}
                                {isRequested ? (
                                  <div className="flex items-center gap-1">
                                    {status !== 'approved' && (
                                      <button
                                        onClick={() => handleUpdateServiceStatus(service.id, 'approved')}
                                        className="p-1.5 bg-green-50 text-green-600 rounded-lg hover:bg-green-100 disabled:opacity-50"
                                        disabled={updatingServiceId === `${service.id}:approved`}
                                        title="قبول"
                                      >
                                        <CheckCircle size={16} />
                                      </button>
                                    )}
                                    {status !== 'rejected' && (
                                      <button
                                        onClick={() => handleUpdateServiceStatus(service.id, 'rejected')}
                                        className="p-1.5 bg-red-50 text-red-600 rounded-lg hover:bg-red-100 disabled:opacity-50"
                                        disabled={updatingServiceId === `${service.id}:rejected`}
                                        title="رفض"
                                      >
                                        <XCircle size={16} />
                                      </button>
                                    )}
                                    <button
                                      onClick={() => handleRemoveService(service.id)}
                                      className="p-1.5 bg-gray-100 text-gray-600 rounded-lg hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
                                      disabled={removingServiceId === service.id}
                                      title="حذف الخدمة من المزود"
                                    >
                                      {removingServiceId === service.id ? (
                                        <Clock size={16} className="animate-pulse" />
                                      ) : (
                                        <Trash2 size={16} />
                                      )}
                                    </button>
                                  </div>
                                ) : (
                                  // إذا لم يكن مشتركاً، زر لإضافة الخدمة مباشرة كمقبولة
                                  <button
                                    onClick={() => handleUpdateServiceStatus(service.id, 'approved')}
                                    className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-teal-50 text-teal-700 hover:bg-teal-100 disabled:opacity-50"
                                    disabled={updatingServiceId === `${service.id}:approved`}
                                  >
                                    {updatingServiceId === `${service.id}:approved` ? 'جاري الإضافة...' : 'إضافة الخدمة للمزوّد'}
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Documents - صور أو PDF أو Word */}
                      <div>
                        <h3 className="font-semibold text-gray-700 mb-4">المستندات والصور</h3>
                        {selectedProvider.documents && (
                          <div className="flex flex-wrap gap-2 mb-4">
                            {resolveProfileDocuments(selectedProvider.documents).map((doc) => (
                              <span
                                key={doc.key}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold ${
                                  doc.status === 'verified'
                                    ? 'bg-green-50 text-green-700 border border-green-200'
                                    : 'bg-amber-50 text-amber-800 border border-amber-200'
                                }`}
                              >
                                {doc.status === 'verified' ? <CheckCircle size={14} /> : <Clock size={14} />}
                                {doc.label}
                              </span>
                            ))}
                          </div>
                        )}
                        {(() => {
                          const verified = selectedProvider.isVerifiedProvider === true;
                          const vFiles = getProviderVerificationFiles(selectedProvider);
                          return (
                            <div className={`mb-6 rounded-xl border-2 p-4 ${verified ? 'border-blue-300 bg-blue-50' : 'border-gray-200 bg-white'}`}>
                              <div className="flex flex-wrap items-center justify-between gap-3">
                                <div className="flex items-center gap-2">
                                  <ShieldCheck size={22} className={verified ? 'text-blue-600' : 'text-gray-400'} />
                                  <div>
                                    <div className="font-black text-gray-900">توثيق مزود خدمة</div>
                                    <div className="text-xs text-gray-500">
                                      {verified ? 'موثّق — تظهر له شارة «موثّق» داخل تطبيقه فقط' : 'غير موثّق'}
                                    </div>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={handleToggleVerified}
                                  disabled={verifyBusy}
                                  className={`px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50 ${verified ? 'bg-white text-red-600 border border-red-200 hover:bg-red-50' : 'bg-blue-600 text-white hover:bg-blue-700'}`}
                                >
                                  {verifyBusy ? '...' : verified ? 'إلغاء التوثيق' : 'توثيق المزود'}
                                </button>
                              </div>
                              <div className="mt-3 flex flex-wrap items-center gap-2">
                                {vFiles.map((f) => (
                                  <div key={f.url} className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-white border border-gray-200 text-sm">
                                    <FileText size={16} className="text-teal-600" />
                                    <a href={f.url} target="_blank" rel="noopener noreferrer" className="font-semibold text-gray-700 hover:text-teal-700 max-w-[160px] truncate">
                                      {f.name || (f.type === 'pdf' ? 'مستند PDF' : 'صورة')}
                                    </a>
                                    <button type="button" onClick={() => handleRemoveVerificationFile(f)} disabled={verifyBusy} className="text-gray-400 hover:text-red-500" aria-label="حذف">
                                      <X size={14} />
                                    </button>
                                  </div>
                                ))}
                                {vFiles.length < MAX_VERIFICATION_FILES && (
                                  <label className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg border-2 border-dashed border-gray-300 text-sm font-semibold text-gray-600 hover:border-teal-400 cursor-pointer ${verifyBusy ? 'opacity-50 pointer-events-none' : ''}`}>
                                    <Plus size={16} />
                                    إرفاق ملف (صورة / PDF) — اختياري ({vFiles.length}/{MAX_VERIFICATION_FILES})
                                    <input
                                      type="file"
                                      accept="image/*,application/pdf"
                                      multiple
                                      className="hidden"
                                      onChange={(e) => { handleAddVerificationFiles(e.target.files); e.target.value = ''; }}
                                    />
                                  </label>
                                )}
                              </div>
                            </div>
                          );
                        })()}
                        {listDocumentsForDisplay(selectedProvider.documents || {}).length > 0 && (
                          <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mb-6">
                            {listDocumentsForDisplay(selectedProvider.documents || {}).map(({ key, url, type, label: docLabel }) => {
                              const isImage = type === 'image';
                              return (
                                <div key={`${key}-${url}`} className="relative group rounded-xl overflow-hidden border-2 border-gray-100 hover:border-teal-400 transition-all bg-gray-50">
                                  {isImage ? (
                                    <>
                                      <img src={url} alt={docLabel} className="w-full h-32 object-cover" />
                                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center gap-2 transition-all">
                                        <button onClick={() => window.open(url, '_blank')} className="p-2 bg-white rounded-full shadow-lg" title="عرض">
                                          <Eye size={18} className="text-gray-700" />
                                        </button>
                                        <button
                                          onClick={() => handleDeleteDocument(key)}
                                          disabled={deletingDocKey === key}
                                          className="p-2 bg-red-500 text-white rounded-full shadow-lg hover:bg-red-600 disabled:opacity-50"
                                          title="حذف المستند"
                                        >
                                          {deletingDocKey === key ? <Clock size={18} className="animate-pulse" /> : <Trash2 size={18} />}
                                        </button>
                                      </div>
                                    </>
                                  ) : (
                                    <div className="relative flex flex-col items-center justify-center h-32 p-3 hover:bg-teal-50 transition-colors">
                                      <a href={url} target="_blank" rel="noopener noreferrer" className="flex flex-col items-center justify-center flex-1">
                                        <FileText size={36} className="text-teal-600 mb-2" />
                                        <span className="text-xs font-semibold text-gray-600">{type === 'pdf' ? 'PDF' : 'Word'}</span>
                                        <span className="text-[10px] text-gray-500 mt-1">اضغط للتحميل/العرض</span>
                                      </a>
                                      <button
                                        onClick={() => handleDeleteDocument(key)}
                                        disabled={deletingDocKey === key}
                                        className="absolute top-1 left-1 p-1.5 bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-50"
                                        title="حذف المستند"
                                      >
                                        {deletingDocKey === key ? <Clock size={14} className="animate-pulse" /> : <Trash2 size={14} />}
                                      </button>
                                    </div>
                                  )}
                                  <p className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[10px] py-1 text-center truncate px-1">
                                    {docLabel}
                                  </p>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        <div className="bg-teal-50 border border-teal-200 rounded-xl p-4">
                          <h4 className="font-semibold text-teal-800 mb-3 flex items-center gap-2">
                            <Plus size={18} />
                            إضافة مستند أو صورة
                          </h4>
                          <form onSubmit={handleAddDocument} className="flex flex-col sm:flex-row gap-3 items-end">
                            <div className="flex-1 min-w-0">
                              <label className="block text-xs font-semibold text-gray-600 mb-1">نوع المستند</label>
                              <select
                                value={addDocType}
                                onChange={(e) => setAddDocType(e.target.value)}
                                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500 focus:border-teal-500 text-sm"
                              >
                                {DOCUMENT_TYPE_OPTIONS.map((opt) => (
                                  <option key={opt.key} value={opt.key}>{opt.label}</option>
                                ))}
                              </select>
                            </div>
                            <div className="flex-1 min-w-0">
                              <label className="block text-xs font-semibold text-gray-600 mb-1">الملف (صورة أو PDF أو Word)</label>
                              <input
                                type="file"
                                accept="image/*,.pdf,.doc,.docx"
                                onChange={(e) => setAddDocFile(e.target.files?.[0] || null)}
                                className="w-full text-sm text-gray-600 file:mr-2 file:py-2 file:px-4 file:rounded-lg file:border-0 file:bg-teal-100 file:text-teal-700 file:font-semibold"
                              />
                              {addDocFile && <span className="text-xs text-gray-500 mt-1 block truncate">{addDocFile.name}</span>}
                            </div>
                            <button
                              type="submit"
                              disabled={uploadingDocument || !addDocFile}
                              className="px-4 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 disabled:opacity-50 font-semibold whitespace-nowrap"
                            >
                              {uploadingDocument ? 'جاري الرفع...' : 'رفع'}
                            </button>
                          </form>
                        </div>
                      </div>

                      <div className="border-t border-gray-200 pt-6">
                        <h3 className="font-semibold text-gray-700 mb-2 flex items-center gap-2">
                          <ShieldBan size={20} className="text-amber-600" />
                          حظر من العملاء
                        </h3>
                        <p className="text-xs text-gray-500 mb-4">
                          عند رفض أو إلغاء المزود لطلب، يُحظر ساعة واحدة من نفس العميل ولا يستقبل طلباته الجديدة.
                        </p>
                        {loadingProviderBlocks ? (
                          <div className="flex items-center gap-2 text-gray-500 py-4">
                            <Loader2 size={18} className="animate-spin" />
                            <span className="text-sm">جاري التحميل...</span>
                          </div>
                        ) : providerBlocks.length === 0 ? (
                          <p className="text-sm text-gray-500 bg-gray-50 rounded-lg p-4">
                            لا يوجد حظر نشط أو منتهٍ مسجّل لهذا المزود.
                          </p>
                        ) : (
                          <div className="space-y-3">
                            {providerBlocks.map((block) => {
                              const blockKey = `${block.customerId}:${block.providerId}`;
                              return (
                                <div
                                  key={blockKey}
                                  className={`rounded-xl border p-4 ${block.isActive ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-gray-50'}`}
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-3">
                                    <div className="min-w-0 flex-1">
                                      <p className="font-semibold text-gray-800 text-sm">
                                        {block.customerName || 'عميل'}
                                        {block.customerPhone && (
                                          <span className="text-gray-500 font-normal mr-2" dir="ltr">
                                            ({block.customerPhone})
                                          </span>
                                        )}
                                      </p>
                                      <p className="text-xs text-gray-500 mt-1">
                                        معرف العميل: <span className="font-mono">{block.customerId?.slice(-8)}</span>
                                      </p>
                                      <p className="text-xs text-gray-600 mt-2">
                                        السبب: {BLOCK_REASON_LABELS[block.reason] || block.reason || '—'}
                                      </p>
                                      {block.requestId && (
                                        <p className="text-xs text-gray-500">
                                          الطلب: <span className="font-mono">{block.requestId.slice(-8)}</span>
                                        </p>
                                      )}
                                      <p className="text-xs text-gray-600 mt-1">
                                        ينتهي: {formatBlockUntil(block)}
                                        {!block.isActive && (
                                          <span className="mr-2 text-gray-400">(منتهٍ)</span>
                                        )}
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
                                        onClick={() => handleUnblockProvider(block.customerId, block.providerId)}
                                        disabled={unblockingBlockKey === blockKey}
                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 text-white text-xs font-semibold rounded-lg hover:bg-teal-700 disabled:opacity-50"
                                      >
                                        {unblockingBlockKey === blockKey ? (
                                          <Loader2 size={14} className="animate-spin" />
                                        ) : (
                                          <ShieldOff size={14} />
                                        )}
                                        رفع الحظر
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <div className="pt-4 border-t border-gray-200 space-y-3">
                        <p className="text-xs text-gray-500">
                          حظر الرقم يمنع التسجيل والدخول من تطبيق المزود أو العميل بنفس الجوال.
                        </p>
                        <ProviderBlockReasons
                          provider={selectedProvider}
                          phoneBanned={providerPhoneBanned}
                          phoneBlock={providerPhoneBlock}
                        />
                        {providerPhoneBanned ? (
                          <button
                            type="button"
                            disabled={banningProviderPhone}
                            onClick={handleUnbanProviderPhone}
                            className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg hover:bg-emerald-100 font-semibold text-sm disabled:opacity-50"
                          >
                            {banningProviderPhone ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldOff className="w-4 h-4" />}
                            إلغاء حظر الرقم
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={banningProviderPhone || !selectedProvider.phone}
                            onClick={handleBanProviderPhone}
                            className="inline-flex items-center gap-2 px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 font-semibold text-sm disabled:opacity-50"
                          >
                            {banningProviderPhone ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldBan className="w-4 h-4" />}
                            حظر الرقم
                          </button>
                        )}
                      </div>

                      {isSuperAdmin && (
                        <div className="pt-4 border-t border-gray-200">
                          <button
                            type="button"
                            onClick={() => setShowDeleteProviderModal(true)}
                            className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-semibold"
                          >
                            حذف نهائي
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {activeTab === 'wallet' && (
                    <div className="space-y-6 animate-in fade-in duration-300">
                      {/* Stats Cards */}
                      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                        <div className="bg-gradient-to-br from-teal-500 to-teal-600 p-5 rounded-2xl text-white shadow-lg">
                          <p className="text-teal-100 text-sm font-semibold mb-1">الرصيد الحالي</p>
                          <h4 className="text-3xl font-black">
                            {resolveProviderWalletBalance(selectedProvider, walletHistory).toFixed(2)} ر.س
                          </h4>
                        </div>
                        <div className="bg-white p-5 rounded-2xl border-2 border-teal-100 shadow-sm">
                          <p className="text-gray-500 text-sm font-semibold mb-1">خدمات متبقية</p>
                          <h4 className="text-3xl font-black text-teal-700">
                            {countProviderRemainingServices(selectedProvider, pricingSettings)}
                          </h4>
                          <p className="text-xs text-gray-500 mt-1">
                            شحن جديد: {pricingSettings.providerCommissionPerOrder} ر.س/خدمة
                            {' · '}
                            قديم: {pricingSettings.legacyProviderCommissionPerOrder || 5} ر.س/خدمة
                          </p>
                          <p className="text-xs font-bold text-teal-700 mt-1">
                            الخصم التالي عند إكمال طلب:{' '}
                            {resolveNextDeductionAmount(selectedProvider?.wallet || {}, pricingSettings)} ر.س
                            {resolveNextDeductionAmount(selectedProvider?.wallet || {}, pricingSettings) === (pricingSettings.legacyProviderCommissionPerOrder || 5)
                              ? ' (من رصيد الشحن القديم)'
                              : ' (سعر الشحن الجديد)'}
                          </p>

                        </div>
                        <div className="bg-white p-5 rounded-2xl border-2 border-gray-100 shadow-sm">
                          <p className="text-gray-500 text-sm font-semibold mb-1">إجمالي الإيداعات</p>
                          <h4 className="text-2xl font-black text-green-600">
                            {walletHistory.filter(h => h.type === 'addition').reduce((sum, h) => sum + (h.amount || 0), 0).toFixed(1)} ر.س
                          </h4>
                        </div>
                        <div className="bg-white p-5 rounded-2xl border-2 border-gray-100 shadow-sm">
                          <p className="text-gray-500 text-sm font-semibold mb-1">إجمالي الخصومات</p>
                          <h4 className="text-2xl font-black text-red-600">
                            {walletHistory.filter(h => h.type === 'deduction').reduce((sum, h) => sum + (h.amount || 0), 0).toFixed(1)} ر.س
                          </h4>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                        {/* Adjustment Form */}
                        <div className="bg-gray-50 p-6 rounded-2xl border border-gray-200">
                          <h4 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
                            <Edit2 size={18} className="text-teal-600" />
                            تعديل الرصيد يدوياً
                          </h4>
                          <p className="text-xs text-gray-500 mb-3">
                            الشحن والتعويض: مضاعفات {pricingSettings.providerCommissionPerOrder} ر.س فقط
                            (مثال: {pricingSettings.providerCommissionPerOrder}، {pricingSettings.providerCommissionPerOrder * 2}، {pricingSettings.providerCommissionPerOrder * 10})
                          </p>
                          <form onSubmit={handleAdjustWallet} className="space-y-4">
                            <div className="grid grid-cols-2 gap-3">
                              <button
                                type="button"
                                onClick={() => {
                                  setSettlesTopupId('');
                                  setWalletAdjustment({ ...walletAdjustment, type: 'addition' });
                                }}
                                className={`py-3 rounded-xl font-bold transition-all border-2 ${walletAdjustment.type === 'addition' ? 'bg-green-50 border-green-500 text-green-700' : 'bg-white border-gray-100 text-gray-500'}`}
                              >
                                إضافة (شحن)
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setSettlesTopupId('');
                                  setWalletAdjustment({ ...walletAdjustment, type: 'deduction' });
                                }}
                                className={`py-3 rounded-xl font-bold transition-all border-2 ${walletAdjustment.type === 'deduction' ? 'bg-red-50 border-red-500 text-red-700' : 'bg-white border-gray-100 text-gray-500'}`}
                              >
                                خصم
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-3">
                              <button
                                type="button"
                                onClick={() => setWalletAdjustment({ ...walletAdjustment, type: 'compensation' })}
                                className={`py-3 rounded-xl font-bold transition-all border-2 ${walletAdjustment.type === 'compensation' ? 'bg-blue-50 border-blue-500 text-blue-700' : 'bg-white border-gray-100 text-gray-500'}`}
                              >
                                تعويض
                              </button>
                              <input
                                type="number"
                                step={pricingSettings.providerCommissionPerOrder}
                                min={pricingSettings.providerCommissionPerOrder}
                                placeholder={`مضاعف ${pricingSettings.providerCommissionPerOrder}`}
                                value={walletAdjustment.amount}
                                readOnly={walletAdjustment.type === 'compensation' && !!settlesTopupId}
                                onChange={(e) => {
                                  setWalletAmountError('');
                                  setWalletAdjustment({ ...walletAdjustment, amount: e.target.value });
                                }}
                                className={`px-4 py-3 rounded-xl border-2 focus:outline-none font-bold ${walletAmountError
                                    ? 'border-red-400 focus:border-red-500'
                                    : 'border-gray-200 focus:border-teal-400'
                                  }`}
                              />
                            </div>
                            {(walletAdjustment.type === 'addition' || walletAdjustment.type === 'compensation') && (() => {
                              const raw = Number(walletAdjustment.amount);
                              if (!Number.isFinite(raw) || raw <= 0) return null;
                              const v = validateTopUpAmount(raw, pricingSettings);
                              if (!v.ok) {
                                return <p className="text-sm text-amber-700 font-semibold">{v.error}</p>;
                              }
                              return (
                                <p className="text-sm text-teal-700 font-bold bg-teal-50 border border-teal-100 rounded-xl px-3 py-2">
                                  سيُضاف {v.serviceCredits} خدمة ({raw} ÷ {v.unitValue})
                                </p>
                              );
                            })()}
                            {walletAdjustment.type === 'compensation' && (
                              <div className="space-y-2">
                                <label className="block text-sm font-bold text-gray-700">عملية البنك المعلّقة</label>
                                {loadingOpenTopups ? (
                                  <p className="text-sm text-gray-500">جاري جلب العمليات المعلّقة...</p>
                                ) : (
                                  <select
                                    value={settlesTopupId}
                                    onChange={(e) => {
                                      const id = e.target.value;
                                      setSettlesTopupId(id);
                                      const row = openBankTopups.find((item) => item.id === id);
                                      if (row) {
                                        setWalletAmountError('');
                                        setWalletAdjustment((prev) => ({ ...prev, amount: String(row.amount) }));
                                      }
                                    }}
                                    className="w-full px-4 py-3 rounded-xl border-2 border-gray-200 focus:border-blue-400 focus:outline-none font-semibold bg-white"
                                  >
                                    <option value="">تعويض عام — بدون إغلاق عملية بنك</option>
                                    {openBankTopups.map((row) => (
                                      <option key={row.id} value={row.id}>
                                        {row.trackId || row.id} — {row.amount} ر.س — {row.serviceCredits} خدمات — {formatTopupWhen(row.createdAt)}
                                      </option>
                                    ))}
                                  </select>
                                )}
                                {openBankTopups.length > 0 && !settlesTopupId && (
                                  <p className="text-sm text-amber-700 font-semibold">
                                    إذا هذا التعويض بدل عملية معلّقة، اخترها حتى لا يضيفها النظام مرة ثانية.
                                  </p>
                                )}
                                {!loadingOpenTopups && openBankTopups.length === 0 && (
                                  <p className="text-sm text-gray-500">لا توجد عملية بنك معلّقة لهذا المزود.</p>
                                )}
                                {settlesTopupId && (
                                  <p className="text-sm text-blue-800 font-semibold bg-blue-50 border border-blue-100 rounded-xl px-3 py-2">
                                    سيُضاف الرصيد وتُغلق عملية البنك. لن تُشحن تلقائياً بعد ذلك.
                                  </p>
                                )}
                              </div>
                            )}
                            {walletAmountError && (
                              <p className="text-sm text-red-500 font-semibold">
                                {walletAmountError}
                              </p>
                            )}
                            <textarea
                              placeholder="سبب العملية (مثال: شحن عبر واتساب)"
                              value={walletAdjustment.reason}
                              onChange={(e) => setWalletAdjustment({ ...walletAdjustment, reason: e.target.value })}
                              className="w-full px-4 py-3 rounded-xl border-2 border-gray-200 focus:border-teal-400 focus:outline-none min-h-[80px]"
                            ></textarea>
                            <label className="flex items-center gap-3 px-4 py-3 rounded-xl border-2 border-dashed border-gray-200 hover:border-teal-400 cursor-pointer bg-white">
                              <FileText size={20} className="text-teal-600 flex-shrink-0" />
                              <span className="flex-1 min-w-0 text-sm font-semibold text-gray-600 truncate">
                                {walletReceiptFile ? walletReceiptFile.name : 'إرفاق إيصال أو مستند (صورة / PDF) — اختياري'}
                              </span>
                              {walletReceiptFile && (
                                <button
                                  type="button"
                                  onClick={(e) => { e.preventDefault(); setWalletReceiptFile(null); }}
                                  className="p-1 rounded-lg text-gray-400 hover:text-red-500"
                                  aria-label="إزالة المرفق"
                                >
                                  <X size={16} />
                                </button>
                              )}
                              <input
                                type="file"
                                accept="image/*,application/pdf"
                                className="hidden"
                                onChange={(e) => setWalletReceiptFile(e.target.files?.[0] || null)}
                              />
                            </label>
                            <button
                              disabled={isAdjustingWallet}
                              type="submit"
                              className="w-full py-4 bg-teal-600 text-white rounded-xl font-bold shadow-lg hover:bg-teal-700 disabled:opacity-50 transition-all"
                            >
                              {isAdjustingWallet ? 'جاري التنفيذ...' : 'تأكيد العملية'}
                            </button>
                          </form>
                        </div>

                        {/* History */}
                        <div className="space-y-4">
                          <h4 className="font-bold text-gray-800 flex items-center gap-2">
                            <Clock size={18} className="text-gray-500" />
                            سجل العمليات الأخير
                          </h4>
                          <div className="max-h-[300px] overflow-auto space-y-2 pr-2">
                            {loadingWallet ? (
                              <p className="text-center text-gray-400 py-4">جاري التحميل...</p>
                            ) : walletHistory.length === 0 ? (
                              <p className="text-center text-gray-400 py-4">لا توجد عمليات مسجلة</p>
                            ) : (
                              walletHistory.map((item) => (
                                <div key={item.id} className="bg-white p-3 rounded-xl border border-gray-100 flex items-center justify-between">
                                  <div className="flex items-center gap-3">
                                    <div className={`w-10 h-10 rounded-lg flex items-center justify-center text-lg ${item.type === 'addition' ? 'bg-green-100 text-green-600' : item.type === 'deduction' ? 'bg-red-100 text-red-600' : 'bg-blue-100 text-blue-600'}`}>
                                      {item.type === 'addition' ? '+' : item.type === 'deduction' ? '-' : '↺'}
                                    </div>
                                    <div>
                                      <p className="text-sm font-bold text-gray-800">{item.reason || 'عملية مجهولة'}</p>
                                      {(item.orderNumber != null && item.orderNumber !== '') ? (
                                        <p className="text-[10px] font-mono text-teal-600">رقم الطلب: #{String(item.orderNumber).padStart(9, '0')}</p>
                                      ) : (item.requestId ? (
                                        <p className="text-[10px] font-mono text-gray-400">الطلب: {item.requestId.slice(-8)}</p>
                                      ) : null)}
                                      {resolveTransactionReference(item) && (
                                        <button
                                          type="button"
                                          onClick={() => navigator.clipboard?.writeText(resolveTransactionReference(item)).then(() => alert('تم نسخ رقم المرجع'))}
                                          className="inline-flex items-center gap-1 text-[10px] font-mono text-gray-500 hover:text-teal-600"
                                          title="نسخ رقم المرجع"
                                          dir="ltr"
                                        >
                                          مرجع: {resolveTransactionReference(item)}
                                          <Copy size={11} />
                                        </button>
                                      )}
                                      {item.ref && (
                                        // RRN = الرقم المرجعي عند البنك/neoleap (للمطابقة)، غير مرجع فزّاعين أعلاه
                                        <button
                                          type="button"
                                          onClick={() => navigator.clipboard?.writeText(String(item.ref)).then(() => alert('تم نسخ RRN'))}
                                          className="flex items-center gap-1 text-[10px] font-mono text-teal-700 hover:text-teal-900"
                                          title="نسخ الرقم المرجعي عند البنك"
                                          dir="ltr"
                                        >
                                          RRN: {item.ref}
                                          <Copy size={11} />
                                        </button>
                                      )}
                                      {item.attachment?.url && (
                                        <a
                                          href={item.attachment.url}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="inline-flex items-center gap-1 text-[11px] font-bold text-teal-700 hover:underline"
                                        >
                                          <FileText size={12} />
                                          {item.attachment.type === 'pdf' ? 'عرض المستند (PDF)' : 'عرض الإيصال'}
                                        </a>
                                      )}
                                      <p className="text-[10px] text-gray-500">
                                        {item.timestamp ? format(item.timestamp.toDate ? item.timestamp.toDate() : new Date(item.timestamp), 'dd MMM yyyy, HH:mm', { locale: ar }) : '-'}
                                      </p>
                                    </div>
                                  </div>
                                  <div className="text-left">
                                    <p className={`font-black ${item.type === 'addition' || item.type === 'compensation' ? 'text-green-600' : 'text-red-600'}`}>
                                      {item.type === 'deduction' ? '-' : '+'}{item.amount}
                                    </p>
                                    <p className="text-[9px] text-gray-400">الرصيد: {item.balance}</p>
                                  </div>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {activeTab === 'orders' && (
                    <div className="space-y-6 animate-in fade-in duration-300">
                      {(() => {
                        const allOrders = orderStats?.orders || [];
                        // التصنيف حسب نتيجة الطلب لهذا المزود (providerOutcome) — نفس منطق صفحة الطلبات
                        const filteredOrders = ordersFilter === 'all'
                          ? allOrders
                          : allOrders.filter(o => o.providerOutcome === ordersFilter);

                        const badges = {
                          completed: { text: 'مكتمل', color: 'bg-green-100 text-green-700' },
                          pending_client_confirmation: { text: 'بانتظار تأكيد العميل', color: 'bg-yellow-100 text-yellow-700' },
                          pending_review: { text: 'قيد المراجعة', color: 'bg-amber-100 text-amber-700' },
                          searching: { text: 'جاري البحث', color: 'bg-blue-100 text-blue-700' },
                          assigned: { text: 'مقبول', color: 'bg-teal-100 text-teal-700' },
                          en_route: { text: 'في الطريق', color: 'bg-blue-100 text-blue-700' },
                          arrived: { text: 'وصل', color: 'bg-purple-100 text-purple-700' },
                          in_progress: { text: 'قيد التنفيذ', color: 'bg-orange-100 text-orange-700' },
                          pending_legal_docs: { text: 'بانتظار السند', color: 'bg-orange-100 text-orange-700' },
                          canceled_by_client: { text: 'ملغي من العميل', color: 'bg-red-100 text-red-700' },
                          canceled_by_provider: { text: 'ملغي من المزود', color: 'bg-red-100 text-red-700' },
                          canceled_by_client_with_reason: { text: 'ملغي', color: 'bg-red-100 text-red-700' },
                          canceled_by_provider_with_reason: { text: 'ملغي', color: 'bg-red-100 text-red-700' },
                          timed_out: { text: 'انتهت المهلة', color: 'bg-purple-100 text-purple-700' },
                        };

                        return (
                          <>
                            {(() => {
                              const cards = [
                                { key: 'all', label: 'إجمالي الطلبات', value: orderStats?.total || 0, tone: 'blue' },
                                { key: 'completed', label: 'مكتملة', value: orderStats?.completed || 0, tone: 'green' },
                                { key: 'active', label: 'نشطة', value: orderStats?.active || 0, tone: 'teal' },
                                { key: 'provider_cancelled', label: 'إلغاء/اعتذار من المزود', value: orderStats?.providerCancelled || 0, tone: 'red' },
                                { key: 'client_cancelled', label: 'إلغاء من العميل', value: orderStats?.clientCancelled || 0, tone: 'orange' },
                                { key: 'other_cancelled', label: 'إلغاء إدارة / انتهاء الوقت', value: orderStats?.otherCancelled || 0, tone: 'gray' },
                              ];
                              const tones = {
                                blue: ['border-blue-400 ring-2 ring-blue-200 bg-blue-50', 'border-blue-100 bg-blue-50 hover:border-blue-300', 'text-blue-600', 'text-blue-700'],
                                green: ['border-green-400 ring-2 ring-green-200 bg-green-50', 'border-green-100 bg-green-50 hover:border-green-300', 'text-green-600', 'text-green-700'],
                                teal: ['border-teal-400 ring-2 ring-teal-200 bg-teal-50', 'border-teal-100 bg-teal-50 hover:border-teal-300', 'text-teal-600', 'text-teal-700'],
                                red: ['border-red-400 ring-2 ring-red-200 bg-red-50', 'border-red-100 bg-red-50 hover:border-red-300', 'text-red-600', 'text-red-700'],
                                orange: ['border-orange-400 ring-2 ring-orange-200 bg-orange-50', 'border-orange-100 bg-orange-50 hover:border-orange-300', 'text-orange-600', 'text-orange-700'],
                                gray: ['border-gray-400 ring-2 ring-gray-200 bg-gray-50', 'border-gray-100 bg-gray-50 hover:border-gray-300', 'text-gray-600', 'text-gray-700'],
                              };
                              const rate = orderStats?.total ? Math.round((orderStats.completed / orderStats.total) * 100) : 0;
                              return (
                                <>
                                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                                    {cards.map((c) => {
                                      const [on, off, lbl, val] = tones[c.tone];
                                      const selected = ordersFilter === c.key;
                                      return (
                                        <button
                                          key={c.key}
                                          type="button"
                                          onClick={() => setOrdersFilter(selected ? 'all' : c.key)}
                                          className={`p-4 rounded-2xl text-right transition-all border-2 ${selected ? on : off}`}
                                        >
                                          <p className={`${lbl} text-xs font-bold mb-1`}>{c.label}</p>
                                          <h4 className={`text-2xl font-black ${val}`}>{c.value}</h4>
                                        </button>
                                      );
                                    })}
                                  </div>
                                  <p className="text-sm text-purple-700 font-bold">نسبة الإنجاز: {rate}%</p>
                                </>
                              );
                            })()}

                            <div>
                              <h4 className="font-bold text-gray-800 mb-4 flex items-center justify-between">
                                <span className="flex items-center gap-2">
                                  <Clock size={18} className="text-gray-500" />
                                  {ordersFilter === 'all' ? 'كل الطلبات' : (PROVIDER_OUTCOME_LABELS[ordersFilter] || 'الطلبات')}
                                </span>
                                <span className="text-sm font-normal text-gray-400">({filteredOrders.length})</span>
                              </h4>
                              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                                <table className="w-full text-sm">
                                  <thead className="bg-gray-50">
                                    <tr>
                                      <th className="px-4 py-3 text-right">رقم الطلب</th>
                                      <th className="px-4 py-3 text-right">الخدمة</th>
                                      <th className="px-4 py-3 text-right">التاريخ</th>
                                      <th className="px-4 py-3 text-right">الحالة</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-gray-100">
                                    {loadingStats ? (
                                      <tr><td colSpan="4" className="text-center py-8 text-gray-400">جاري التحميل...</td></tr>
                                    ) : filteredOrders.length === 0 ? (
                                      <tr><td colSpan="4" className="text-center py-8 text-gray-400">لا توجد طلبات مسجلة</td></tr>
                                    ) : (
                                      filteredOrders.map((order) => {
                                        // طلب اعتذر عنه المزود ثم أُعيد للبحث/أكمله غيره — حالته العامة لا تخصّ هذا المزود
                                        const badge = order.providerOutcome === 'provider_cancelled' && order.providerId !== selectedProvider?.id
                                          ? { text: 'اعتذر المزود', color: 'bg-red-100 text-red-700' }
                                          : didProviderRejectOrder(order, selectedProvider?.id)
                                          ? { text: 'رفضه المزود', color: 'bg-gray-100 text-gray-700' }
                                          : (badges[order.status] || { text: order.status, color: 'bg-gray-100 text-gray-700' });
                                        return (
                                          <tr
                                            key={order.id}
                                            // تفاصيل الطلب الكاملة في صفحة الطلبات (?orderId يفتحها) — تبويب جديد حتى يبقى ملف المزود مفتوحاً
                                            onClick={() => window.open(`/admin/orders?orderId=${encodeURIComponent(order.id)}`, '_blank', 'noopener')}
                                            className="hover:bg-teal-50 transition-colors cursor-pointer"
                                            title="فتح تفاصيل الطلب"
                                          >
                                            <td className="px-4 py-3 font-mono text-teal-700 underline decoration-dotted">{order.orderNumber != null ? `#${String(order.orderNumber).padStart(9, '0')}` : '—'}</td>
                                            <td className="px-4 py-3 font-bold text-gray-800">{order.serviceName || order.serviceType || '-'}</td>
                                            <td className="px-4 py-3 text-gray-600">
                                              {order.createdAt ? format(order.createdAt.toDate ? order.createdAt.toDate() : new Date(order.createdAt?.seconds ? order.createdAt.seconds * 1000 : order.createdAt), 'dd/MM/yyyy HH:mm', { locale: ar }) : '-'}
                                            </td>
                                            <td className="px-4 py-3">
                                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badge.color}`}>
                                                {badge.text}
                                              </span>
                                            </td>
                                          </tr>
                                        );
                                      })
                                    )}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  )}

                  {activeTab === 'logins' && (
                    <div className="space-y-6 animate-in fade-in duration-300">
                      {(selectedProvider.lastLoginAt || selectedProvider.lastLoginIp) && (
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                          <div className="bg-teal-50 border border-teal-100 rounded-2xl p-4">
                            <p className="text-xs font-bold text-teal-700 mb-1">آخر دخول</p>
                            <p className="font-bold text-gray-800">{formatSessionDate(selectedProvider.lastLoginAt)}</p>
                          </div>
                          <div className="bg-blue-50 border border-blue-100 rounded-2xl p-4">
                            <p className="text-xs font-bold text-blue-700 mb-1 flex items-center gap-1">
                              <Globe size={14} /> آخر IP
                            </p>
                            <p className="font-mono font-bold text-gray-800">{selectedProvider.lastLoginIp || '—'}</p>
                          </div>
                          <div className="bg-purple-50 border border-purple-100 rounded-2xl p-4">
                            <p className="text-xs font-bold text-purple-700 mb-1 flex items-center gap-1">
                              <Smartphone size={14} /> معرّف الجهاز
                            </p>
                            <p className="font-mono text-sm text-gray-800 truncate" title={selectedProvider.lastLoginDeviceId || ''}>
                              {selectedProvider.lastLoginDeviceId || '—'}
                            </p>
                          </div>
                        </div>
                      )}

                      <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4 text-sm text-gray-600 leading-relaxed">
                        هنا تلاقي آخر مرات ما دخل فيها المزود التطبيق، مع عنوان الشبكة ونوع الجهاز والموقع إذا سمح بمشاركته.
                      </div>

                      <div>
                        <h4 className="font-bold text-gray-800 mb-4 flex items-center justify-between">
                          <span className="flex items-center gap-2">
                            <Clock size={18} className="text-gray-500" />
                            سجل جلسات الدخول
                          </span>
                          <span className="text-sm font-normal text-gray-400">({loginSessions.length})</span>
                        </h4>

                        {loadingLoginSessions ? (
                          <div className="flex items-center justify-center py-12 text-gray-400">
                            <Loader2 className="animate-spin ml-2" size={20} />
                            جاري التحميل...
                          </div>
                        ) : loginSessions.length === 0 ? (
                          <div className="text-center py-12 text-gray-400 bg-white rounded-2xl border border-gray-200">
                            ما في سجل دخول لهذا المزود لحد الآن
                          </div>
                        ) : (
                          <div className="space-y-3">
                            {loginSessions.map((session) => {
                              const device = session.deviceInfo || {};
                              const loc = session.location;
                              const mapsUrl = loc?.latitude && loc?.longitude
                                ? `https://www.google.com/maps?q=${loc.latitude},${loc.longitude}`
                                : null;

                              return (
                                <div key={session.id} className="bg-white rounded-2xl border border-gray-200 p-4 md:p-5">
                                  <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
                                    <div>
                                      <p className="font-bold text-gray-800">{formatSessionDate(session.loggedInAt)}</p>
                                      <p className="text-xs text-gray-500 mt-1">
                                        {session.platform === 'ios' ? 'iOS' : session.platform === 'android' ? 'Android' : session.platform || '—'}
                                        {session.appVersion ? ` • v${session.appVersion}` : ''}
                                      </p>
                                    </div>
                                    <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-blue-50 text-blue-700 text-sm font-mono">
                                      <Globe size={14} />
                                      {session.ip || '—'}
                                    </span>
                                  </div>

                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
                                    <div className="bg-gray-50 rounded-xl p-3">
                                      <p className="text-xs font-bold text-gray-500 mb-1 flex items-center gap-1">
                                        <Smartphone size={14} /> الجهاز
                                      </p>
                                      <p className="text-gray-800">
                                        {[device.brand, device.modelName].filter(Boolean).join(' ') || '—'}
                                      </p>
                                      <p className="text-xs text-gray-500 mt-1">
                                        {device.osName} {device.osVersion || ''}
                                      </p>
                                      {device.deviceId && (
                                        <p className="text-xs font-mono text-gray-500 mt-1 truncate" title={device.deviceId}>
                                          ID: {device.deviceId}
                                        </p>
                                      )}
                                      {device.localIp && (
                                        <p className="text-xs text-gray-400 mt-1">IP محلي: {device.localIp}</p>
                                      )}
                                    </div>

                                    <div className="bg-gray-50 rounded-xl p-3">
                                      <p className="text-xs font-bold text-gray-500 mb-1 flex items-center gap-1">
                                        <MapPin size={14} /> الموقع
                                      </p>
                                      {loc?.latitude != null ? (
                                        <>
                                          {loc.address && <p className="text-gray-800">{loc.address}</p>}
                                          <p className="text-xs font-mono text-gray-500 mt-1">
                                            {loc.latitude.toFixed(5)}, {loc.longitude.toFixed(5)}
                                            {loc.accuracy ? ` (±${Math.round(loc.accuracy)}m)` : ''}
                                          </p>
                                          {mapsUrl && (
                                            <a
                                              href={mapsUrl}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="inline-block mt-2 text-teal-600 text-xs font-bold hover:underline"
                                            >
                                              فتح على الخريطة
                                            </a>
                                          )}
                                        </>
                                      ) : (
                                        <p className="text-gray-400">لم يُمنح إذن الموقع</p>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

// Document Card Component for displaying individual documents
const DocumentCard = ({ title, imageUrl, icon }) => {
  const [imageLoaded, setImageLoaded] = React.useState(false);
  const [imageError, setImageError] = React.useState(false);

  return (
    <div className="border-2 border-gray-200 rounded-xl p-4 hover:border-teal-300 transition-all hover:shadow-md bg-white">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-xl">{icon}</span>
        <p className="text-sm font-semibold text-gray-700">{title}</p>
      </div>

      <div className="relative bg-gray-50 rounded-lg overflow-hidden mb-3" style={{ minHeight: '180px' }}>
        {!imageLoaded && !imageError && (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-teal-500"></div>
          </div>
        )}

        {imageError ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-gray-400">
            <span className="text-3xl mb-2">📷</span>
            <span className="text-xs">فشل تحميل الصورة</span>
          </div>
        ) : (
          <img
            src={imageUrl}
            alt={title}
            className={`w-full h-48 object-contain rounded transition-opacity duration-300 ${imageLoaded ? 'opacity-100' : 'opacity-0'
              }`}
            onLoad={() => setImageLoaded(true)}
            onError={() => setImageError(true)}
          />
        )}
      </div>

      <a
        href={imageUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="block text-center text-sm text-teal-600 hover:text-teal-700 font-semibold hover:underline transition-colors"
      >
        فتح في تبويب جديد ↗
      </a>
    </div>
  );
};
