import { useEffect, useState, useRef, useCallback, useMemo } from 'react';
import {
  resolveProviderAppArrival,
  formatProviderAppArrivalLabel,
} from '../utils/providerEtaDisplay';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import {
  Search,
  Eye,
  MapPin,
  Clock,
  DollarSign,
  Star,
  AlertCircle,
  XCircle,
  User,
  Phone,
  Package,
  CheckCircle,
  X,
  Mail,
  Filter,
  ShoppingBag,
  ChevronRight,
  Target,
  Calculator,
  AlertTriangle,
  UserPlus,
  Trash2,
  Edit,
  Plus,
  Info,
  RefreshCw,
  ChevronDown,
  Copy,
  Check,
  Stethoscope,
  TrendingUp,
} from 'lucide-react';
import {
  listenToAllRequests,
  listenToRequestsSince,
  getAllProviders,
  getProviderById,
  getUsersBySearch,
  getProvidersBySearch,
  findAccountIdsByNumber,
  createManualOrder,
  createAdminAssignedOrder,
  updateOrderDetails,
  updateRequestRating,
  cancelOrderByAdmin,
  getProviderIdsWithCompletedOrders,
  getProviderOrderStats,
  PROVIDER_OUTCOME_LABELS,
  didProviderRejectOrder,
  getAllCities,
  phonesMatchForSearch,
} from '../services/adminService';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import { collection, getDocs, doc, getDoc, updateDoc, query, orderBy, where, limit, documentId } from 'firebase/firestore';
import { db } from '../services/firebase';
import SAUDI_CITIES_FALLBACK from '../services/cities.json';
import { formatOrderNumberLabel } from '../utils/orderNumber';
import { resolveServiceChange, serviceChangeBadge } from '../utils/serviceUpgrade';
import { formatCancelReasonLabel, resolveActualArrivalMinutes, isArrivalNotDetected, resolveOrderDelay } from '../utils/providerPerformance';
import { summarizeCustomerDemand, buildAttemptLookup, lastFailedAttemptIds } from '../utils/customerDemand';
import { formatPhoneForExport } from '../utils/exportTable';
import { resolveRequestCityName } from '../utils/noCoverage';
import { ExportButtons } from '../components/ExportButtons';
import { CityRanking } from '../components/CityRanking';
import { RequestDiagnosticsCard } from '../components/RequestDiagnosticsCard';

/** سبب إلغاء الطلب الحالي، أو null إن لم يُلغَ */
function extractOrderCancelReason(order) {
  const status = order?.status || '';
  const isProvider = status === 'canceled_by_provider' || status === 'canceled_by_provider_with_reason';
  const isClient = status === 'canceled_by_client' || status === 'canceled_by_client_with_reason';
  const isAdmin = status === 'canceled_by_admin';
  if (!isProvider && !isClient && !isAdmin) return null;

  let raw = order.cancelReason;
  if (isProvider && Array.isArray(order.history)) {
    for (let i = order.history.length - 1; i >= 0; i -= 1) {
      const event = order.history[i];
      const isCancel =
        event?.action === 'provider_cancellation' ||
        event?.status === 'canceled_by_provider' ||
        event?.status === 'canceled_by_provider_with_reason';
      if (!isCancel) continue;
      raw =
        event.cancelReason ||
        event.reason ||
        (typeof event.message === 'string' && event.message.includes('السبب:')
          ? event.message.split('السبب:').slice(1).join('السبب:')
          : null) ||
        raw;
      break;
    }
  }

  const label = formatCancelReasonLabel(String(raw || '').trim());
  return label || 'بدون سبب';
}

const MapPickerWidget = ({ coordinates, onLocationSelect }) => {
  const mapContainerRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const markerRef = useRef(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const searchTimerRef = useRef(null);
  const suggestionsRef = useRef(null);

  const reverseGeocode = useCallback(async (lat, lng) => {
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=ar`
      );
      const data = await res.json();
      return data.display_name || '';
    } catch {
      return '';
    }
  }, []);

  const placeMarker = useCallback((lat, lng, map) => {
    if (markerRef.current) {
      markerRef.current.setLatLng([lat, lng]);
    } else {
      markerRef.current = window.L.marker([lat, lng], { draggable: true }).addTo(map);
      markerRef.current.on('dragend', async () => {
        const pos = markerRef.current.getLatLng();
        const addr = await reverseGeocode(pos.lat, pos.lng);
        onLocationSelect({ latitude: pos.lat, longitude: pos.lng }, addr);
      });
    }
    map.setView([lat, lng], map.getZoom() < 13 ? 15 : map.getZoom());
  }, [onLocationSelect, reverseGeocode]);

  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const defaultLat = coordinates?.latitude || 24.7136;
    const defaultLng = coordinates?.longitude || 46.6753;

    const map = window.L.map(mapContainerRef.current, {
      center: [defaultLat, defaultLng],
      zoom: coordinates ? 15 : 6,
      zoomControl: true,
    });

    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19,
    }).addTo(map);

    mapInstanceRef.current = map;

    if (coordinates) {
      placeMarker(defaultLat, defaultLng, map);
    }

    map.on('click', async (e) => {
      const { lat, lng } = e.latlng;
      placeMarker(lat, lng, map);
      const addr = await reverseGeocode(lat, lng);
      onLocationSelect({ latitude: lat, longitude: lng }, addr);
    });

    setTimeout(() => map.invalidateSize(), 200);

    return () => {
      map.remove();
      mapInstanceRef.current = null;
      markerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (suggestionsRef.current && !suggestionsRef.current.contains(e.target)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleSearch = (value) => {
    setSearchQuery(value);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    if (!value.trim() || value.trim().length < 2) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }
    searchTimerRef.current = setTimeout(async () => {
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(value)}&format=json&addressdetails=1&limit=6&accept-language=ar&countrycodes=sa`
        );
        const data = await res.json();
        setSuggestions(data);
        setShowSuggestions(data.length > 0);
      } catch {
        setSuggestions([]);
        setShowSuggestions(false);
      }
    }, 400);
  };

  const handleSelectSuggestion = (item) => {
    const lat = parseFloat(item.lat);
    const lng = parseFloat(item.lon);
    if (mapInstanceRef.current) {
      placeMarker(lat, lng, mapInstanceRef.current);
    }
    onLocationSelect({ latitude: lat, longitude: lng }, item.display_name || '');
    setSearchQuery(item.display_name || '');
    setShowSuggestions(false);
    setSuggestions([]);
  };

  return (
    <div className="border-2 border-teal-200 rounded-xl overflow-hidden">
      <div className="p-3 bg-teal-50 relative" ref={suggestionsRef}>
        <div className="relative">
          <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none z-10" size={16} />
          <input
            type="text"
            placeholder="ابحث عن مكان... (مثلاً: الرياض، جدة، حي العليا)"
            value={searchQuery}
            onChange={(e) => handleSearch(e.target.value)}
            onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
            className="w-full pr-10 pl-4 py-2.5 border border-gray-200 rounded-lg text-sm focus:border-teal-400 outline-none bg-white"
            dir="rtl"
          />
        </div>
        {showSuggestions && suggestions.length > 0 && (
          <div className="absolute left-3 right-3 top-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg z-50 max-h-60 overflow-y-auto">
            {suggestions.map((item, idx) => (
              <button
                key={item.place_id || idx}
                type="button"
                onClick={() => handleSelectSuggestion(item)}
                className="w-full text-right px-4 py-3 hover:bg-teal-50 transition-colors border-b border-gray-100 last:border-0 flex items-start gap-2"
              >
                <MapPin size={14} className="text-teal-500 mt-1 shrink-0" />
                <span className="text-sm text-gray-700 leading-relaxed">{item.display_name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div ref={mapContainerRef} className="w-full h-80" style={{ zIndex: 0 }} />
      <div className="px-3 py-2 bg-gray-50 text-xs text-gray-500 flex items-center gap-1">
        <MapPin size={12} />
        انقر على الخريطة لتحديد الموقع، أو اسحب المؤشر، أو ابحث في مربع البحث
      </div>
    </div>
  );
};

const NO_PROVIDER_CANCEL_REASONS = ['لا يوجد مزودين متاحين', 'ضغط على الشبكة', 'انتهى وقت البحث', 'لايوجد شبكة متاحة', 'نعتذر لايوجد شبكة متاحة في منطقتكم', 'نعتذر يوجد ضغط على الشبكة في الوقت الحالي'];

export const Orders = () => {
  const location = useLocation();
  const [requests, setRequests] = useState([]);
  const [filteredRequests, setFilteredRequests] = useState([]);
  // عرض تدريجي — رسم آلاف البطاقات دفعة واحدة يبطئ الصفحة ويُسقطها على الجوال
  const ORDERS_PAGE_SIZE = 50;
  const [visibleCount, setVisibleCount] = useState(ORDERS_PAGE_SIZE);
  const [loading, setLoading] = useState(true);
  // ?q= من مركز القرار يفتح الصفحة على طلب محدد (رقم الطلب)
  const [searchTerm, setSearchTerm] = useState(() => new URLSearchParams(location.search).get('q') || '');
  const [matchedUids, setMatchedUids] = useState([]);
  const [isSearchingUids, setIsSearchingUids] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [cityFilter, setCityFilter] = useState('all');
  const [slaFilter, setSlaFilter] = useState('all');
  const [serviceFilter, setServiceFilter] = useState('all');
  const [cancelReasonFilter, setCancelReasonFilter] = useState('all');
  const cancelReasonOptions = useMemo(() => {
    const counts = new Map();
    requests.forEach((order) => {
      const label = extractOrderCancelReason(order);
      if (!label) return;
      counts.set(label, (counts.get(label) || 0) + 1);
    });
    return Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ar'));
  }, [requests]);
  const [cities, setCities] = useState(SAUDI_CITIES_FALLBACK);
  /** يحدّث شارة «جاري البحث» فور انتهاء مهلة 3 دقائق بدون انتظار Firestore */
  const [nowTick, setNowTick] = useState(() => Date.now());

  const [providersDict, setProvidersDict] = useState({});
  const [selectedRequest, setSelectedRequest] = useState(null);
  const [copiedRequestId, setCopiedRequestId] = useState(false);
  const [copiedProviderPhone, setCopiedProviderPhone] = useState(false);
  const [copiedCustomerPhone, setCopiedCustomerPhone] = useState(false);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState(null);
  const [loadingProvider, setLoadingProvider] = useState(false);
  const [providerOrders, setProviderOrders] = useState([]);
  const [loadingProviderOrders, setLoadingProviderOrders] = useState(false);
  const [activityFilter, setActivityFilter] = useState('all');
  const [mainServices, setMainServices] = useState([]);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [loadingCustomer, setLoadingCustomer] = useState(false);
  const [customerLoadError, setCustomerLoadError] = useState(null);
  const [services, setServices] = useState([]);

  // Manual Order State
  const [isManualModalOpen, setIsManualModalOpen] = useState(false);
  const [customerSearchTerm, setCustomerSearchTerm] = useState('');
  const [customerSearchResults, setCustomerSearchResults] = useState([]);
  const [isSearchingCustomer, setIsSearchingCustomer] = useState(false);
  const [selectedCustomerForOrder, setSelectedCustomerForOrder] = useState(null);
  const [newOrderData, setNewOrderData] = useState({
    serviceId: '',
    serviceName: '',
    serviceCategory: '',
    price: '',
    location: '',
    coordinates: null,
    cityId: '',
    notes: ''
  });
  const [showMapPicker, setShowMapPicker] = useState(false);
  const customerSearchTimerRef = useRef(null);
  const [providerSearchTerm, setProviderSearchTerm] = useState('');
  const [providerSearchResults, setProviderSearchResults] = useState([]);
  const [isSearchingProviderForOrder, setIsSearchingProviderForOrder] = useState(false);
  const [selectedProviderForOrder, setSelectedProviderForOrder] = useState(null);
  const providerSearchTimerRef = useRef(null);

  // Edit Order State
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState(null);
  const [editOrderData, setEditOrderData] = useState({
    serviceId: '',
    serviceName: '',
    serviceCategory: '',
    price: '',
    location: '',
    cancelReason: '',
    paymentHoldReason: '',
    status: ''
  });
  const [showEditServiceConfirm, setShowEditServiceConfirm] = useState(false);
  const [savingEditOrder, setSavingEditOrder] = useState(false);
  const [isEditingRating, setIsEditingRating] = useState(false);
  const [ratingForm, setRatingForm] = useState({ rating: 0, comment: '' });
  const [savingRating, setSavingRating] = useState(false);
  const [cancelCompletedReason, setCancelCompletedReason] = useState('');
  const [showCancelCompletedConfirm, setShowCancelCompletedConfirm] = useState(false);
  const [cancellingCompleted, setCancellingCompleted] = useState(false);
  const [executedProviderFilter, setExecutedProviderFilter] = useState('all');
  // طلبات تغيّرت خدمتها أثناء التنفيذ (ترقية من المزود، تعديل إداري، اقتراح بلا رد)
  const [serviceChangeFilter, setServiceChangeFilter] = useState('all');
  const [executedProviderIds, setExecutedProviderIds] = useState(null);
  const [loadingExecutedProviders, setLoadingExecutedProviders] = useState(false);
  // آخر شهر افتراضياً — «كل الفترات» تنزّل كل الطلبات (~10MB) فتبطئ فتح الصفحة
  const [dateRangeFilter, setDateRangeFilter] = useState('30d');

  useEffect(() => {
    // جلب المزودين لغرض حساب مسافة SLA — يستخدم كاش getAllProviders إن وُجد
    const fetchAllProvidersForSla = async () => {
      try {
        const result = await getAllProviders();
        const dict = {};
        (result.providers || []).forEach((p) => {
          dict[p.id] = p;
        });
        setProvidersDict(dict);
      } catch (e) {
        console.warn('Failed to fetch providers dictionary for SLA:', e.message);
      }
    };
    fetchAllProvidersForSla();

    // Fetch Cities
    const fetchCities = async () => {
      const result = await getAllCities();
      if (result.success && result.cities.length > 0) {
        setCities(result.cities);
      }
    };
    fetchCities();

    // جلب الخدمات الرئيسية
    fetchMainServices();
    fetchServices();
  }, []);

  // بداية الفترة المختارة — تُحسب عند تغيير الفلتر فقط (ثابتة حتى لا يُعاد الاشتراك كل render)
  const rangeCutoffMs = useMemo(() => {
    const rangeMs = {
      '24h': 24 * 60 * 60 * 1000,
      '7d': 7 * 24 * 60 * 60 * 1000,
      '30d': 30 * 24 * 60 * 60 * 1000,
      '90d': 90 * 24 * 60 * 60 * 1000,
    }[dateRangeFilter];
    return rangeMs ? Math.floor((Date.now() - rangeMs) / 60000) * 60000 : null;
  }, [dateRangeFilter]);

  // كل الطلبات بلا سقف — «كل الفترات» يقرأ الكل، والفترة المحددة تُجلب من السيرفر مباشرة.
  // سابقاً كانت الصفحة تحمّل آخر 300 فقط وتطبّق عليها الفلاتر والبطاقات، فتتوقف الأعداد عند 300.
  // نحدّث الواجهة فقط عند تغيّر حقول العرض المهمة (تجنب قفز التمرير
  // بسبب تحديثات البحث المتدرج مثل providerIdsToNotify كل بضع ثوانٍ)
  useEffect(() => {
    let lastSig = '';
    setLoading(true);
    const subscribe = rangeCutoffMs != null
      ? (cb) => listenToRequestsSince(rangeCutoffMs, cb)
      : (cb) => listenToAllRequests(cb);
    const unsubscribe = subscribe((reqs) => {
      const sig = (reqs || [])
        .map((r) => `${r.id}:${r.status}:${r.providerId || ''}:${r.assignedAt?.seconds || r.assignedAt || ''}:${r.rating ?? ''}`)
        .join('|');
      if (sig === lastSig) return;
      lastSig = sig;
      setRequests(reqs);
      setLoading(false);
    });
    return () => unsubscribe();
  }, [rangeCutoffMs]);

  // Deep linking من لوحة التحكم — منفصل حتى لا يُعاد اشتراك المستمع مع كل تغيير في الـ URL
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const status = params.get('status');
    if (!status) return;
    if (status === 'active') {
      setStatusFilter('active');
    } else {
      setStatusFilter(status);
    }
  }, [location.search]);

  // فتح تفاصيل طلب محدد عند القدوم من الشكاوى / لوحة التحكم
  useEffect(() => {
    const orderId = new URLSearchParams(location.search).get('orderId');
    if (!orderId) return;

    const fromList = requests.find((r) => r.id === orderId);
    if (fromList) {
      openOrderDetails(fromList);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'requests', orderId));
        if (cancelled || !snap.exists()) return;
        openOrderDetails({ id: snap.id, ...snap.data() });
      } catch (e) {
        console.warn('Failed to open order from deep link:', e?.message);
      }
    })();

    return () => { cancelled = true; };
  }, [location.search, requests]);


  const fetchServices = async () => {
    try {
      const querySnapshot = await getDocs(collection(db, 'emergency-services'));
      const servicesList = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      setServices(servicesList);
    } catch (error) {
      console.error('Error fetching services:', error);
    }
  };

  const fetchMainServices = async () => {
    try {
      const servicesRef = collection(db, 'emergency-services');
      const querySnapshot = await getDocs(servicesRef);
      const servicesList = [];
      querySnapshot.forEach((docSnap) => {
        const data = docSnap.data();
        const subServices = (data.subServices || []).map((sub, i) => ({
          id: sub.id || `sub-${docSnap.id}-${i}`,
          name: sub.name || '',
          price: sub.price || 0,
          parentServiceId: docSnap.id,
          parentServiceName: data.name || '',
        }));
        servicesList.push({
          id: docSnap.id,
          serviceId: data.id || docSnap.id,
          name: data.name || '',
          subServices,
          ...data
        });
      });
      setMainServices(servicesList);
    } catch (error) {
      console.error('Error fetching main services:', error);
    }
  };

  // البحث الذكي: تحويل رقم الهاتف إلى مصفوفة من المعرفات (UIDs)
  useEffect(() => {
    const sTerm = searchTerm.trim();
    const searchDigits = sTerm.replace(/\D/g, '');

    // لا نقوم بالبحث عبر المجموعات إلا إذا كان المدخل "رقمي" وطوله كافٍ
    if (searchDigits.length < 3) {
      setMatchedUids([]);
      return;
    }

    const timer = setTimeout(async () => {
      setIsSearchingUids(true);
      try {
        const [usersRes, providersRes, accountIds] = await Promise.all([
          getUsersBySearch(sTerm),
          getProvidersBySearch(sTerm),
          findAccountIdsByNumber(sTerm),
        ]);

        const uids = new Set(accountIds);
        if (usersRes.success) usersRes.users.forEach(u => uids.add(u.id));
        if (providersRes.success) providersRes.providers.forEach(p => uids.add(p.id));

        setMatchedUids(Array.from(uids));
      } catch (error) {
        console.error('Smart search error:', error);
      } finally {
        setIsSearchingUids(false);
      }
    }, 500); // تأخير نصف ثانية لتقليل الضغط على قاعدة البيانات

    return () => clearTimeout(timer);
  }, [searchTerm]);

  useEffect(() => {
    const hasSearching = requests.some((r) => r.status === 'searching');
    if (!hasSearching) return undefined;
    const id = setInterval(() => setNowTick(Date.now()), 15000);
    return () => clearInterval(id);
  }, [requests]);

  useEffect(() => {
    setVisibleCount(ORDERS_PAGE_SIZE);
  }, [searchTerm, statusFilter, cityFilter, serviceFilter, slaFilter, executedProviderFilter, serviceChangeFilter, dateRangeFilter, cancelReasonFilter]);

  useEffect(() => {
    filterOrders();
  }, [requests, searchTerm, statusFilter, cityFilter, serviceFilter, slaFilter, executedProviderFilter, serviceChangeFilter, executedProviderIds, dateRangeFilter, cancelReasonFilter, matchedUids, providersDict, mainServices, services, cities, nowTick]);

  // معرفات المزودين الذين نفّذوا طلباً مكتملاً واحداً على الأقل
  useEffect(() => {
    if (executedProviderFilter === 'all' || executedProviderIds) return undefined;

    let cancelled = false;
    (async () => {
      setLoadingExecutedProviders(true);
      try {
        const result = await getProviderIdsWithCompletedOrders();
        if (!cancelled) setExecutedProviderIds(new Set(result.providerIds || []));
      } catch (error) {
        console.error('Error loading providers with completed orders:', error);
        if (!cancelled) {
          alert('تعذر تحميل قائمة المزودين الذين نفّذوا طلبات');
          setExecutedProviderFilter('all');
        }
      } finally {
        if (!cancelled) setLoadingExecutedProviders(false);
      }
    })();

    return () => { cancelled = true; };
  }, [executedProviderFilter, executedProviderIds]);

  // جلب بيانات العميل عند فتح Modal تفاصيل الطلب
  useEffect(() => {
    const fetchCustomer = async () => {
      if (!selectedRequest) {
        setSelectedCustomer(null);
        return;
      }

      const userId = selectedRequest.userId || selectedRequest.customerId || selectedRequest.uid;
      setCustomerLoadError(null);
      if (!userId) {
        setSelectedCustomer(null);
        return;
      }

      setLoadingCustomer(true);
      try {
        let data = null;
        try {
          const customerSnap = await getDoc(doc(db, 'customers', userId));
          if (customerSnap.exists()) data = { id: customerSnap.id, ...customerSnap.data() };
        } catch (getErr) {
          // قراءة المستند الواحد قد تُرفض بينما الاستعلام مسموح (قاعدة list) — نجرّبه قبل الاستسلام
          console.warn('Customer get failed, trying query:', getErr);
          const snap = await getDocs(query(collection(db, 'customers'), where(documentId(), '==', userId)));
          if (!snap.empty) data = { id: snap.docs[0].id, ...snap.docs[0].data() };
        }
        setSelectedCustomer(data);
        if (!data) setCustomerLoadError('حساب العميل غير موجود (ربما حُذف)');
      } catch (error) {
        console.error('Error fetching customer:', error);
        setSelectedCustomer(null);
        setCustomerLoadError(`تعذّر تحميل بيانات العميل (${error?.code || error?.message || 'خطأ'})`);
      } finally {
        setLoadingCustomer(false);
      }
    };

    fetchCustomer();
  }, [selectedRequest]);

  const handleProviderClick = async (order, e) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }

    console.log('Order data:', order); // للتتبع

    // الحالي، أو السابق بعد إلغاء المزود وإعادة البحث (يُمسح providerId عمداً)
    let providerId =
      order.providerId ||
      order.provider?.id ||
      order.previousProviderId ||
      order.cancelledBy ||
      resolveDisplayProvider(order)?.id;

    // إذا لم يكن موجوداً مباشرة، نبحث في history
    if (!providerId && order.history && Array.isArray(order.history)) {
      const assignedEvent = [...order.history].reverse().find(h =>
        h?.providerId && (
          h.status === 'assigned' ||
          h.action === 'assigned' ||
          h.action === 'provider_cancellation' ||
          h.status === 'canceled_by_provider' ||
          h.status === 'canceled_by_provider_with_reason'
        )
      );
      if (assignedEvent?.providerId) {
        providerId = assignedEvent.providerId;
      }
    }

    console.log('Provider ID found:', providerId); // للتتبع

    if (!providerId) {
      // إذا لم يكن هناك providerId، نبحث عن المزود بالاسم
      if (order.providerName) {
        console.warn('Provider ID not found for provider:', order.providerName);
        alert('معرف المزود غير متوفر في بيانات الطلب. يرجى البحث عن المزود من صفحة إدارة المزودين.');
        return;
      }
      alert('بيانات المزود غير متوفرة');
      return;
    }

    setLoadingProvider(true);
    try {
      const result = await getProviderById(providerId);
      if (result.success) {
        setSelectedProvider(result.provider);
        fetchProviderOrders(providerId);
      } else {
        alert(result.error || 'فشل جلب بيانات المزود');
      }
    } catch (error) {
      console.error('Error fetching provider:', error);
      alert('حدث خطأ أثناء جلب بيانات المزود: ' + error.message);
    } finally {
      setLoadingProvider(false);
    }
  };

  const fetchProviderOrders = async (providerId) => {
    setLoadingProviderOrders(true);
    setActivityFilter('all');
    try {
      // نفس مصدر صفحة «المزودون» حتى تتطابق الأرقام — مع طلبات محمّلة ذُكر فيها المزود في history
      const extra = requests.filter((req) =>
        Array.isArray(req.history) && req.history.some((h) => h?.providerId === providerId)
      );
      const result = await getProviderOrderStats(providerId, extra);
      setProviderOrders(result.orders || []);
    } catch (error) {
      console.error('Error fetching provider orders:', error);
      setProviderOrders([]);
    } finally {
      setLoadingProviderOrders(false);
    }
  };

  const resolveOrderArrival = (order) => {
    if (!order) return null;
    return resolveProviderAppArrival(order, resolveDisplayStatus(order));
  };

  const formatArrivalChip = (arrival) => formatProviderAppArrivalLabel(arrival);

  /** المزود ألغى/اعتذر — الطلب يعود للبحث بعدها، لذا نعتمد على history وليس الحالة الحالية */
  const wasCancelledByProvider = (r) =>
    r?.status === 'canceled_by_provider' ||
    r?.status === 'canceled_by_provider_with_reason' ||
    !!r?.previousProviderId ||
    (Array.isArray(r?.history) && r.history.some((h) =>
      h?.action === 'provider_cancellation' ||
      h?.status === 'canceled_by_provider' ||
      h?.status === 'canceled_by_provider_with_reason'
    ));

  const getRequestCreatedMs = (req) => {
    const createdAt = req?.createdAt;
    if (!createdAt) return 0;
    if (typeof createdAt.toMillis === 'function') return createdAt.toMillis();
    if (typeof createdAt.toDate === 'function') return createdAt.toDate().getTime();
    if (createdAt.seconds) return createdAt.seconds * 1000;
    const parsed = new Date(createdAt).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const toFirestoreMs = (value) => {
    if (!value) return 0;
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (typeof value.toDate === 'function') return value.toDate().getTime();
    if (typeof value.seconds === 'number') return value.seconds * 1000;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1e12 ? value * 1000 : value;
    }
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
  };


  const customerDemand = useMemo(() => summarizeCustomerDemand(filteredRequests), [filteredRequests]);

  /** الطلب يحفظ customerId فقط (لا customerName/customerPhone) — الاسم والجوال من customers */
  const fetchCustomersForExport = async (orders) => {
    const ids = [...new Set(orders.map((o) => o.customerId || o.userId || o.uid).filter(Boolean))];
    const chunks = [];
    for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
    const snaps = await Promise.all(chunks.map((chunk) => getDocs(query(collection(db, 'customers'), where(documentId(), 'in', chunk)))
      .catch((e) => { console.warn('Export: customers chunk failed', e?.code || e?.message); return null; })));
    const map = new Map();
    snaps.forEach((snap) => snap?.forEach((d) => map.set(d.id, d.data())));
    return map;
  };

  const buildOrderExportColumns = async (rows = []) => {
    const attempts = buildAttemptLookup(requests);
    const providerOf = (order) => providersDict[order.providerId];
    const customers = await fetchCustomersForExport(rows);
    const customerOf = (o) => customers.get(o.customerId || o.userId || o.uid) || {};
    const customerName = (o) => {
      const c = customerOf(o);
      return o.customerName || c.name || c.fullName || [c.firstName, c.lastName].filter(Boolean).join(' ');
    };
    const customerPhone = (o) => {
      const c = customerOf(o);
      return o.customerPhone || c.verifiedPhone || c.phone || c.phoneNumber || '';
    };
    return [
      { header: 'رقم الطلب', value: (o) => o.orderNumber ?? o.id },
      { header: 'التاريخ', value: (o) => { const ms = getRequestCreatedMs(o); return ms ? new Date(ms) : null; } },
      { header: 'الحالة', value: (o) => getStatusBadge(resolveDisplayStatus(o)).text },
      { header: 'الخدمة', value: (o) => o.serviceName || o.serviceType || '' },
      { header: 'السعر', value: (o) => (o.servicePrice == null || o.servicePrice === '' || !Number.isFinite(Number(o.servicePrice)) ? null : Number(o.servicePrice)) },
      { header: 'العميل', value: customerName },
      { header: 'جوال العميل', value: (o) => formatPhoneForExport(customerPhone(o)) },
      { header: 'المحاولة', value: (o) => attempts.get(o.id)?.attempt ?? null },
      { header: 'محاولات نفس الاحتياج', value: (o) => attempts.get(o.id)?.needAttempts ?? null },
      { header: 'المدينة', value: (o) => resolveRequestCityName(o, cities) },
      { header: 'الموقع', value: (o) => (typeof o.location === 'string' ? o.location : '') },
      { header: 'المزود', value: (o) => o.providerName || providerOf(o)?.name || [providerOf(o)?.firstName, providerOf(o)?.lastName].filter(Boolean).join(' ') },
      { header: 'جوال المزود', value: (o) => formatPhoneForExport(o.providerPhone || providerOf(o)?.phone) },
      { header: 'الوصول المتوقع (د)', value: (o) => resolveOrderArrival(o)?.duration ?? null },
      { header: 'الوصول الفعلي (د)', value: (o) => resolveActualArrivalMinutes(o) },
      { header: 'التقييم', value: (o) => getOrderRating(o) },
      { header: 'سبب الإلغاء', value: (o) => extractOrderCancelReason(o) || '' },
    ];
  };

  const SEARCH_WINDOW_MS = 3 * 60 * 1000;

  /**
   * حالة العرض مثل التطبيق: searching تنتهي بعد searchEndsAt (أو 3 دقائق)
   * حتى لو تأخر الـ Cloud Function في كتابة timed_out
   */
  const resolveDisplayStatus = (order) => {
    if (!order) return '';
    const raw = order.status || '';
    if (raw !== 'searching') return raw;

    const now = Date.now();
    const endsMs = toFirestoreMs(order.searchEndsAt);
    if (endsMs > 0 && endsMs <= now) return 'timed_out';

    // بدون searchEndsAt: مهلة من آخر تحديث (آمن للبحث البديل) ثم الإنشاء
    if (!endsMs) {
      const startMs = toFirestoreMs(order.updatedAt) || toFirestoreMs(order.createdAt) || getRequestCreatedMs(order);
      if (startMs > 0 && now - startMs >= SEARCH_WINDOW_MS) return 'timed_out';
    }

    return raw;
  };

  const isNoProviderFailure = (order) => {
    if (resolveDisplayStatus(order) === 'timed_out' || order.status === 'timed_out') return true;
    if (order.status !== 'canceled_by_client' && order.status !== 'canceled_by_client_with_reason') return false;
    const wasAccepted = order.assignedAt || (Array.isArray(order.history) && order.history.some((h) => h.status === 'assigned'));
    if (wasAccepted) return false;
    const cancelReason = order.cancelReason || (Array.isArray(order.history) ? order.history.find((h) => h.cancelReason)?.cancelReason : '') || '';
    return NO_PROVIDER_CANCEL_REASONS.some((reason) => cancelReason.includes(reason));
  };

  // العميل الذي يعيد الطلب بلا شبكة فشل واحد، لا عدة فشل
  const failedNeedAttemptIds = useMemo(() => lastFailedAttemptIds(requests, isNoProviderFailure), [requests]);

  /** تقييم الطلب الحقيقي (1–5) أو null إن لم يُقيَّم */
  const getOrderRating = (order) => {
    if (!order) return null;
    const value = Number(order.rating);
    if (!Number.isFinite(value)) return null;
    const stars = Math.round(value);
    if (stars < 1 || stars > 5) return null;
    // نعرض فقط تقييمات محفوظة فعلياً (rated أو ratedAt أو تعليق أو قيمة ضمن المدى)
    if (order.rated === true || order.ratedAt || (order.ratingComment != null && String(order.ratingComment).length > 0) || order.rating != null) {
      return stars;
    }
    return null;
  };

  /** طلبات بتقييم 3 نجوم أو أقل (قيم حقيقية فقط) */
  const isLowRatedOrder = (order) => {
    const rating = getOrderRating(order);
    return rating != null && rating <= 3;
  };

  /** أرقام سعودية للعرض: 00966xxxxxxxxx */
  const formatPhoneWith00 = (phone) => {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits) return null;

    let intl = digits;
    if (digits.startsWith('00')) intl = digits.slice(2);
    else if (digits.startsWith('966')) intl = digits;
    else if (digits.startsWith('0') && digits.length >= 9) intl = `966${digits.slice(1)}`;
    else if (digits.startsWith('5') && digits.length === 9) intl = `966${digits}`;

    if (!intl.startsWith('966')) return `00${intl}`;
    return `00${intl}`;
  };

  /** رقم واتساب بدون 00 (صيغة wa.me) */
  const phoneForWhatsApp = (phone) => {
    const with00 = formatPhoneWith00(phone);
    return with00 ? with00.replace(/^00/, '') : null;
  };

  const copyProviderPhone = async (phone) => {
    const display = formatPhoneWith00(phone);
    if (!display) return;
    try {
      await navigator.clipboard.writeText(display);
      setCopiedProviderPhone(true);
      setTimeout(() => setCopiedProviderPhone(false), 2000);
    } catch {
      alert('تعذر النسخ — انسخ الرقم يدوياً');
    }
  };

  const copyCustomerPhone = async (phone) => {
    const display = formatPhoneWith00(phone);
    if (!display) return;
    try {
      await navigator.clipboard.writeText(display);
      setCopiedCustomerPhone(true);
      setTimeout(() => setCopiedCustomerPhone(false), 2000);
    } catch {
      alert('تعذر النسخ — انسخ الرقم يدوياً');
    }
  };

  /** سعر الخدمة الفعلي — price أو servicePrice أو آخر تعديل معتمد */
  const resolveOrderPrice = (order) => {
    if (!order) return 0;

    const toNum = (value) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };

    const candidates = [
      toNum(order.price),
      toNum(order.servicePrice),
      toNum(order.serviceModificationRequest?.newService?.price),
      toNum(order.providerServiceModificationRequest?.newService?.price),
    ];

    const positive = candidates.find((n) => n != null && n > 0);
    if (positive != null) return positive;

    const explicitZero = candidates.find((n) => n === 0);
    if (explicitZero != null) return 0;

    if (Array.isArray(order.history)) {
      for (let i = order.history.length - 1; i >= 0; i -= 1) {
        const h = order.history[i];
        const fromUpdate = toNum(h?.newPrice ?? h?.newService?.price);
        if (fromUpdate != null && fromUpdate > 0) return fromUpdate;
      }
    }

    return 0;
  };

  const orderMatchesServiceFilter = (req, selectedServiceId) => {
    if (!req || !selectedServiceId || selectedServiceId === 'all') return true;

    const sid = String(req.serviceId || '');
    const stype = String(req.serviceType || '');
    const parentId = String(req.parentServiceId || '');
    const category = String(req.serviceCategory || '').trim();
    const name = String(req.serviceName || '').trim();

    if (
      sid === selectedServiceId ||
      stype === selectedServiceId ||
      parentId === selectedServiceId
    ) {
      return true;
    }

    // خدمة فرعية محفوظة كـ sub-{parentId}-...
    if (sid.startsWith('sub-') && sid.includes(selectedServiceId)) return true;
    if (stype.startsWith('sub-') && stype.includes(selectedServiceId)) return true;

    const parentService =
      mainServices.find((s) => s.id === selectedServiceId || s.serviceId === selectedServiceId) ||
      services.find((s) => s.id === selectedServiceId || s.serviceId === selectedServiceId);

    if (!parentService) return false;

    const parentName = String(parentService.name || '').trim();
    const parentNameLower = parentName.toLowerCase();

    const subIds = new Set(
      (parentService.subServices || [])
        .map((sub) => String(sub.id || ''))
        .filter(Boolean)
    );

    if (subIds.has(sid) || subIds.has(stype)) return true;

    if (parentName) {
      if (category === parentName || name === parentName) return true;
      if (category.toLowerCase() === parentNameLower) return true;
      // اسم الخدمة الفرعية تحت نفس التصنيف (مثل: تبديل البطارية...)
      if (category.toLowerCase().includes(parentNameLower)) return true;
      if (name.toLowerCase().includes(parentNameLower)) return true;

      // مطابقة مرنة للكلمة الجوهرية: بطار / إطار / قفال...
      const coreTokens = ['بطار', 'إطار', 'اطار', 'قفال', 'وقود', 'سطح', 'ونش', 'تعبئة'];
      const catLower = category.toLowerCase();
      const nameLower = name.toLowerCase();
      for (const token of coreTokens) {
        if (
          parentNameLower.includes(token) &&
          (catLower.includes(token) || nameLower.includes(token))
        ) {
          return true;
        }
      }
    }

    // أسماء فرعية محفوظة في الكتالوج
    const subNames = (parentService.subServices || [])
      .map((sub) => String(sub.name || '').trim().toLowerCase())
      .filter(Boolean);
    if (subNames.includes(name.toLowerCase()) || subNames.includes(category.toLowerCase())) {
      return true;
    }

    return false;
  };

  const filterOrders = () => {
    let filtered = requests;
    const sTerm = searchTerm.trim();


    // 1. Filter by Service (يشمل الخدمة الرئيسية + الفرعية + التصنيف)
    if (serviceFilter !== 'all') {
      filtered = filtered.filter((req) => orderMatchesServiceFilter(req, serviceFilter));
    }

    // 2. Filter by City
    if (cityFilter !== 'all') {
      const selectedCity = cities.find(c => c.id === cityFilter);
      const cityName = selectedCity?.name || cityFilter;
      // كلمة كاملة في العنوان: «الجبيل» لا تطابق حي «الجبيلة» في الدرعية
      const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const locationPatterns = [cityName, selectedCity?.nameEn, cityFilter]
        .filter(Boolean)
        .map((n) => new RegExp(`(^|[^\\p{L}])${escapeRe(n)}($|[^\\p{L}])`, 'iu'));
      filtered = filtered.filter(req => {
        const matchesId = req.cityId === cityFilter || req.city === cityFilter;
        const matchesName = req.city === cityName;
        const matchesLocation = typeof req.location === 'string'
          && locationPatterns.some((re) => re.test(req.location));
        return matchesId || matchesName || matchesLocation;
      });
    }

    // 3. Filter by Status
    if (statusFilter !== 'all') {
      if (statusFilter === 'active') {
        filtered = filtered.filter((r) =>
          ['searching', 'assigned', 'en_route', 'arrived', 'in_progress'].includes(resolveDisplayStatus(r))
        );
      } else if (statusFilter === 'cancelled') {
        filtered = filtered.filter((r) => r.status?.includes('canceled'));
      } else if (statusFilter === 'cancelled_by_customer') {
        filtered = filtered.filter((r) => r.status === 'canceled_by_client' || r.status === 'canceled_by_client_with_reason');
      } else if (statusFilter === 'cancelled_by_provider') {
        filtered = filtered.filter(wasCancelledByProvider);
      } else if (statusFilter === 'no_providers_timeout') {
        filtered = filtered.filter((o) => failedNeedAttemptIds.has(o.id));
      } else if (statusFilter === 'rejections_after_accept') {
        filtered = filtered.filter(o => {
          const wasAccepted = o.assignedAt || (Array.isArray(o.history) && o.history.some(h => h.status === 'assigned'));
          if (!wasAccepted) return false;
          const isCancelled = o.status?.includes('canceled') ||
            (Array.isArray(o.history) && o.history.some(h => h.status?.includes('canceled') || h.action?.includes('cancellation')));
          return isCancelled;
        });
      } else if (statusFilter === 'searching') {
        filtered = filtered.filter((r) => resolveDisplayStatus(r) === 'searching');
      } else if (statusFilter === 'timed_out') {
        filtered = filtered.filter((r) => resolveDisplayStatus(r) === 'timed_out' || r.status === 'timed_out');
      } else if (statusFilter === 'low_rating') {
        filtered = filtered.filter((r) => isLowRatedOrder(r));
      } else {
        filtered = filtered.filter((r) => r.status === statusFilter);
      }
    }

    // 4. Filter by SLA (زمن وصول المزود) — الطلبات بلا بيانات وصول تُستبعد
    if (slaFilter === 'completed_slow_arrival') {
      filtered = filtered.filter((req) => {
        if (req.status !== 'completed') return false;
        // متأخر = الوصول الفعلي بلغ ضعف المتوقع (نفس صفحة أداء المزودين)
        return resolveOrderDelay(req)?.isDelayed === true;
      });
    } else if (slaFilter !== 'all') {
      filtered = filtered.filter(req => {
        const arrival = resolveOrderArrival(req);
        if (!arrival || arrival.duration == null) return false;

        if (slaFilter === 'over_15') return arrival.duration > 15;
        if (slaFilter === 'under_15') return arrival.duration <= 15;
        return true;
      });
    }

    // 5. فلتر المزودين حسب سابقة التنفيذ
    if (executedProviderFilter !== 'all') {
      filtered = filtered.filter((req) => {
        const providerId = req.providerId ? String(req.providerId) : '';
        if (!providerId) return false;
        if (!executedProviderIds) return false;
        const hasExecuted = executedProviderIds.has(providerId);
        return executedProviderFilter === 'executed' ? hasExecuted : !hasExecuted;
      });
    }

    if (cancelReasonFilter !== 'all') {
      filtered = filtered.filter((req) => extractOrderCancelReason(req) === cancelReasonFilter);
    }

    if (serviceChangeFilter !== 'all') {
      filtered = filtered.filter((req) => {
        const badge = serviceChangeBadge(req);
        if (serviceChangeFilter === 'any') return badge === 'upgraded' || badge === 'changed';
        return badge === serviceChangeFilter;
      });
    }

    // 6. فلتر الفترة الزمنية حسب تاريخ إنشاء الطلب
    if (dateRangeFilter !== 'all') {
      const rangeMs = {
        '24h': 24 * 60 * 60 * 1000,
        '7d': 7 * 24 * 60 * 60 * 1000,
        '30d': 30 * 24 * 60 * 60 * 1000,
        '90d': 90 * 24 * 60 * 60 * 1000,
      }[dateRangeFilter];

      if (rangeMs) {
        const cutoff = Date.now() - rangeMs;
        filtered = filtered.filter((req) => {
          const createdAt = req?.createdAt;
          if (!createdAt) return false;
          let createdMs = null;
          if (typeof createdAt.toMillis === 'function') createdMs = createdAt.toMillis();
          else if (typeof createdAt.toDate === 'function') createdMs = createdAt.toDate().getTime();
          else if (createdAt.seconds) createdMs = createdAt.seconds * 1000;
          else {
            const parsed = new Date(createdAt).getTime();
            createdMs = Number.isFinite(parsed) ? parsed : null;
          }
          if (createdMs == null) return false;
          return createdMs >= cutoff;
        });
      }
    }

    // 7. تطبيق البحث (Search)
    if (sTerm) {
      const searchLower = sTerm.toLowerCase();

      filtered = filtered.filter(
        (r) => {
          const matchOrder = r.orderNumber != null && String(r.orderNumber).includes(sTerm);
          const matchCustomerPhone = phonesMatchForSearch(r.customerPhone, sTerm);
          const matchProviderPhone = phonesMatchForSearch(r.providerPhone, sTerm);
          const matchUid = matchedUids.includes(r.customerId) ||
            matchedUids.includes(r.providerId) ||
            matchedUids.includes(r.userId) ||
            matchedUids.includes(r.uid);
          const matchText = r.id?.toLowerCase().includes(searchLower) ||
            r.customerName?.toLowerCase().includes(searchLower) ||
            r.providerName?.toLowerCase().includes(searchLower) ||
            r.serviceName?.toLowerCase().includes(searchLower);

          return matchOrder || matchCustomerPhone || matchProviderPhone || matchUid || matchText;
        }
      );
    }

    // ترتيب: التقييم المنخفض من الأسوأ للأفضل، وإلا الأحدث أولاً
    filtered = [...filtered].sort((a, b) => {
      if (statusFilter === 'low_rating') {
        const ra = getOrderRating(a) ?? 99;
        const rb = getOrderRating(b) ?? 99;
        if (ra !== rb) return ra - rb;
      }
      return getRequestCreatedMs(b) - getRequestCreatedMs(a);
    });

    setFilteredRequests(filtered);
  };


  const handleOpenLocation = (order) => {
    if (order.coordinates) {
      const { latitude, longitude } = order.coordinates;
      window.open(`https://www.google.com/maps?q=${latitude},${longitude}`, '_blank');
    } else if (order.location) {
      window.open(`https://www.google.com/maps?q=${encodeURIComponent(order.location)}`, '_blank');
    }
  };

  const handleCustomerSearch = (term) => {
    setCustomerSearchTerm(term);
    if (customerSearchTimerRef.current) clearTimeout(customerSearchTimerRef.current);

    if (term.trim().length < 2) {
      setCustomerSearchResults([]);
      setIsSearchingCustomer(false);
      return;
    }

    setIsSearchingCustomer(true);
    customerSearchTimerRef.current = setTimeout(async () => {
      try {
        const result = await getUsersBySearch(term);
        if (result.success) {
          setCustomerSearchResults(result.users);
        }
      } catch (error) {
        console.error('Customer search error:', error);
        setCustomerSearchResults([]);
      } finally {
        setIsSearchingCustomer(false);
      }
    }, 400);
  };

  const handleProviderSearchForOrder = (term) => {
    setProviderSearchTerm(term);
    if (providerSearchTimerRef.current) clearTimeout(providerSearchTimerRef.current);
    if (term.trim().length < 2) {
      setProviderSearchResults([]);
      setIsSearchingProviderForOrder(false);
      return;
    }
    setIsSearchingProviderForOrder(true);
    providerSearchTimerRef.current = setTimeout(async () => {
      try {
        const result = await getProvidersBySearch(term);
        if (result.success) setProviderSearchResults(result.providers);
      } catch (error) {
        console.error('Provider search error:', error);
        setProviderSearchResults([]);
      } finally {
        setIsSearchingProviderForOrder(false);
      }
    }, 400);
  };

  const handleCreateManualOrder = async (e) => {
    e.preventDefault();
    if (!selectedCustomerForOrder) {
      alert('الرجاء اختيار عميل أولاً');
      return;
    }

    if (!newOrderData.serviceId || !newOrderData.price) {
      alert('الرجاء تعبئة بيانات الخدمة والسعر');
      return;
    }

    try {
      let serviceName = newOrderData.serviceName;
      let serviceCategory = newOrderData.serviceCategory || '';
      if (!serviceName) {
        const mainSvc = mainServices.find(s => s.id === newOrderData.serviceId);
        if (mainSvc) {
          serviceName = mainSvc.name;
          serviceCategory = mainSvc.name;
        } else {
          for (const ms of mainServices) {
            const sub = (ms.subServices || []).find(s => s.id === newOrderData.serviceId);
            if (sub) {
              serviceName = sub.name;
              serviceCategory = ms.name;
              break;
            }
          }
        }
      }

      const orderPayload = {
        customerId: selectedCustomerForOrder.id,
        customerName: selectedCustomerForOrder.name || `${selectedCustomerForOrder.firstName || ''} ${selectedCustomerForOrder.lastName || ''}`.trim(),
        // لا جوال في مستند الطلب: مقروء للجميع — الجوال يُقرأ من customers عبر customerId
        serviceId: newOrderData.serviceId,
        serviceName: serviceName || 'خدمة',
        serviceCategory: serviceCategory,
        serviceType: newOrderData.serviceId,
        price: Number(newOrderData.price),
        servicePrice: Number(newOrderData.price),
        location: newOrderData.location,
        coordinates: newOrderData.coordinates || null,
        cityId: newOrderData.cityId,
        notes: newOrderData.notes,
        status: 'searching',
        providerIdsToNotify: [],
        source: 'admin_manual',
      };

      if (selectedProviderForOrder && (selectedProviderForOrder.isBusy || selectedProviderForOrder.activeRequestId)) {
        if (!window.confirm('هذا المزود مشغول بطلب جارٍ. إسناد طلب آخر له؟')) return;
      }
      const result = selectedProviderForOrder
        ? await createAdminAssignedOrder(orderPayload, selectedProviderForOrder)
        : await createManualOrder(orderPayload);
      if (result.success) {
        alert(selectedProviderForOrder
          ? `تم إنشاء الطلب وإسناده إلى ${result.providerName || 'المزود'}`
          : 'تم إنشاء الطلب بنجاح وبدأ البحث عن مزود');
        setIsManualModalOpen(false);
        setNewOrderData({ serviceId: '', serviceName: '', serviceCategory: '', price: '', location: '', coordinates: null, cityId: '', notes: '' });
        setSelectedCustomerForOrder(null);
        setCustomerSearchTerm('');
        setSelectedProviderForOrder(null);
        setProviderSearchTerm('');
        setProviderSearchResults([]);
      }
    } catch (error) {
      alert('حدث خطأ أثناء إنشاء الطلب: ' + error.message);
    }
  };

  const handleEditClick = (order, e) => {
    if (e) e.stopPropagation();
    setEditingOrder(order);
    setEditOrderData({
      serviceId: order.serviceId || '',
      serviceName: order.serviceName || '',
      serviceCategory: order.serviceCategory || order.serviceType || '',
      price: order.price || order.servicePrice || '',
      location: order.location || '',
      cancelReason: order.cancelReason || '',
      paymentHoldReason: order.paymentHoldReason || '',
      status: order.status || ''
    });
    setShowEditServiceConfirm(false);
    setIsEditModalOpen(true);
  };

  const isEditServiceChanged = () => {
    if (!editingOrder) return false;
    const oldName = (editingOrder.serviceName || '').trim();
    const newName = (editOrderData.serviceName || '').trim();
    const oldPrice = Number(editingOrder.price ?? editingOrder.servicePrice ?? 0);
    const newPrice = Number(editOrderData.price);
    return oldName !== newName || oldPrice !== newPrice;
  };

  const handleUpdateOrderSubmit = (e) => {
    e.preventDefault();
    if (!editOrderData.serviceName?.trim()) {
      alert('يرجى اختيار الخدمة');
      return;
    }
    if (editOrderData.price === '' || editOrderData.price == null || Number.isNaN(Number(editOrderData.price))) {
      alert('يرجى اختيار خدمة لها سعر صالح');
      return;
    }
    if (isEditServiceChanged()) {
      setShowEditServiceConfirm(true);
      return;
    }
    handleUpdateOrder();
  };

  const handleUpdateOrder = async () => {
    if (!editingOrder?.id) return;
    if (editOrderData.status === 'canceled_by_admin' && !editOrderData.cancelReason?.trim()) {
      alert('سبب الإلغاء مطلوب للإلغاء الإداري');
      return;
    }
    setSavingEditOrder(true);
    try {
      if (editOrderData.status === 'canceled_by_admin') {
        await cancelOrderByAdmin(editingOrder.id, { reason: editOrderData.cancelReason });
        alert('تم إلغاء الطلب إدارياً');
        setShowEditServiceConfirm(false);
        setIsEditModalOpen(false);
        return;
      }
      const newPrice = Number(editOrderData.price);
      const oldName = editingOrder.serviceName || '';
      const oldPrice = Number(editingOrder.price ?? editingOrder.servicePrice ?? 0);
      const result = await updateOrderDetails(editingOrder.id, {
        serviceId: editOrderData.serviceId || null,
        serviceName: editOrderData.serviceName,
        serviceCategory: editOrderData.serviceCategory || null,
        price: newPrice,
        servicePrice: newPrice,
        location: editOrderData.location,
        cancelReason: editOrderData.cancelReason,
        status: editOrderData.status,
        ...(editOrderData.status === 'pending_payment'
          ? {
              paymentHoldReason: (editOrderData.paymentHoldReason || '').trim() || null,
              // ISO دائماً (لا serverTimestamp) حتى يبقى النوع موحداً مع history
              paymentHoldAt: editingOrder.status === 'pending_payment' && typeof editingOrder.paymentHoldAt === 'string'
                ? editingOrder.paymentHoldAt
                : new Date().toISOString(),
            }
          : editingOrder.status === 'pending_payment'
            ? { paymentHoldReason: null, paymentHoldAt: null, paymentHoldReleasedAt: new Date().toISOString() }
            : {}),
        previousServiceName: oldName,
        previousServicePrice: oldPrice,
      });
      if (result.success) {
        alert('تم تحديث الطلب بنجاح');
        setShowEditServiceConfirm(false);
        setIsEditModalOpen(false);
      }
    } catch (error) {
      alert('حدث خطأ أثناء تحديث الطلب: ' + error.message);
    } finally {
      setSavingEditOrder(false);
    }
  };

  const openOrderDetails = (order) => {
    setSelectedRequest(order);
    setIsEditingRating(false);
    setShowCancelCompletedConfirm(false);
    setCancelCompletedReason('');
    setRatingForm({
      rating: Number(order?.rating) || 0,
      comment: order?.ratingComment || '',
    });
  };

  const startEditRating = () => {
    setRatingForm({
      rating: Number(selectedRequest?.rating) || 0,
      comment: selectedRequest?.ratingComment || '',
    });
    setIsEditingRating(true);
  };

  const handleSaveRating = async () => {
    if (!selectedRequest?.id) return;
    if (!ratingForm.rating || ratingForm.rating < 1 || ratingForm.rating > 5) {
      alert('اختر تقييماً من 1 إلى 5 نجوم');
      return;
    }
    setSavingRating(true);
    try {
      await updateRequestRating(selectedRequest.id, {
        rating: ratingForm.rating,
        comment: ratingForm.comment,
      });
      const updated = {
        ...selectedRequest,
        rated: true,
        rating: ratingForm.rating,
        ratingComment: (ratingForm.comment || '').trim(),
        ratingUpdatedByAdmin: true,
      };
      setSelectedRequest(updated);
      setRequests((prev) => prev.map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
      setIsEditingRating(false);
      alert('تم حفظ التقييم بنجاح');
    } catch (error) {
      alert(error?.message || 'فشل حفظ التقييم');
    } finally {
      setSavingRating(false);
    }
  };

  const handleCancelOrderByAdmin = async () => {
    if (!selectedRequest?.id) return;
    const reason = cancelCompletedReason.trim();
    if (!reason) {
      alert('سبب الإلغاء مطلوب');
      return;
    }
    setCancellingCompleted(true);
    try {
      const result = await cancelOrderByAdmin(selectedRequest.id, { reason });
      const updated = {
        ...selectedRequest,
        status: 'canceled_by_admin',
        cancelReason: reason,
        cancelledBy: 'admin',
        adminCancelledCompleted: result.wasCompleted || false,
        commissionRefunded: result.refunded || false,
        commissionRefundAmount: result.refundAmount || 0,
      };
      setSelectedRequest(updated);
      setRequests((prev) => prev.map((r) => (r.id === updated.id ? { ...r, ...updated } : r)));
      setShowCancelCompletedConfirm(false);
      setCancelCompletedReason('');
      if (result.refunded) {
        alert(`تم إلغاء الطلب واسترجاع ${result.refundAmount} ر.س للمزود (طلب ${result.orderLabel})`);
      } else {
        alert('تم إلغاء الطلب إدارياً');
      }
    } catch (error) {
      alert(error?.message || 'فشل إلغاء الطلب');
    } finally {
      setCancellingCompleted(false);
    }
  };

  const getStatusBadge = (status) => {
    const badges = {
      searching: { text: 'جاري البحث', color: 'bg-yellow-100 text-yellow-700' },
      assigned: { text: 'مقبول', color: 'bg-teal-100 text-teal-700' },
      en_route: { text: 'في الطريق', color: 'bg-blue-100 text-blue-700' },
      arrived: { text: 'وصل', color: 'bg-purple-100 text-purple-700' },
      in_progress: { text: 'قيد التنفيذ', color: 'bg-orange-100 text-orange-700' },
      pending_client_confirmation: { text: 'بانتظار تأكيد العميل', color: 'bg-yellow-100 text-yellow-700' },
      pending_review: { text: 'قيد المراجعة', color: 'bg-amber-100 text-amber-700' },
      pending_payment: { text: 'معلق لعدم الدفع', color: 'bg-rose-100 text-rose-700' },
      suspended: { text: 'معلق', color: 'bg-gray-100 text-gray-700' },
      completed: { text: 'مكتمل', color: 'bg-green-100 text-green-700' },
      pending_legal_docs: { text: 'بانتظار السند', color: 'bg-orange-100 text-orange-700' },
      canceled_by_client: { text: 'ملغي من العميل', color: 'bg-red-100 text-red-700' },
      canceled_by_provider: { text: 'ملغي من المزود', color: 'bg-red-100 text-red-700' },
      canceled_by_client_with_reason: { text: 'ملغي', color: 'bg-red-100 text-red-700' },
      canceled_by_provider_with_reason: { text: 'ملغي', color: 'bg-red-100 text-red-700' },
      canceled_by_admin: { text: 'ملغي من الإدارة', color: 'bg-rose-100 text-rose-700' },
      timed_out: { text: 'انتهت المهلة', color: 'bg-purple-100 text-purple-700' },
    };
    return badges[status] || { text: status, color: 'bg-gray-100 text-gray-700' };
  };

  /** أحداث إلغاء/رفض المزود من الهيستري فقط (لا تعتمد على cancelReason العالق بعد إعادة البحث) */
  const getProviderCancelEvents = (order) =>
    Array.isArray(order?.history)
      ? order.history.filter(
          (h) =>
            h?.action === 'provider_cancellation' ||
            h?.status === 'canceled_by_provider' ||
            h?.status === 'canceled_by_provider_with_reason'
        )
      : [];

  const getProviderCancelReasonFromEvent = (event) => {
    if (!event) return null;
    return (
      event.cancelReason ||
      event.reason ||
      (typeof event.message === 'string' && event.message.includes('السبب:')
        ? event.message.split('السبب: ')[1]
        : null) ||
      null
    );
  };

  const ACTIVE_ORDER_STATUSES = [
    'searching',
    'assigned',
    'en_route',
    'arrived',
    'in_progress',
    'pending_client_confirmation',
    'pending_review',
    'pending_payment',
    'pending_legal_docs',
  ];

  const findLatestHistoryProvider = (order, { preferAssigned = false } = {}) => {
    if (!Array.isArray(order?.history)) return { id: null, name: null };

    for (let i = order.history.length - 1; i >= 0; i -= 1) {
      const h = order.history[i];
      if (!h?.providerId && !h?.providerName) continue;

      const isAssigned = h.status === 'assigned' || h.action === 'assigned';
      const isCancel =
        h.action === 'provider_cancellation' ||
        h.status === 'canceled_by_provider' ||
        h.status === 'canceled_by_provider_with_reason';

      if (preferAssigned) {
        if (!isAssigned) continue;
      } else if (!isAssigned && !isCancel) {
        continue;
      }

      const providerId = h.providerId || null;
      let providerName = h.providerName || null;

      // إلغاء المزود غالباً بلا providerName — خذ الاسم من آخر assigned لنفس المزود
      if (!providerName && providerId && Array.isArray(order.history)) {
        for (let j = i; j >= 0; j -= 1) {
          const prev = order.history[j];
          if (
            prev?.providerId === providerId &&
            prev?.providerName &&
            (prev.status === 'assigned' || prev.action === 'assigned')
          ) {
            providerName = prev.providerName;
            break;
          }
        }
      }

      return {
        id: providerId,
        name: providerName,
      };
    }

    return { id: null, name: null };
  };

  /**
   * المزود الحالي للطلب النشط، أو آخر مزود بعد انتهاء الطلب/إعادة البحث
   */
  const resolveDisplayProvider = (order) => {
    if (!order) return null;

    const nameFromDict = (id) => {
      if (!id || !providersDict[id]) return null;
      const p = providersDict[id];
      const combined = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
      return (
        p.name ||
        p.fullName ||
        p.displayName ||
        p.providerName ||
        combined ||
        null
      );
    };

    const isActive = ACTIVE_ORDER_STATUSES.includes(resolveDisplayStatus(order));

    // طلب نشط: المزود الحالي فقط (مو المزود اللي ألغى قبل كذا)
    if (isActive) {
      if (order.providerId || order.providerName) {
        return {
          id: order.providerId || null,
          name: order.providerName || nameFromDict(order.providerId) || null,
          phone: order.providerPhone || providersDict[order.providerId]?.phone || providersDict[order.providerId]?.phoneNumber || null,
          isPrevious: false,
        };
      }

      // عالق: حالة نشطة بدون مزود — لا نعرض الملغي كأنه الحالي
      if (resolveDisplayStatus(order) !== 'searching') {
        return null;
      }

      return null;
    }

    if (order.providerId || order.providerName) {
      return {
        id: order.providerId || null,
        name: order.providerName || nameFromDict(order.providerId) || null,
        phone: order.providerPhone || providersDict[order.providerId]?.phone || providersDict[order.providerId]?.phoneNumber || null,
        isPrevious: false,
      };
    }

    const fromHistory = findLatestHistoryProvider(order, { preferAssigned: false });
    const id =
      order.previousProviderId ||
      order.cancelledBy ||
      fromHistory.id ||
      null;
    const name = fromHistory.name || nameFromDict(id);
    if (!id && !name) return null;

    return {
      id,
      name: name || (id ? `مزود ${String(id).slice(-6)}` : null),
      phone: providersDict[id]?.phone || providersDict[id]?.phoneNumber || null,
      isPrevious: true,
    };
  };

  /**
   * سبب واحد واضح — بدون تكرار ولا صياغة معقدة
   */
  const getOrderOutcomeSummary = (order) => {
    if (!order) return null;
    const displayStatus = resolveDisplayStatus(order);
    const providerCancels = getProviderCancelEvents(order);
    const latestProviderCancel = providerCancels[providerCancels.length - 1] || null;
    const providerReason = getProviderCancelReasonFromEvent(latestProviderCancel);
    const lastProvider = resolveDisplayProvider(order);
    const providerLabel = lastProvider?.name ? `«${lastProvider.name}»` : 'مزود';
    const isActive = ACTIVE_ORDER_STATUSES.includes(displayStatus);
    const stuckWithoutProvider =
      isActive &&
      displayStatus !== 'searching' &&
      !order.providerId &&
      !order.providerName;

    // طلب نشط بدون مزود معيّن = عالق (غالباً بعد سباق إلغاء/إعادة تعيين)
    if (stuckWithoutProvider) {
      return {
        reason: providerReason
          ? `طلب عالق: الحالة «${getStatusBadge(displayStatus).text}» بدون مزود. إلغاء سابق: ${providerReason}`
          : `طلب عالق: الحالة «${getStatusBadge(displayStatus).text}» بدون مزود معيّن`,
        tone: 'amber',
        stuck: true,
      };
    }

    // طلب نشط سليم: لا نعرض سبب إلغاء سابق كأنه النتيجة الحالية
    if (isActive) {
      return null;
    }

    if (displayStatus === 'timed_out') {
      if (providerReason) {
        return {
          reason: `${providerLabel} ألغى (${providerReason})، وبعدها ما أحد قبل وانتهت المهلة`,
          tone: 'purple',
          lastProvider,
        };
      }
      return {
        reason: 'انتهت المهلة — ما أحد قبل الطلب',
        tone: 'purple',
        lastProvider: lastProvider?.isPrevious ? lastProvider : null,
      };
    }

    if (
      order.status === 'canceled_by_provider' ||
      order.status === 'canceled_by_provider_with_reason'
    ) {
      const r = formatCancelReasonLabel(providerReason || order.cancelReason);
      return {
        reason: r ? `المزود ألغى — ${r}` : 'المزود ألغى الطلب',
        tone: 'red',
      };
    }

    if (
      order.status === 'canceled_by_client' ||
      order.status === 'canceled_by_client_with_reason'
    ) {
      const clientReason = formatCancelReasonLabel(order.cancelReason);
      return {
        reason: clientReason
          ? `العميل ألغى — ${clientReason}`
          : 'العميل ألغى الطلب',
        tone: 'orange',
      };
    }

    if (order.status === 'canceled_by_admin') {
      return {
        reason: order.cancelReason
          ? `الإدارة ألغت — ${order.cancelReason}`
          : 'الإدارة ألغت الطلب',
        tone: 'rose',
      };
    }

    // مكتمل أو حالة أخرى وفيها إلغاء سابق في الهيستري فقط
    if (providerReason && providerCancels.length > 0) {
      return {
        reason: `مزود ألغى قبل كذا — ${providerReason}`,
        tone: 'amber',
      };
    }

    return null;
  };

  const getServiceIcon = (serviceType) => {
    const icons = {
      tires: '🚗',
      battery: '🔋',
      locksmith: '🔐',
    };
    return icons[serviceType] || '📦';
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[420px] gap-4">
        <RefreshCw className="animate-spin text-gray-400" size={36} />
        <p className="text-gray-400 font-bold text-sm">جاري تحميل الطلبات…</p>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto" dir="rtl">

      {/* ── رأس الصفحة ── */}
      <div className="mb-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 bg-teal-100 rounded-2xl flex items-center justify-center flex-shrink-0">
            <ShoppingBag size={22} className="text-teal-600" />
          </div>
          <div>
            <h1 className="text-2xl font-black text-gray-800 leading-tight">إدارة الطلبات</h1>
            <p className="text-gray-400 text-sm font-medium">عرض ومتابعة جميع طلبات الخدمة — تحديث فوري</p>
          </div>
        </div>
        <button
          onClick={() => setIsManualModalOpen(true)}
          className="flex items-center gap-2 px-5 py-2.5 bg-teal-600 text-white rounded-xl hover:bg-teal-700 transition-all font-bold shadow-sm text-sm flex-shrink-0"
        >
          <Plus size={17} />
          إنشاء طلب يدوي
        </button>
      </div>

      {/* ── بطاقات الإحصاء — قابلة للنقر كفلتر ── */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7 gap-3 mb-6">
        {[
          {
            key: 'active',
            label: 'قيد التنفيذ',
            icon: Clock,
            value: requests.filter(o => ['searching','assigned','en_route','arrived','in_progress','pending_legal_docs'].includes(resolveDisplayStatus(o))).length,
            dot: 'bg-teal-500',
            active: 'bg-teal-600 border-teal-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-teal-300 text-gray-800',
          },
          {
            key: 'pending_review',
            label: 'قيد المراجعة',
            icon: AlertTriangle,
            value: requests.filter(o => o.status === 'pending_review').length,
            dot: 'bg-amber-500',
            active: 'bg-amber-500 border-amber-500 text-white',
            inactive: 'bg-white border-gray-200 hover:border-amber-300 text-gray-800',
          },
          {
            key: 'pending_payment',
            label: 'معلق لعدم الدفع',
            icon: AlertTriangle,
            value: requests.filter(o => o.status === 'pending_payment').length,
            dot: 'bg-rose-500',
            active: 'bg-rose-600 border-rose-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-rose-300 text-gray-800',
          },
          {
            key: 'no_providers_timeout',
            label: 'انتهاء المهلة',
            icon: XCircle,
            value: failedNeedAttemptIds.size,
            dot: 'bg-purple-500',
            active: 'bg-purple-600 border-purple-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-purple-300 text-gray-800',
          },
          {
            key: 'rejections_after_accept',
            label: 'إلغاء بعد القبول',
            icon: AlertCircle,
            value: requests.filter(o => {
              const wasAccepted = o.assignedAt || (Array.isArray(o.history) && o.history.some(h => h.status === 'assigned'));
              if (!wasAccepted) return false;
              return o.status?.includes('canceled') || (Array.isArray(o.history) && o.history.some(h => h.status?.includes('canceled') || h.action?.includes('cancellation')));
            }).length,
            dot: 'bg-red-500',
            active: 'bg-red-600 border-red-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-red-300 text-gray-800',
          },
          {
            key: 'cancelled_by_customer',
            label: 'إلغاء من العميل',
            icon: XCircle,
            value: requests.filter((r) => r.status === 'canceled_by_client' || r.status === 'canceled_by_client_with_reason').length,
            dot: 'bg-orange-500',
            active: 'bg-orange-600 border-orange-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-orange-300 text-gray-800',
          },
          {
            key: 'cancelled_by_provider',
            label: 'إلغاء من المزود',
            icon: XCircle,
            value: requests.filter(wasCancelledByProvider).length,
            dot: 'bg-rose-500',
            active: 'bg-rose-600 border-rose-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-rose-300 text-gray-800',
          },
          {
            key: 'completed',
            label: 'مكتملة',
            icon: CheckCircle,
            value: requests.filter(o => o.status === 'completed').length,
            dot: 'bg-green-500',
            active: 'bg-green-600 border-green-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-green-300 text-gray-800',
          },
          {
            key: 'low_rating',
            label: 'تقييم ٣★ أو أقل',
            icon: Star,
            value: requests.filter((o) => isLowRatedOrder(o)).length,
            dot: 'bg-orange-500',
            active: 'bg-orange-500 border-orange-500 text-white',
            inactive: 'bg-white border-gray-200 hover:border-orange-300 text-gray-800',
          },
          {
            key: 'all',
            label: 'إجمالي الطلبات',
            icon: Package,
            value: requests.length,
            dot: 'bg-blue-500',
            active: 'bg-blue-600 border-blue-600 text-white',
            inactive: 'bg-white border-gray-200 hover:border-blue-300 text-gray-800',
          },
        ].map(card => {
          const Icon = card.icon;
          const isActive = statusFilter === card.key;
          return (
            <button
              key={card.key}
              onClick={() => setStatusFilter(card.key)}
              className={`rounded-2xl p-4 border-2 text-right transition-all shadow-sm hover:shadow-md ${isActive ? card.active : card.inactive}`}
            >
              <div className="flex items-center justify-between mb-3">
                <div className={`w-2 h-2 rounded-full flex-shrink-0 ${isActive ? 'bg-white/60' : card.dot}`} />
                <Icon size={18} className={isActive ? 'text-white/80' : 'text-gray-400'} />
              </div>
              <p className={`text-2xl font-black leading-none mb-1.5 ${isActive ? 'text-white' : 'text-gray-800'}`}>
                {card.value}
              </p>
              <p className={`text-xs font-bold leading-tight ${isActive ? 'text-white/80' : 'text-gray-500'}`}>
                {card.label}
              </p>
            </button>
          );
        })}
      </div>

      {/* No Providers / Timeout - Alert Section */}
      {(() => {
        const noProvidersTimeoutOrders = requests.filter((o) => failedNeedAttemptIds.has(o.id));

        if (noProvidersTimeoutOrders.length > 0 && statusFilter === 'no_providers_timeout') {
          return (
            <div className="bg-gradient-to-r from-purple-50 to-pink-50 border-2 border-purple-300 rounded-xl sm:rounded-2xl shadow-lg p-4 sm:p-5 md:p-6 mb-4 sm:mb-6">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4 mb-3 sm:mb-4">
                <div className="flex items-center gap-2 sm:gap-3">
                  <XCircle className="text-purple-600 w-5 h-5 sm:w-6 sm:h-6 flex-shrink-0" />
                  <div>
                    <h3 className="text-base sm:text-lg font-bold text-purple-800">عدم وجود مزودين وانتهاء المهلة المحددة</h3>
                    <p className="text-xs sm:text-sm text-purple-600">طلبات تم إلغاؤها بسبب عدم وجود مزودين أو انتهاء وقت البحث</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="bg-purple-600 text-white px-3 sm:px-4 py-1.5 sm:py-2 rounded-full text-base sm:text-lg font-bold">
                    {noProvidersTimeoutOrders.length}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {noProvidersTimeoutOrders.slice(0, 6).map((order) => {
                  const cancelReason = order.cancelReason ||
                    (Array.isArray(order.history)
                      ? order.history.find(h => h.cancelReason)?.cancelReason
                      : '') ||
                    'لم يتم تحديد السبب';

                  // تحديد نوع السبب
                  let reasonType = 'غير محدد';
                  let reasonColor = 'text-purple-700';

                  if (cancelReason.includes('لا يوجد مزودين') || cancelReason.includes('لايوجد شبكة') || cancelReason.includes('نعتذر لايوجد شبكة')) {
                    reasonType = 'لا يوجد مزودين في المنطقة';
                    reasonColor = 'text-red-700';
                  } else if (cancelReason.includes('ضغط على الشبكة') || order.status === 'timed_out') {
                    reasonType = order.status === 'timed_out' ? 'انتهاء مهلة البحث' : 'ضغط على الشبكة';
                    reasonColor = 'text-orange-700';
                  } else if (cancelReason.includes('انتهى وقت البحث')) {
                    reasonType = 'انتهى وقت البحث';
                    reasonColor = 'text-yellow-700';
                  }

                  return (
                    <div
                      key={order.id}
                      className="bg-white rounded-lg p-4 border-l-4 border-purple-500"
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <p className="font-semibold text-gray-800 mb-1">
                            {order.serviceName || order.serviceType || 'خدمة'}
                          </p>
                          <p className="text-xs text-gray-600 mb-1">
                            الموقع: 
                            <button 
                              onClick={() => handleOpenLocation(order)}
                              className="mr-1 text-teal-600 font-bold hover:underline transition-all"
                            >
                              {order.location || 'غير محدد'}
                            </button>
                          </p>
                          <p className={`text-xs font-semibold mt-2 ${reasonColor}`}>
                            ⚠️ {reasonType}
                          </p>
                          <p className="text-xs text-gray-500 mt-1">
                            {(() => {
                              if (!order.createdAt) return '-';
                              let date;
                              if (order.createdAt?.toMillis) {
                                date = new Date(order.createdAt.toMillis());
                              } else if (order.createdAt?.toDate) {
                                date = order.createdAt.toDate();
                              } else if (order.createdAt?.seconds) {
                                date = new Date(order.createdAt.seconds * 1000);
                              } else {
                                date = new Date(order.createdAt);
                              }
                              return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm', { locale: ar });
                            })()}
                          </p>
                        </div>
                        <button
                          onClick={() => setSelectedRequest(order)}
                          className="text-purple-600 hover:text-purple-800 text-xs font-semibold"
                        >
                          عرض التفاصيل
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              {noProvidersTimeoutOrders.length > 6 && (
                <p className="text-sm text-purple-600 mt-2 text-center">
                  و {noProvidersTimeoutOrders.length - 6} حالة أخرى...
                </p>
              )}
            </div>
          );
        }
        return null;
      })()}

      {/* Rejections After Acceptance - Alert Section */}
      {(() => {
        const providerRejectionsAfterAccept = requests.filter(
          o => {
            const hadProviderCancel = o.status === 'canceled_by_provider' || o.status === 'canceled_by_provider_with_reason' ||
              (Array.isArray(o.history) && o.history.some(h => h.action === 'provider_cancellation' || h.status === 'canceled_by_provider' || h.status === 'canceled_by_provider_with_reason'));
            if (!hadProviderCancel) return false;
            const wasAccepted = o.assignedAt ||
              (Array.isArray(o.history) && o.history.some(h => h.status === 'assigned'));
            return wasAccepted;
          }
        );

        const clientRejectionsAfterAccept = requests.filter(
          o => {
            if (o.status !== 'canceled_by_client' && o.status !== 'canceled_by_client_with_reason') {
              return false;
            }
            // التحقق من أن الطلب تم قبوله أولاً
            const wasAccepted = o.assignedAt ||
              (Array.isArray(o.history) && o.history.some(h => h.status === 'assigned'));
            return wasAccepted;
          }
        );

        const allRejections = [...providerRejectionsAfterAccept, ...clientRejectionsAfterAccept];

        if (allRejections.length > 0 && statusFilter === 'rejections_after_accept') {
          return (
            <div className="bg-gradient-to-r from-red-50 to-orange-50 border-2 border-red-300 rounded-2xl shadow-lg p-6 mb-6">
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-3">
                  <AlertCircle className="text-red-600" size={24} />
                  <div>
                    <h3 className="text-lg font-bold text-red-800">الرفض والإلغاء بعد قبول الطلبات</h3>
                    <p className="text-sm text-red-600">حالات رفض المزود أو العميل بعد قبول الطلب</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="bg-red-600 text-white px-4 py-2 rounded-full text-lg font-bold">
                    {providerRejectionsAfterAccept.length} مزود
                  </span>
                  <span className="bg-orange-600 text-white px-4 py-2 rounded-full text-lg font-bold">
                    {clientRejectionsAfterAccept.length} عميل
                  </span>
                </div>
              </div>

              {/* Provider Rejections */}
              {providerRejectionsAfterAccept.length > 0 && (
                <div className="mb-4">
                  <div className="flex items-center gap-2 mb-3">
                    <div className="w-3 h-3 bg-red-600 rounded-full"></div>
                    <h4 className="font-semibold text-red-800">رفض المزودين ({providerRejectionsAfterAccept.length})</h4>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {providerRejectionsAfterAccept.slice(0, 4).map((order) => {
                      const cancelEvent = Array.isArray(order.history)
                        ? order.history.find(h => h.action === 'provider_cancellation' || h.status === 'canceled_by_provider' || h.status === 'canceled_by_provider_with_reason')
                        : null;
                      const reason = order.cancelReason || cancelEvent?.cancelReason || cancelEvent?.reason || (cancelEvent?.message?.split('السبب: ')[1]) || 'لم يتم تحديد السبب';

                      return (
                        <div
                          key={order.id}
                          className="bg-white rounded-xl p-4 border border-red-200 border-r-4 border-r-red-500 shadow-sm"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex-1 min-w-0">
                              <p className="font-bold text-gray-800 mb-1">
                                {order.serviceName || order.serviceType || 'خدمة'}
                              </p>
                              <p className="text-xs text-gray-600 mb-2">
                                المزود: {order.providerName ? (
                                  <button
                                    type="button"
                                    onClick={(e) => handleProviderClick(order, e)}
                                    className="font-semibold text-teal-600 hover:text-teal-700 underline decoration-dotted cursor-pointer"
                                  >
                                    {order.providerName}
                                  </button>
                                ) : (
                                  <span className="font-semibold">غير محدد</span>
                                )}
                              </p>
                              <div className="bg-red-50 rounded-lg px-3 py-2 border border-red-100">
                                <p className="text-xs font-bold text-red-700 mb-0.5">سبب الإلغاء</p>
                                <p className="text-sm text-red-800">{reason}</p>
                              </div>
                            </div>
                            <button
                              onClick={() => setSelectedRequest(order)}
                              className="text-red-600 hover:text-red-800 text-xs font-semibold flex-shrink-0"
                            >
                              عرض التفاصيل
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {providerRejectionsAfterAccept.length > 4 && (
                    <p className="text-sm text-red-600 mt-2 text-center">
                      و {providerRejectionsAfterAccept.length - 4} حالة أخرى...
                    </p>
                  )}
                </div>
              )}

              {/* Client Rejections */}
              {clientRejectionsAfterAccept.length > 0 && (
                <div>
                  <div className="flex items-center gap-2 mb-3">
                    <div className="w-3 h-3 bg-orange-600 rounded-full"></div>
                    <h4 className="font-semibold text-orange-800">إلغاء العملاء ({clientRejectionsAfterAccept.length})</h4>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {clientRejectionsAfterAccept.slice(0, 4).map((order) => {
                      const cancelEvent = Array.isArray(order.history)
                        ? order.history.find(h => h.status === 'canceled_by_client' || h.status === 'canceled_by_client_with_reason')
                        : null;
                      const reason = order.cancelReason || cancelEvent?.cancelReason || 'لم يتم تحديد السبب';

                      return (
                        <div
                          key={order.id}
                          className="bg-white rounded-lg p-4 border-l-4 border-orange-500"
                        >
                          <div className="flex items-start justify-between">
                            <div className="flex-1">
                              <p className="font-semibold text-gray-800 mb-1">
                                {order.serviceName || order.serviceType || 'خدمة'}
                              </p>
                              <p className="text-xs text-gray-600 mb-1">
                                المزود: {order.providerName ? (
                                  <button
                                    type="button"
                                    onClick={(e) => handleProviderClick(order, e)}
                                    className="font-semibold text-teal-600 hover:text-teal-700 underline decoration-dotted cursor-pointer"
                                  >
                                    {order.providerName}
                                  </button>
                                ) : (
                                  <span className="font-semibold">غير محدد</span>
                                )}
                              </p>
                              <p className="text-xs text-orange-700 font-semibold mt-2">
                                ⚠️ السبب: {reason}
                              </p>
                            </div>
                            <button
                              onClick={() => setSelectedRequest(order)}
                              className="text-orange-600 hover:text-orange-800 text-xs font-semibold"
                            >
                              عرض التفاصيل
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {clientRejectionsAfterAccept.length > 4 && (
                    <p className="text-sm text-orange-600 mt-2 text-center">
                      و {clientRejectionsAfterAccept.length - 4} حالة أخرى...
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        }
        return null;
      })()}

      {/* ── شريط الفلاتر والبحث ── */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 mb-5 space-y-3">

        {/* صف البحث */}
        <div className="relative">
          <Search className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" size={16} />
          <input
            type="text"
            placeholder="ابحث برقم الطلب، جوال العميل، اسم المزود، نوع الخدمة…"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pr-10 pl-10 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm focus:border-teal-400 focus:bg-white focus:outline-none transition-all"
            dir="rtl"
          />
          {isSearchingUids && (
            <div className="absolute left-3.5 top-1/2 -translate-y-1/2">
              <RefreshCw size={15} className="animate-spin text-teal-500" />
            </div>
          )}
        </div>
        {searchTerm.trim() && dateRangeFilter !== 'all' && (
          <p className="text-xs text-gray-500 -mt-1">
            البحث ضمن الفترة المحددة فقط —{' '}
            <button type="button" onClick={() => setDateRangeFilter('all')} className="font-bold text-teal-700 underline">
              ابحث في كل الفترات
            </button>
          </p>
        )}

        {/* صف الفلاتر */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {/* الفترة الزمنية */}
          <div className="relative">
            <select
              value={dateRangeFilter}
              onChange={(e) => setDateRangeFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                dateRangeFilter !== 'all'
                  ? 'bg-indigo-50 border-indigo-300 text-indigo-800 focus:border-indigo-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل الفترات</option>
              <option value="24h">خلال ٢٤ ساعة</option>
              <option value="7d">خلال أسبوع</option>
              <option value="30d">خلال شهر</option>
              <option value="90d">خلال ٩٠ يوم</option>
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* الحالة */}
          <div className="relative">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                statusFilter === 'low_rating'
                  ? 'bg-orange-50 border-orange-300 text-orange-800 focus:border-orange-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل الحالات</option>
              <option value="active">قيد التنفيذ</option>
              <option value="pending_client_confirmation">بانتظار التأكيد</option>
              <option value="pending_review">قيد المراجعة</option>
              <option value="pending_payment">معلق لعدم الدفع</option>
              <option value="completed">مكتملة</option>
              <option value="low_rating">تقييم ٣ نجوم أو أقل</option>
              <option value="cancelled">ملغاة (الكل)</option>
              <option value="cancelled_by_customer">ملغاة من العميل</option>
              <option value="cancelled_by_provider">ملغاة من المزود</option>
              <option value="no_providers_timeout">فشل العثور على مزود</option>
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* المدينة */}
          <div className="relative">
            <select
              value={cityFilter}
              onChange={(e) => setCityFilter(e.target.value)}
              className="w-full appearance-none pr-3 pl-7 py-2 bg-gray-50 border border-gray-200 rounded-xl text-sm font-semibold text-gray-700 focus:outline-none focus:border-teal-400 cursor-pointer"
            >
              <option value="all">كل المدن</option>
              {cities.map(city => (
                <option key={city.id} value={city.id}>{city.name}</option>
              ))}
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* الخدمة */}
          <div className="relative">
            <select
              value={serviceFilter}
              onChange={(e) => setServiceFilter(e.target.value)}
              className="w-full appearance-none pr-3 pl-7 py-2 bg-gray-50 border border-gray-200 rounded-xl text-sm font-semibold text-gray-700 focus:outline-none focus:border-teal-400 cursor-pointer"
            >
              <option value="all">كل الخدمات</option>
              {services.map(service => (
                <option key={service.id} value={service.id}>{service.name}</option>
              ))}
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* SLA */}
          <div className="relative">
            <select
              value={slaFilter}
              onChange={(e) => setSlaFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                slaFilter !== 'all'
                  ? 'bg-red-50 border-red-300 text-red-700 focus:border-red-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل أوقات الوصول</option>
              <option value="under_15">وصول ١٥ دقيقة أو أقل</option>
              <option value="over_15">وصول أكثر من ١٥ دقيقة</option>
              <option value="completed_slow_arrival">مكتملة متأخرة (الفعلي ضعف المتوقع)</option>
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* سبب الإلغاء — الأكثر تكراراً أولاً */}
          <div className="relative">
            <select
              value={cancelReasonFilter}
              onChange={(e) => setCancelReasonFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                cancelReasonFilter !== 'all'
                  ? 'bg-rose-50 border-rose-300 text-rose-800 focus:border-rose-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل أسباب الإلغاء</option>
              {cancelReasonOptions.map((item) => (
                <option key={item.label} value={item.label}>
                  {item.label} ({item.count})
                </option>
              ))}
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>

          {/* مزودون سبق لهم تنفيذ طلبات */}
          <div className="relative">
            <select
              value={executedProviderFilter}
              onChange={(e) => setExecutedProviderFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                executedProviderFilter !== 'all'
                  ? 'bg-teal-50 border-teal-300 text-teal-800 focus:border-teal-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل المزودين</option>
              <option value="executed">مزودون سبق لهم تنفيذ طلبات</option>
              <option value="never_executed">مزودون لم ينفذوا أي طلب</option>
            </select>
            {loadingExecutedProviders ? (
              <RefreshCw size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-teal-600 animate-spin" />
            ) : (
              <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            )}
          </div>

          {/* طلبات تغيّرت خدمتها عن طلب العميل الأصلي */}
          <div className="relative">
            <select
              value={serviceChangeFilter}
              onChange={(e) => setServiceChangeFilter(e.target.value)}
              className={`w-full appearance-none pr-3 pl-7 py-2 border rounded-xl text-sm font-semibold focus:outline-none cursor-pointer transition-colors ${
                serviceChangeFilter !== 'all'
                  ? 'bg-violet-50 border-violet-300 text-violet-800 focus:border-violet-400'
                  : 'bg-gray-50 border-gray-200 text-gray-700 focus:border-teal-400'
              }`}
            >
              <option value="all">كل الطلبات (الخدمة)</option>
              <option value="any">خدمة معدّلة عن الأصل</option>
              <option value="upgraded">طلبات تم ترقيتها</option>
              <option value="changed">معدّلة بسعر أقل/مساوٍ</option>
              <option value="pending">اقتراح مزود بانتظار العميل</option>
              <option value="unanswered">اقتراح بلا رد حتى انتهاء الطلب</option>
            </select>
            <ChevronDown size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          </div>
        </div>
      </div>

      <CityRanking requests={requests} cities={cities} selectedCityId={cityFilter} onSelectCity={setCityFilter} />

      {/* المحاولات مقابل الاحتياج الفعلي — عميل يعيد الطلب يُحسب احتياجاً واحداً */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-3">
        {[
          { label: 'المحاولات (الطلبات)', value: customerDemand.attempts, hint: 'كل طلب أُرسل' },
          { label: 'العملاء', value: customerDemand.uniqueCustomers, hint: 'بدون تكرار' },
          { label: 'احتياج فعلي', value: customerDemand.needs, hint: 'نفس العميل والقسم، خلال ٣ ساعات و٢ كم، والمحاولة السابقة لم تكتمل = احتياج واحد' },
          { label: 'احتياج تمت خدمته', value: customerDemand.servedNeeds, hint: 'اكتمل بطلب واحد على الأقل' },
        ].map((tile) => (
          <div key={tile.label} className="bg-white rounded-xl border border-gray-100 p-3" title={tile.hint}>
            <div className="text-[11px] font-semibold text-gray-500">{tile.label}</div>
            <div className="text-xl font-black text-gray-900 mt-0.5">{tile.value}</div>
          </div>
        ))}
      </div>

      {/* ── قائمة الطلبات ── */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3 px-1">
        <ExportButtons baseName="orders" columns={buildOrderExportColumns} rows={filteredRequests} />
        <span className="text-sm text-gray-500 font-medium">
          يعرض <strong className="text-gray-800">{filteredRequests.length}</strong> طلب
          {statusFilter === 'low_rating' && (
            <span className="mr-2 text-orange-600 font-bold">
              · تقييم ٣ نجوم أو أقل
              {filteredRequests.length > 0 && (() => {
                const counts = { 1: 0, 2: 0, 3: 0 };
                filteredRequests.forEach((o) => {
                  const r = getOrderRating(o);
                  if (r === 1 || r === 2 || r === 3) counts[r] += 1;
                });
                return (
                  <span className="text-orange-500/90 font-semibold mr-1">
                    (★1: {counts[1]} · ★2: {counts[2]} · ★3: {counts[3]})
                  </span>
                );
              })()}
            </span>
          )}
        </span>
        {searchTerm && (
          <button onClick={() => setSearchTerm('')} className="text-xs text-teal-600 font-bold hover:underline">
            مسح البحث ✕
          </button>
        )}
      </div>

      <div className="space-y-3">
        {filteredRequests.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-100 p-14 flex flex-col items-center text-center">
            <div className="w-16 h-16 bg-gray-50 rounded-full flex items-center justify-center mb-4">
              <ShoppingBag size={28} className="text-gray-300" />
            </div>
            <h3 className="text-base font-bold text-gray-600 mb-1">لا توجد طلبات</h3>
            <p className="text-gray-400 text-sm">جرّب تغيير الفلاتر أو مصطلح البحث</p>
          </div>
        ) : (
          filteredRequests.slice(0, visibleCount).map((order) => {
            const displayStatus = resolveDisplayStatus(order);
            const statusBadge = getStatusBadge(displayStatus);
            const isActive = ['searching','assigned','en_route','arrived','in_progress'].includes(displayStatus);
            return (
              <div
                key={order.id}
                className={`bg-white rounded-2xl border-2 overflow-hidden transition-all hover:shadow-md ${
                  displayStatus === 'completed'       ? 'border-green-200' :
                  displayStatus === 'pending_review'  ? 'border-amber-300' :
                  displayStatus === 'pending_payment' ? 'border-rose-300' :
                  displayStatus === 'timed_out'       ? 'border-purple-200' :
                  isActive                           ? 'border-teal-200'  :
                  displayStatus?.includes('canceled') ? 'border-red-200'   : 'border-gray-100'
                }`}
              >
                <div className="p-4 sm:p-5">
                  {/* ── صف الرأس: أيقونة + معلومات + سعر + أزرار ── */}
                  <div className="flex items-start gap-3">
                    {/* أيقونة الخدمة */}
                    <div className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 ${
                      isActive ? 'bg-teal-100' :
                      displayStatus === 'completed' ? 'bg-green-100' :
                      displayStatus === 'pending_review' ? 'bg-amber-100' :
                      displayStatus === 'pending_payment' ? 'bg-rose-100' :
                      displayStatus === 'timed_out' ? 'bg-purple-100' :
                      displayStatus?.includes('canceled') ? 'bg-red-50' : 'bg-gray-100'
                    }`}>
                      <ShoppingBag size={20} className={
                        isActive ? 'text-teal-600' :
                        displayStatus === 'completed' ? 'text-green-600' :
                        displayStatus === 'pending_review' ? 'text-amber-600' :
                        displayStatus === 'pending_payment' ? 'text-rose-600' :
                        displayStatus === 'timed_out' ? 'text-purple-500' :
                        displayStatus?.includes('canceled') ? 'text-red-400' : 'text-gray-400'
                      } />
                    </div>

                    {/* المعلومات الرئيسية */}
                    <div className="flex-1 min-w-0">
                      {/* عنوان + رقم + شارة الحالة + تقييم */}
                      <div className="flex flex-wrap items-center gap-2 mb-1.5">
                        <h3 className="text-base font-bold text-gray-800 leading-tight">
                          {order.serviceName || order.serviceType || 'خدمة'}
                        </h3>
                        {(() => {
                          const badge = serviceChangeBadge(order);
                          if (!badge) return null;
                          const info = resolveServiceChange(order);
                          const cfg = {
                            upgraded: { text: 'مُرقّى', cls: 'bg-violet-100 text-violet-800 border-violet-200' },
                            changed: { text: 'خدمة معدّلة', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
                            pending: { text: 'اقتراح تعديل', cls: 'bg-sky-50 text-sky-800 border-sky-200' },
                            unanswered: { text: 'اقتراح بلا رد', cls: 'bg-gray-100 text-gray-600 border-gray-200' },
                          }[badge];
                          return (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border ${cfg.cls}`}
                              title={`الأصلي: ${info.original.name || '—'}${info.original.price != null ? ` (${info.original.price} ر.س)` : ''}`}
                            >
                              <TrendingUp className="w-3 h-3" />
                              {cfg.text}
                            </span>
                          );
                        })()}
                        <span className="text-[11px] text-gray-400 font-medium bg-gray-50 px-2 py-0.5 rounded-full border border-gray-100">
                          {formatOrderNumberLabel(order.orderNumber)}
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${statusBadge.color}`}>
                          {statusBadge.text}
                        </span>
                        {(() => {
                          const rating = getOrderRating(order);
                          if (rating == null && order.status !== 'completed') return null;
                          const isLow = rating != null && rating <= 3;
                          return (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold border ${
                                rating == null
                                  ? 'bg-gray-50 text-gray-500 border-gray-100'
                                  : isLow
                                    ? 'bg-orange-50 text-orange-700 border-orange-200'
                                    : 'bg-amber-50 text-amber-700 border-amber-200'
                              }`}
                              title={rating != null ? `تقييم العميل: ${rating} من 5` : 'لم يُقيَّم بعد'}
                            >
                              <span className="inline-flex items-center gap-0.5" dir="ltr">
                                {[1, 2, 3, 4, 5].map((star) => (
                                  <Star
                                    key={star}
                                    size={11}
                                    className={
                                      rating != null && star <= rating
                                        ? isLow
                                          ? 'fill-orange-500 text-orange-500'
                                          : 'fill-amber-500 text-amber-500'
                                        : 'text-gray-300'
                                    }
                                  />
                                ))}
                              </span>
                              <span>
                                {rating != null ? `${rating}/5` : 'لم يُقيّم'}
                              </span>
                            </span>
                          );
                        })()}
                      </div>

                      {/* شريط المعلومات: مدينة + موقع + تاريخ + مزود */}
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500">
                        {(order.city || order.cityId) && (
                          <span className="flex items-center gap-1 text-teal-600 font-semibold">
                            <MapPin size={12} className="shrink-0" />
                            {cities.find(c => c.id === order.cityId)?.name || order.city}
                          </span>
                        )}
                        {order.location && (
                          <button
                            onClick={() => handleOpenLocation(order)}
                            className="flex items-center gap-1 text-gray-500 hover:text-teal-600 transition-colors"
                          >
                            <MapPin size={12} className="shrink-0 text-gray-400" />
                            <span className="truncate max-w-[200px]">{order.location}</span>
                          </button>
                        )}
                        <span className="flex items-center gap-1">
                          <Clock size={12} className="shrink-0" />
                          {(() => {
                            if (!order.createdAt) return '-';
                            let date;
                            if (order.createdAt?.toMillis) date = new Date(order.createdAt.toMillis());
                            else if (order.createdAt?.toDate) date = order.createdAt.toDate();
                            else if (order.createdAt?.seconds) date = new Date(order.createdAt.seconds * 1000);
                            else date = new Date(order.createdAt);
                            return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm', { locale: ar });
                          })()}
                        </span>
                        {(() => {
                          const displayProvider = resolveDisplayProvider(order);
                          if (!displayProvider?.name) return null;
                          return (
                            <span className="flex items-center gap-1">
                              <User size={12} className="shrink-0 text-gray-400" />
                              {displayProvider.isPrevious && (
                                <span className="text-gray-400">آخر مزود:</span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => handleProviderClick(order, e)}
                                className="text-teal-600 hover:text-teal-700 font-semibold underline decoration-dotted"
                              >
                                {displayProvider.name}
                              </button>
                            </span>
                          );
                        })()}
                      </div>
                    </div>

                    {/* السعر + الأزرار */}
                    <div className="flex flex-col items-end gap-2.5 flex-shrink-0">
                      <div className="text-left">
                        <p className="text-xl font-black text-green-600 leading-none">
                          {resolveOrderPrice(order)} <span className="text-sm font-bold text-green-500">ر.س</span>
                        </p>
                        {order.status === 'completed' && order.commission != null && (
                          <p className="text-[11px] font-bold text-teal-600 mt-0.5">عمولة: {order.commission} ر.س</p>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => setSelectedRequest(order)}
                          className="flex items-center gap-1.5 px-3 py-1.5 bg-teal-50 text-teal-700 rounded-lg hover:bg-teal-100 transition-all text-xs font-bold border border-teal-100"
                        >
                          <Eye size={13} />
                          عرض
                        </button>
                        <button
                          onClick={(e) => handleEditClick(order, e)}
                          className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-50 text-gray-600 rounded-lg hover:bg-gray-100 transition-all text-xs font-bold border border-gray-200"
                        >
                          <Edit size={13} />
                          تعديل
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* ── شريط التنبيهات: السبب + الوصول ── */}
                  {(() => {
                    const chips = [];
                    const outcome = getOrderOutcomeSummary(order);

                    if (outcome?.reason) {
                      const toneClass =
                        outcome.tone === 'purple'
                          ? 'bg-purple-50 text-purple-800 border-purple-200'
                          : outcome.tone === 'red'
                            ? 'bg-red-50 text-red-800 border-red-200'
                            : outcome.tone === 'orange'
                              ? 'bg-orange-50 text-orange-800 border-orange-200'
                              : outcome.tone === 'amber'
                                ? 'bg-amber-50 text-amber-900 border-amber-200'
                                : 'bg-rose-50 text-rose-800 border-rose-200';
                      chips.push(
                        <span
                          key="reason"
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border ${toneClass} max-w-full`}
                          title={outcome.reason}
                        >
                          <Info size={11} />
                          السبب: {outcome.reason}
                        </span>
                      );
                    }

                    // SLA = وقت/مسافة الوصول وقت القبول (نفس تطبيق المزود)
                    const arrival = resolveOrderArrival(order);
                    const arrivalChip = formatArrivalChip(arrival);
                    if (arrivalChip) {
                      chips.push(
                        <span
                          key="sla"
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border bg-green-50 text-green-700 border-green-200`}
                          title={arrivalChip.title}
                        >
                          <Clock size={11} />
                          {arrivalChip.label}
                          {arrivalChip.isGoogle ? (
                            <span className="text-[10px] font-semibold opacity-80">Maps</span>
                          ) : (
                            <span className="text-[10px] font-black text-amber-700">تقديري</span>
                          )}
                        </span>
                      );
                    }

                    const actualArrivalMinutes = resolveActualArrivalMinutes(order);
                    if (actualArrivalMinutes != null) {
                      // أحمر فقط إن بلغ الفعلي ضعف المتوقع؛ دونه أخضر (حد 15 د مؤجل لمرحلة رفع الجودة)
                      const delay = resolveOrderDelay(order);
                      const isLate = delay?.isDelayed === true;
                      chips.push(
                        <span
                          key="actual-arrival"
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border ${isLate ? 'bg-red-50 text-red-700 border-red-200' : delay ? 'bg-green-50 text-green-700 border-green-200' : 'bg-gray-50 text-gray-700 border-gray-200'}`}
                          title={order.actual_geofence_arrival_at
                            ? 'من قبول المزود حتى دخوله 500م من موقع العميل (موثّق بالموقع)'
                            : 'طلب قديم قبل اعتماد نطاق 500م — الوقت حتى ضغط «وصلت»'}
                        >
                          <Clock size={11} />
                          {order.actual_geofence_arrival_at
                            ? <>وصل (دخل 500م) خلال {actualArrivalMinutes} د</>
                            : <>وصل خلال {actualArrivalMinutes} د <span className="text-[10px] opacity-70">(طلب قديم)</span></>}
                          {isLate && <span className="text-[10px] font-black">متأخر (ضعف المتوقع)</span>}
                        </span>
                      );
                    } else {
                      if (isArrivalNotDetected(order)) {
                        chips.push(
                          <span
                            key="actual-arrival"
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border border-dashed bg-gray-50 text-gray-600 border-gray-300"
                            title="لم يصل موقع المزود وهو ضمن 500م من العميل (غالباً توقف إرسال موقعه) — لا يدخل مؤشرات الأداء"
                          >
                            <Clock size={11} />
                            لم يُرصد دخوله نطاق 500م
                          </span>
                        );
                      }
                    }

                    if (chips.length === 0) return null;
                    return (
                      <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap gap-2">
                        {chips}
                      </div>
                    );
                  })()}
                </div>
              </div>
            );
          })
        )}
        {filteredRequests.length > visibleCount && (
          <button
            onClick={() => setVisibleCount((c) => c + ORDERS_PAGE_SIZE)}
            className="w-full py-3 bg-white rounded-2xl border border-gray-200 text-sm font-bold text-teal-600 hover:bg-teal-50"
          >
            عرض المزيد ({filteredRequests.length - visibleCount} متبقي)
          </button>
        )}
      </div>

      {/* Order Details Modal */}
      {
        selectedRequest && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-3 sm:p-4 md:p-6">
            <div className="bg-white rounded-xl sm:rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-auto">
              <div className="p-4 sm:p-5 md:p-6 border-b border-gray-200">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg sm:text-xl md:text-2xl font-bold text-gray-800 flex items-center gap-2">
                    تفاصيل الطلب
                    <span className="text-sm font-normal text-gray-500">رقم {formatOrderNumberLabel(selectedRequest.orderNumber)}</span>
                  </h2>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => {
                        handleEditClick(selectedRequest);
                        setSelectedRequest(null);
                      }}
                      className="flex items-center gap-1.5 px-4 py-2 bg-blue-50 text-blue-600 rounded-xl hover:bg-blue-100 transition-all text-sm font-bold shadow-sm border border-blue-100"
                    >
                      <Edit size={16} />
                      تعديل الطلب
                    </button>
                    <button
                      onClick={() => setSelectedRequest(null)}
                      className="text-gray-400 hover:text-gray-600 transition-colors"
                    >
                      <X size={24} />
                    </button>
                  </div>
                </div>
              </div>
              <div className="p-4 sm:p-5 md:p-6 space-y-3 sm:space-y-4">
                {selectedRequest.id && (
                  <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 sm:p-4">
                    <p className="text-xs font-semibold text-gray-500 mb-1">معرّف Firebase (للتشخيص)</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="text-xs sm:text-sm text-gray-800 break-all font-mono flex-1" dir="ltr">
                        {selectedRequest.id}
                      </code>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(selectedRequest.id);
                            setCopiedRequestId(true);
                            setTimeout(() => setCopiedRequestId(false), 2000);
                          } catch {
                            alert('تعذر النسخ — انسخ النص يدوياً');
                          }
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 text-white text-xs font-semibold rounded-lg hover:bg-teal-700 shrink-0"
                      >
                        {copiedRequestId ? <Check size={14} /> : <Copy size={14} />}
                        {copiedRequestId ? 'تم النسخ' : 'نسخ'}
                      </button>
                      <a
                        href={`/admin/dispatch-diagnostics?requestId=${encodeURIComponent(selectedRequest.id)}`}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-amber-100 text-amber-900 text-xs font-semibold rounded-lg hover:bg-amber-200 shrink-0"
                      >
                        <Stethoscope size={14} />
                        تشخيص التوزيع
                      </a>
                    </div>
                    <p className="text-[11px] text-gray-400 mt-2">
                      رقم الطلب {formatOrderNumberLabel(selectedRequest.orderNumber)} للعرض فقط؛ التشخيص يحتاج المعرّف أعلاه.
                    </p>
                  </div>
                )}
                {/* تفاصيل العميل */}
                {loadingCustomer ? (
                  <div className="bg-blue-50 rounded-xl p-4 text-center">
                    <p className="text-sm text-gray-500">جاري تحميل بيانات العميل...</p>
                  </div>
                ) : !selectedCustomer && customerLoadError ? (
                  <div className="bg-amber-50 rounded-xl p-4 border border-amber-200 text-sm">
                    <p className="font-semibold text-amber-800">{customerLoadError}</p>
                    {(selectedRequest.customerName || selectedRequest.customerPhone) && (
                      <p className="text-gray-700 mt-1">
                        {selectedRequest.customerName || ''}{' '}
                        <span dir="ltr">{formatPhoneWith00(selectedRequest.customerPhone || '')}</span>
                      </p>
                    )}
                    <p className="text-[11px] text-gray-500 mt-1 font-mono" dir="ltr">
                      {selectedRequest.customerId || selectedRequest.userId || selectedRequest.uid}
                    </p>
                  </div>
                ) : selectedCustomer ? (
                  <div className="bg-gradient-to-r from-blue-50 to-indigo-50 rounded-xl p-4 sm:p-5 border border-blue-200 mb-4">
                    <div className="flex items-center gap-3 mb-3">
                      <div className="w-12 h-12 bg-blue-500 rounded-full flex items-center justify-center">
                        <User className="text-white w-6 h-6" />
                      </div>
                      <div>
                        <h3 className="text-lg sm:text-xl font-bold text-gray-800">
                          {selectedCustomer.firstName || ''} {selectedCustomer.lastName || ''}
                        </h3>
                        <p className="text-sm text-gray-600">
                          العميل{selectedCustomer.customerNumber ? <span className="font-bold" dir="ltr"> · <Link to={`/admin/account-history?q=${selectedCustomer.customerNumber}`} className="text-teal-700 underline decoration-dotted hover:text-teal-900" title="سجل الحساب">{selectedCustomer.customerNumber}</Link></span> : null}
                        </p>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                      {selectedCustomer.phone && (
                        <div className="bg-white rounded-lg p-3 border border-blue-100">
                          <div className="flex items-center gap-2 mb-1">
                            <Phone className="w-4 h-4 text-gray-600" />
                            <h4 className="font-semibold text-xs sm:text-sm text-gray-700">رقم الجوال</h4>
                          </div>
                          {(() => {
                            const rawPhone = selectedCustomer.phone || selectedCustomer.phoneNumber || '';
                            const displayPhone = formatPhoneWith00(rawPhone);
                            const waPhone = phoneForWhatsApp(rawPhone);
                            if (!displayPhone) {
                              return <p className="text-sm text-gray-800">غير محدد</p>;
                            }
                            return (
                              <div className="flex flex-wrap items-center gap-2">
                                <p className="text-sm text-gray-800 font-semibold tracking-wide" dir="ltr">
                                  {displayPhone}
                                </p>
                                <button
                                  type="button"
                                  onClick={() => copyCustomerPhone(rawPhone)}
                                  title="نسخ الرقم"
                                  className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-gray-100 text-gray-700 hover:bg-blue-50 hover:text-blue-700 transition-colors"
                                >
                                  {copiedCustomerPhone ? <Check size={15} className="text-teal-600" /> : <Copy size={15} />}
                                </button>
                                {waPhone && (
                                  <a
                                    href={`https://wa.me/${waPhone}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title="فتح واتساب"
                                    className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#25D366]/10 text-[#25D366] hover:bg-[#25D366]/20 transition-colors"
                                  >
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                                      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.435 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
                                    </svg>
                                  </a>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      )}
                      {selectedCustomer.email && (
                        <div className="bg-white rounded-lg p-3 border border-blue-100">
                          <div className="flex items-center gap-2 mb-1">
                            <Mail className="w-4 h-4 text-gray-600" />
                            <h4 className="font-semibold text-xs sm:text-sm text-gray-700">البريد الإلكتروني</h4>
                          </div>
                          <p className="text-sm text-gray-800 break-words">{selectedCustomer.email}</p>
                        </div>
                      )}
                      {selectedCustomer.city && (
                        <div className="bg-white rounded-lg p-3 border border-blue-100">
                          <div className="flex items-center gap-2 mb-1">
                            <MapPin className="w-4 h-4 text-gray-600" />
                            <h4 className="font-semibold text-xs sm:text-sm text-gray-700">المدينة</h4>
                          </div>
                          <p className="text-sm text-gray-800">{selectedCustomer.city}</p>
                        </div>
                      )}
                      {selectedCustomer.carModel && (
                        <div className="bg-white rounded-lg p-3 border border-blue-100">
                          <div className="flex items-center gap-2 mb-1">
                            <Package className="w-4 h-4 text-gray-600" />
                            <h4 className="font-semibold text-xs sm:text-sm text-gray-700">نوع السيارة</h4>
                          </div>
                          <p className="text-sm text-gray-800">{selectedCustomer.carModel}</p>
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}

                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">نوع الخدمة</h3>
                  <p className="text-sm sm:text-base text-gray-800">{selectedRequest.serviceType || selectedRequest.serviceName || '—'}</p>
                </div>
                {selectedRequest.serviceOption && (
                  <div>
                    <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الخدمة المحددة</h3>
                    <p className="text-sm sm:text-base text-gray-800">{selectedRequest.serviceOption}</p>
                  </div>
                )}
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الموقع</h3>
                  <p className="text-sm sm:text-base text-gray-800 mb-2">{selectedRequest.location || 'غير محدد'}</p>
                  {(selectedRequest.coordinates?.latitude || selectedRequest.coordinates?.lat) && (
                    <a
                      href={`https://www.google.com/maps?q=${selectedRequest.coordinates?.latitude || selectedRequest.coordinates?.lat},${selectedRequest.coordinates?.longitude || selectedRequest.coordinates?.lng}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-2 px-4 py-2 bg-blue-50 text-blue-700 rounded-lg hover:bg-blue-100 transition-all text-sm font-semibold border border-blue-200"
                    >
                      <MapPin size={16} />
                      فتح في خرائط جوجل
                    </a>
                  )}
                  {(() => {
                    const arrivalChip = formatArrivalChip(resolveOrderArrival(selectedRequest));
                    if (!arrivalChip) return null;
                    return (
                      <div
                        className={`mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold border bg-green-50 text-green-700 border-green-200`}
                        title={arrivalChip.title}
                      >
                        <Clock size={14} />
                        {arrivalChip.label}
                        {arrivalChip.isGoogle ? (
                          <span className="text-[11px] font-semibold opacity-80">Maps</span>
                        ) : (
                          <span className="text-[11px] font-black text-amber-700">تقديري</span>
                        )}
                      </div>
                    );
                  })()}
                </div>
                <div className="grid grid-cols-2 gap-4 bg-gray-50 p-4 rounded-xl">
                  <div>
                    <h3 className="font-semibold text-xs sm:text-sm text-gray-600 mb-1">سعر الخدمة</h3>
                    <p className="text-lg font-bold text-green-600">{resolveOrderPrice(selectedRequest)} ر.س</p>
                  </div>
                  {selectedRequest.status === 'completed' && (
                    <div>
                      <h3 className="font-semibold text-xs sm:text-sm text-gray-600 mb-1">العمولة المستقطعة</h3>
                      <p className="text-lg font-bold text-teal-600">{selectedRequest.commission || 0} ر.س</p>
                    </div>
                  )}
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الحالة</h3>
                  <span
                    className={`inline-block px-2 sm:px-3 py-1 rounded-full text-xs sm:text-sm font-semibold ${getStatusBadge(resolveDisplayStatus(selectedRequest)).color
                      }`}
                  >
                    {getStatusBadge(resolveDisplayStatus(selectedRequest)).text}
                  </span>

                  {['searching', 'assigned', 'en_route', 'arrived', 'in_progress', 'pending_client_confirmation', 'pending_review', 'pending_payment', 'pending_legal_docs', 'completed'].includes(selectedRequest.status) && (
                    <div className="mt-4 p-4 rounded-xl border border-rose-200 bg-rose-50">
                      <div className="flex items-start gap-3">
                        <AlertTriangle className="text-rose-600 flex-shrink-0 mt-0.5" size={18} />
                        <div className="flex-1 min-w-0">
                          <p className="font-bold text-rose-800 text-sm">إلغاء إداري</p>
                          <p className="text-xs text-rose-700 mt-1 leading-relaxed">
                            {selectedRequest.status === 'completed'
                              ? selectedRequest.commissionDeducted
                                ? `سيتم إلغاء الطلب واسترجاع ${(selectedRequest.commission || selectedRequest.commissionRefundAmount || 10)} ر.س تلقائياً لمحفظة المزود.`
                                : 'سيتم إلغاء الطلب بدون استرجاع عمولة (لم يُسجَّل خصم عمولة).'
                              : 'سيتم إلغاء الطلب وإشعار العميل والمزود (إن وُجد) مع ذكر السبب.'}
                          </p>

                          {!showCancelCompletedConfirm ? (
                            <button
                              type="button"
                              onClick={() => setShowCancelCompletedConfirm(true)}
                              className="mt-3 inline-flex items-center gap-2 px-4 py-2 bg-rose-600 text-white rounded-lg hover:bg-rose-700 font-semibold text-sm"
                            >
                              <XCircle size={16} />
                              إلغاء إداري
                            </button>
                          ) : (
                            <div className="mt-3 space-y-3">
                              <textarea
                                value={cancelCompletedReason}
                                onChange={(e) => setCancelCompletedReason(e.target.value)}
                                rows={2}
                                placeholder="سبب الإلغاء (مطلوب)"
                                required
                                className="w-full px-3 py-2 border border-rose-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-rose-300"
                              />
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  disabled={cancellingCompleted}
                                  onClick={handleCancelOrderByAdmin}
                                  className="inline-flex items-center gap-2 px-4 py-2 bg-rose-600 text-white rounded-lg hover:bg-rose-700 disabled:opacity-50 font-semibold text-sm"
                                >
                                  {cancellingCompleted ? (
                                    <>
                                      <RefreshCw size={14} className="animate-spin" />
                                      جاري الإلغاء...
                                    </>
                                  ) : (
                                    selectedRequest.status === 'completed' ? 'تأكيد الإلغاء واسترجاع العمولة' : 'تأكيد الإلغاء الإداري'
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={cancellingCompleted}
                                  onClick={() => {
                                    setShowCancelCompletedConfirm(false);
                                    setCancelCompletedReason('');
                                  }}
                                  className="px-4 py-2 bg-white text-rose-700 border border-rose-200 rounded-lg hover:bg-rose-100 font-semibold text-sm"
                                >
                                  تراجع
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {selectedRequest.status === 'canceled_by_admin' && (
                    <div className="mt-3 p-3 rounded-xl border border-rose-200 bg-rose-50 text-sm text-rose-800">
                      <p className="font-bold">ملغي من الإدارة</p>
                      {selectedRequest.cancelReason && (
                        <p className="mt-1">السبب: {selectedRequest.cancelReason}</p>
                      )}
                      {selectedRequest.commissionRefunded && (
                        <p className="mt-1 font-semibold">
                          تم استرجاع {selectedRequest.commissionRefundAmount || selectedRequest.commission || 10} ر.س للمزود
                        </p>
                      )}
                    </div>
                  )}

                  {/* السبب — صندوق واحد بس + آخر مزود لو انمسح بعد الإلغاء */}
                  {(() => {
                    const outcome = getOrderOutcomeSummary(selectedRequest);
                    const displayProvider = resolveDisplayProvider(selectedRequest);
                    if (!outcome?.reason && !displayProvider?.name) return null;
                    const boxClass =
                      outcome?.tone === 'purple'
                        ? 'bg-purple-50 border-purple-200 text-purple-900'
                        : outcome?.tone === 'red'
                          ? 'bg-red-50 border-red-200 text-red-900'
                          : outcome?.tone === 'orange'
                            ? 'bg-orange-50 border-orange-200 text-orange-900'
                            : outcome?.tone === 'amber'
                              ? 'bg-amber-50 border-amber-200 text-amber-900'
                              : 'bg-rose-50 border-rose-200 text-rose-900';
                    return (
                      <div className={`mt-3 p-4 rounded-xl border ${boxClass || 'bg-gray-50 border-gray-200 text-gray-800'}`}>
                        <div className="flex items-start gap-2">
                          <Info className="w-5 h-5 flex-shrink-0 mt-0.5" />
                          <div className="min-w-0">
                            {outcome?.reason && (
                              <>
                                <p className="text-xs font-semibold opacity-70 mb-1">السبب</p>
                                <p className="font-bold text-base leading-7">{outcome.reason}</p>
                              </>
                            )}
                            {displayProvider?.name && (
                              <div className={`${outcome?.reason ? 'mt-3 pt-3 border-t border-current/10' : ''}`}>
                                <p className="text-xs font-semibold opacity-70 mb-1">
                                  {displayProvider.isPrevious ? 'آخر مزود على الطلب' : 'المزود'}
                                </p>
                                <button
                                  type="button"
                                  onClick={(e) => handleProviderClick(selectedRequest, e)}
                                  className="font-bold text-sm underline decoration-dotted hover:opacity-80"
                                >
                                  {displayProvider.name}
                                  {displayProvider.phone ? ` · ${displayProvider.phone}` : ''}
                                </button>
                                {displayProvider.isPrevious && (
                                  <p className="text-xs mt-1.5 opacity-75 leading-5">
                                    بيانات المزود تتنمسح تلقائياً بعد الإلغاء لأن النظام يرجع يدور على بديل.
                                  </p>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* تفاصيل إلغاء المزود — فقط إذا الحالة النهائية إلغاء مزود */}
                  {(() => {
                    const isFinalProviderCancel =
                      selectedRequest.status === 'canceled_by_provider' ||
                      selectedRequest.status === 'canceled_by_provider_with_reason';
                    if (!isFinalProviderCancel) return null;

                    const cancelEvents = getProviderCancelEvents(selectedRequest);
                    if (cancelEvents.length === 0) return null;

                    const latestCancel = cancelEvents[cancelEvents.length - 1];
                    const reason = getProviderCancelReasonFromEvent(latestCancel) || 'ما انكتب سبب';

                    return (
                      <div className="space-y-3">
                        <div className="mt-3 p-4 border border-r-4 rounded-xl shadow-sm bg-red-50 border-red-200 border-r-red-500">
                          <div className="flex items-center gap-2 mb-3">
                            <XCircle className="w-5 h-5 flex-shrink-0 text-red-600" />
                            <h4 className="text-base font-bold text-red-800">إلغاء المزود</h4>
                          </div>
                          <dl className="space-y-2 text-sm">
                            <div>
                              <dt className="font-semibold mb-0.5 text-red-600">سبب الإلغاء</dt>
                              <dd className="rounded-lg px-3 py-2 border bg-white/60 text-red-800 border-red-100">
                                {reason}
                              </dd>
                            </div>
                            {latestCancel?.timestamp && (
                              <div>
                                <dt className="font-semibold mb-0.5 text-red-600">وقت الإلغاء</dt>
                                <dd className="text-red-700">
                                  {format(new Date(latestCancel.timestamp), 'dd MMMM yyyy، الساعة HH:mm', { locale: ar })}
                                </dd>
                              </div>
                            )}
                            {latestCancel?.providerId && (
                              <div>
                                <dt className="font-semibold mb-0.5 text-red-600">معرف المزود</dt>
                                <dd className="font-mono text-xs text-red-700">{latestCancel.providerId}</dd>
                              </div>
                            )}
                          </dl>
                        </div>

                        {cancelEvents.length > 1 && (
                          <div className="mt-2 p-3 bg-gray-50 border border-gray-200 rounded-lg">
                            <h4 className="text-xs font-bold text-gray-700 mb-2">إلغاءات سابقة ({cancelEvents.length - 1})</h4>
                            <div className="space-y-2">
                              {cancelEvents.slice(0, -1).reverse().map((event, idx) => (
                                <div key={idx} className="text-xs border-b border-gray-100 pb-2 last:border-0">
                                  <p className="font-semibold text-gray-700">
                                    {getProviderCancelReasonFromEvent(event) || event.message || 'تم رفض الطلب'}
                                  </p>
                                  <p className="text-gray-400 mt-0.5">
                                    {event.timestamp && format(new Date(event.timestamp), 'dd MMM، HH:mm', { locale: ar })}
                                  </p>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* معلق لعدم الدفع — ملاحظة الإدارة */}
                  {selectedRequest.status === 'pending_payment' && (
                    <div className="mt-3 p-4 bg-rose-50 border border-rose-200 rounded-xl shadow-sm">
                      <div className="flex items-center gap-2 mb-2">
                        <AlertTriangle className="w-5 h-5 text-rose-600 flex-shrink-0" />
                        <h4 className="text-base font-bold text-rose-800">الطلب معلق لعدم الدفع</h4>
                      </div>
                      <p className="text-sm text-rose-700">
                        {selectedRequest.paymentHoldReason || 'لم يسدد العميل قيمة الخدمة بعد. لا يستطيع طلب خدمة جديدة حتى يُغلق هذا الطلب (مكتمل أو ملغي).'}
                      </p>
                    </div>
                  )}

                  {/* Completion Denial Reason - سبب رفض الانتهاء */}
                  {(selectedRequest.status === 'pending_review' && selectedRequest.pendingReviewReason) && (
                    <div className="mt-3 p-4 bg-amber-50 border border-amber-200 border-r-4 border-r-amb-500 rounded-xl shadow-sm">
                      <div className="flex items-center gap-2 mb-3">
                        <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0" />
                        <h4 className="text-base font-bold text-amber-800">
                          رفض تأكيد الانتهاء من العميل
                        </h4>
                      </div>
                      <dl className="space-y-2 text-sm">
                        <div>
                          <dt className="text-amber-600 font-semibold mb-0.5">سبب الرفض</dt>
                          <dd className="text-amber-800 bg-white/60 rounded-lg px-3 py-2 border border-amber-100">
                            {selectedRequest.pendingReviewReason}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-amber-600 font-semibold mb-0.5">الحالة الحالية</dt>
                          <dd className="text-amber-700">
                            الطلب قيد المراجعة من قبل الإدارة
                          </dd>
                        </div>
                      </dl>
                    </div>
                  )}

                  {/* Client Cancellation */}
                  {(selectedRequest.status === 'canceled_by_client' || selectedRequest.status === 'canceled_by_client_with_reason') && (
                    (() => {
                      const cancelEvent = Array.isArray(selectedRequest.history)
                        ? selectedRequest.history.find(h => h.status === 'canceled_by_client' || h.status === 'canceled_by_client_with_reason')
                        : null;
                      const reason = formatCancelReasonLabel(
                        selectedRequest.cancelReason || cancelEvent?.cancelReason
                      );
                      const wasAccepted = selectedRequest.assignedAt || (Array.isArray(selectedRequest.history) && selectedRequest.history.some(h => h.status === 'assigned'));

                      // 1) إذا كانت أسباب timeout/لا يوجد مزودين => استخدم بلوك الـ timeout الحالي
                      const timeoutReasons = [
                        'لا يوجد مزودين متاحين',
                        'ضغط على الشبكة',
                        'انتهى وقت البحث',
                        'نعتذر لايوجد شبكة متاحة في منطقتكم',
                        'نعتذر يوجد ضغط على الشبكة في الوقت الحالي',
                        'لايوجد شبكة متاحة',
                        'لايوجد شبكة متاحة'
                      ];

                      const isTimeoutReason =
                        selectedRequest.status === 'timed_out' ||
                        (typeof reason === 'string' && timeoutReasons.some(r => reason.includes(r)));

                      if ((selectedRequest.status === 'timed_out' || !wasAccepted) && reason && isTimeoutReason) {
                        let reasonType = 'غير محدد';
                        let bgColor = 'bg-purple-50';
                        let borderColor = 'border-purple-500';
                        let textColor = 'text-purple-800';
                        let reasonTextColor = 'text-purple-700';

                        if (reason.includes('لا يوجد مزودين') || reason.includes('لايوجد شبكة') || reason.includes('نعتذر لايوجد شبكة')) {
                          reasonType = 'لا يوجد مزودين في المنطقة';
                          bgColor = 'bg-red-50';
                          borderColor = 'border-red-500';
                          textColor = 'text-red-800';
                          reasonTextColor = 'text-red-700';
                        } else if (reason.includes('ضغط على الشبكة') || selectedRequest.status === 'timed_out') {
                          reasonType = selectedRequest.status === 'timed_out' ? 'انتهاء مهلة البحث' : 'ضغط على الشبكة';
                          bgColor = 'bg-orange-50';
                          borderColor = 'border-orange-500';
                          textColor = 'text-orange-800';
                          reasonTextColor = 'text-orange-700';
                        } else if (reason.includes('انتهى وقت البحث')) {
                          reasonType = 'انتهى وقت البحث';
                          bgColor = 'bg-yellow-50';
                          borderColor = 'border-yellow-500';
                          textColor = 'text-yellow-800';
                          reasonTextColor = 'text-yellow-700';
                        }

                        return (
                          <div className={`mt-3 p-3 ${bgColor} border-r-4 ${borderColor} rounded-lg`}>
                            <p className={`text-sm font-semibold ${textColor} mb-2`}>
                              ⚠️ عدم وجود مزودين وانتهاء المهلة المحددة
                            </p>
                            <p className={`text-sm ${reasonTextColor} mb-2`}>
                              <span className="font-semibold">نوع السبب:</span> {reasonType}
                            </p>
                            <p className={`text-sm ${reasonTextColor}`}>
                              <span className="font-semibold">السبب الكامل:</span> {reason}
                            </p>
                            {selectedRequest.cancelledAt && (
                              <p className={`text-xs ${reasonTextColor} mt-2`}>
                                وقت الإلغاء: {(() => {
                                  const date = selectedRequest.cancelledAt?.toMillis
                                    ? new Date(selectedRequest.cancelledAt.toMillis())
                                    : new Date(selectedRequest.cancelledAt);
                                  return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm', { locale: ar });
                                })()}
                              </p>
                            )}
                          </div>
                        );
                      }

                      // 2) إلغاء العميل: اعرض السبب حتى لو لم يتم قبول الطلب (wasAccepted=false)
                      if (reason) {
                        return (
                          <div className="mt-3 p-3 bg-orange-50 border-r-4 border-orange-500 rounded-lg">
                            <p className="text-sm font-semibold text-orange-800 mb-2">
                              {wasAccepted ? '⚠️ إلغاء العميل بعد قبول الطلب' : 'إلغاء العميل'}
                            </p>
                            <p className="text-sm text-orange-700">
                              <span className="font-semibold">السبب:</span> {reason}
                            </p>
                            {selectedRequest.cancelledBy && (
                              <p className="text-xs text-orange-600 mt-2">
                                معرف العميل: {selectedRequest.cancelledBy}
                              </p>
                            )}
                            {selectedRequest.cancelledAt && (
                              <p className="text-xs text-orange-600 mt-1">
                                وقت الإلغاء: {(() => {
                                  const date = selectedRequest.cancelledAt?.toMillis
                                    ? new Date(selectedRequest.cancelledAt.toMillis())
                                    : new Date(selectedRequest.cancelledAt);
                                  return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm', { locale: ar });
                                })()}
                              </p>
                            )}
                          </div>
                        );
                      }

                      return null;
                    })()
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6">
                  <div>
                    <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">السعر الإجمالي</h3>
                    <p className="text-xl sm:text-2xl font-black text-green-600">
                      {resolveOrderPrice(selectedRequest)} ر.س
                    </p>
                  </div>
                  {selectedRequest.status === 'completed' && (
                    <div>
                      <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">عمولة الإدارة</h3>
                      <p className="text-xl sm:text-2xl font-black text-red-500">
                        {selectedRequest.commission || 10} ر.س
                      </p>
                    </div>
                  )}
                </div>
                {selectedRequest.status === 'completed' && (
                  <div className="bg-green-50 rounded-xl p-4 border border-green-100">
                    <h3 className="font-semibold text-sm text-green-800 mb-1">صافي ربح المزود</h3>
                    <p className="text-2xl font-black text-green-700">
                      {resolveOrderPrice(selectedRequest) - (selectedRequest.commission || 10)} ر.س
                    </p>
                  </div>
                )}

                {/* الطلب الأصلي ↔ النهائي + سجل تعديلات الخدمة (مزود ↔ عميل ↔ إدارة) */}
                <RequestDiagnosticsCard order={selectedRequest} />

                {(() => {
                  const info = resolveServiceChange(selectedRequest);
                  if (!info || (!info.changed && !info.pendingProposal && !info.unansweredProposal && info.events.length === 0)) {
                    return null;
                  }
                  const fmtDate = (ms) => {
                    if (!ms) return '';
                    try { return format(new Date(ms), 'dd MMM yyyy, HH:mm', { locale: ar }); } catch (_) { return ''; }
                  };
                  const providerNameById = (id) => {
                    if (!id) return null;
                    const p = providersDict[id];
                    const fromDict = p
                      ? (p.name || p.fullName || p.displayName || [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || null)
                      : null;
                    return fromDict || (selectedRequest.providerId === id ? selectedRequest.providerName : null) || `…${String(id).slice(-6)}`;
                  };
                  const priceText = (v) => (v != null ? `${v} ر.س` : '—');
                  const appliedByText = {
                    admin: 'عدّلتها الإدارة',
                    provider: 'عدّلها المزود مباشرة',
                    customer: 'وافق العميل على اقتراح المزود',
                  }[info.changedByRole] || null;
                  return (
                    <div className="bg-violet-50 rounded-xl p-4 sm:p-5 border border-violet-100 space-y-4">
                      <h3 className="font-semibold text-sm sm:text-base text-violet-900 flex items-center gap-2">
                        <TrendingUp className="w-4 h-4 text-violet-600" />
                        {info.isUpgrade ? 'طلب مُرقّى' : info.changed ? 'تعديل على الخدمة' : 'اقتراح تعديل الخدمة'}
                      </h3>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="bg-white rounded-xl border border-gray-200 p-3">
                          <p className="text-xs text-gray-500 mb-1">طلب العميل الأصلي</p>
                          <p className="font-bold text-gray-900">{info.original.name || '—'}</p>
                          <p className="text-sm text-gray-600 mt-0.5">{priceText(info.original.price)}</p>
                        </div>
                        <div className={`bg-white rounded-xl border p-3 ${info.changed ? 'border-violet-300' : 'border-gray-200'}`}>
                          <p className="text-xs text-gray-500 mb-1">{info.changed ? 'الخدمة النهائية' : 'الخدمة الحالية'}</p>
                          <p className="font-bold text-gray-900">{info.final.name || '—'}</p>
                          <p className="text-sm text-gray-600 mt-0.5">
                            {priceText(info.final.price)}
                            {info.changed && info.priceDiff != null && info.priceDiff !== 0 && (
                              <span className={`mr-2 font-bold ${info.priceDiff > 0 ? 'text-violet-700' : 'text-amber-700'}`}>
                                ({info.priceDiff > 0 ? '+' : ''}{info.priceDiff} ر.س)
                              </span>
                            )}
                          </p>
                        </div>
                      </div>

                      <div className="text-sm text-gray-700 space-y-1">
                        {info.proposedBy && (
                          <p>
                            اقترح التعديل: <strong>{providerNameById(info.proposedBy)}</strong>
                            {info.proposedAt ? <span className="text-gray-500"> · {fmtDate(info.proposedAt)}</span> : null}
                          </p>
                        )}
                        {info.changed && appliedByText && (
                          <p>
                            التطبيق: <strong>{appliedByText}</strong>
                            {info.approvedAt ? <span className="text-gray-500"> · {fmtDate(info.approvedAt)}</span> : null}
                          </p>
                        )}
                        {(info.pendingProposal || info.unansweredProposal) && info.proposedService && (
                          <p className={info.pendingProposal ? 'text-sky-800' : 'text-gray-600'}>
                            {info.pendingProposal ? 'بانتظار رد العميل على: ' : 'بقي بلا رد حتى انتهاء الطلب: '}
                            <strong>{info.proposedService.name}</strong> ({priceText(info.proposedService.price)})
                          </p>
                        )}
                        {(info.proposals > 0 || info.rejections > 0) && (
                          <p className="text-xs text-gray-500">
                            اقتراحات المزود: {info.proposals} · موافقات: {info.approvals} · رفض: {info.rejections}
                          </p>
                        )}
                      </div>

                      {info.events.length > 0 && (
                        <div className="space-y-2">
                          {info.events.map((e, idx) => (
                            <div key={`svc-ev-${idx}`} className="bg-white rounded-xl border border-violet-100 p-3 text-sm">
                              <p className="font-semibold text-gray-800 leading-6">{e.message || 'تحديث على الخدمة'}</p>
                              {e.oldService?.name && e.newService?.name && (
                                <p className="text-xs text-gray-600 mt-1">
                                  {e.oldService.name}{e.oldService.price != null ? ` (${e.oldService.price} ر.س)` : ''}
                                  {' ← '}
                                  {e.newService.name}{e.newService.price != null ? ` (${e.newService.price} ر.س)` : ''}
                                </p>
                              )}
                              <p className="text-xs text-violet-600 mt-1">
                                بواسطة: {e.by}{e.at ? ` · ${fmtDate(e.at)}` : ''}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Timeline Section */}
                <div className="bg-gray-50 rounded-xl p-4 sm:p-5 border border-gray-200">
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-4 flex items-center gap-2">
                    <Clock className="w-4 h-4 sm:w-5 sm:h-5 text-gray-600" />
                    <span>الخط الزمني للطلب</span>
                  </h3>
                  <div className="space-y-3 sm:space-y-4">
                    {/* وقت الإنشاء */}
                    <div className="flex items-start gap-2 sm:gap-3">
                      <div className="flex flex-col items-center pt-0.5 sm:pt-1 flex-shrink-0">
                        <div className="w-2.5 h-2.5 sm:w-3 sm:h-3 bg-blue-500 rounded-full"></div>
                        <div className="w-0.5 h-full bg-gray-300 mt-1"></div>
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-gray-800 text-xs sm:text-sm md:text-base mb-1">وقت الإنشاء</p>
                        <p className="text-gray-600 text-xs sm:text-sm break-words">
                          {(() => {
                            if (!selectedRequest.createdAt) return '-';

                            let date;
                            if (selectedRequest.createdAt?.toMillis) {
                              date = new Date(selectedRequest.createdAt.toMillis());
                            } else if (selectedRequest.createdAt?.toDate) {
                              date = selectedRequest.createdAt.toDate();
                            } else if (selectedRequest.createdAt?.seconds) {
                              date = new Date(selectedRequest.createdAt.seconds * 1000);
                            } else {
                              date = new Date(selectedRequest.createdAt);
                            }

                            return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm:ss', { locale: ar });
                          })()}
                        </p>
                      </div>
                    </div>

                    {/* وقت قبول المزود */}
                    {(() => {
                      const assignedAt = selectedRequest.assignedAt ||
                        (Array.isArray(selectedRequest.history)
                          ? selectedRequest.history.find(h => h.status === 'assigned' || h.action === 'assigned')?.timestamp
                          : null);

                      if (!assignedAt) return null;

                      let assignedDate;
                      if (assignedAt?.toMillis) {
                        assignedDate = new Date(assignedAt.toMillis());
                      } else if (assignedAt?.toDate) {
                        assignedDate = assignedAt.toDate();
                      } else if (assignedAt?.seconds) {
                        assignedDate = new Date(assignedAt.seconds * 1000);
                      } else {
                        assignedDate = new Date(assignedAt);
                      }

                      if (isNaN(assignedDate.getTime())) return null;

                      return (
                        <div className="flex items-start gap-2 sm:gap-3">
                          <div className="flex flex-col items-center pt-0.5 sm:pt-1 flex-shrink-0">
                            <div className="w-2.5 h-2.5 sm:w-3 sm:h-3 bg-green-500 rounded-full"></div>
                            <div className="w-0.5 h-full bg-gray-300 mt-1"></div>
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-gray-800 text-xs sm:text-sm md:text-base mb-1">وقت قبول المزود</p>
                            <p className="text-gray-600 text-xs sm:text-sm break-words">
                              {format(assignedDate, 'dd MMM yyyy, HH:mm:ss', { locale: ar })}
                            </p>
                            {selectedRequest.createdAt && (() => {
                              let createdDate;
                              if (selectedRequest.createdAt?.toMillis) {
                                createdDate = new Date(selectedRequest.createdAt.toMillis());
                              } else if (selectedRequest.createdAt?.toDate) {
                                createdDate = selectedRequest.createdAt.toDate();
                              } else if (selectedRequest.createdAt?.seconds) {
                                createdDate = new Date(selectedRequest.createdAt.seconds * 1000);
                              } else {
                                createdDate = new Date(selectedRequest.createdAt);
                              }
                              if (!isNaN(createdDate.getTime())) {
                                const diffMinutes = Math.round((assignedDate - createdDate) / (1000 * 60));
                                return (
                                  <p className="text-xs text-gray-500 mt-1">
                                    (بعد {diffMinutes} دقيقة من الإنشاء)
                                  </p>
                                );
                              }
                              return null;
                            })()}
                          </div>
                        </div>
                      );
                    })()}

                    {/* وقت التنفيذ / الإكمال */}
                    {(() => {
                      const completedAt = selectedRequest.completedAt ||
                        (Array.isArray(selectedRequest.history)
                          ? selectedRequest.history.find(h => h.status === 'completed' || h.action === 'completed')?.timestamp
                          : null);

                      if (!completedAt) return null;

                      let completedDate;
                      if (completedAt?.toMillis) {
                        completedDate = new Date(completedAt.toMillis());
                      } else if (completedAt?.toDate) {
                        completedDate = completedAt.toDate();
                      } else if (completedAt?.seconds) {
                        completedDate = new Date(completedAt.seconds * 1000);
                      } else {
                        completedDate = new Date(completedAt);
                      }

                      if (isNaN(completedDate.getTime())) return null;

                      return (
                        <div className="flex items-start gap-2 sm:gap-3">
                          <div className="flex flex-col items-center pt-0.5 sm:pt-1 flex-shrink-0">
                            <div className="w-2.5 h-2.5 sm:w-3 sm:h-3 bg-teal-500 rounded-full"></div>
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="font-semibold text-gray-800 text-xs sm:text-sm md:text-base mb-1">وقت التنفيذ</p>
                            <p className="text-gray-600 text-xs sm:text-sm break-words">
                              {format(completedDate, 'dd MMM yyyy, HH:mm:ss', { locale: ar })}
                            </p>
                            {selectedRequest.createdAt && (() => {
                              let createdDate;
                              if (selectedRequest.createdAt?.toMillis) {
                                createdDate = new Date(selectedRequest.createdAt.toMillis());
                              } else if (selectedRequest.createdAt?.toDate) {
                                createdDate = selectedRequest.createdAt.toDate();
                              } else if (selectedRequest.createdAt?.seconds) {
                                createdDate = new Date(selectedRequest.createdAt.seconds * 1000);
                              } else {
                                createdDate = new Date(selectedRequest.createdAt);
                              }
                              if (!isNaN(createdDate.getTime())) {
                                const diffMinutes = Math.round((completedDate - createdDate) / (1000 * 60));
                                const diffHours = Math.floor(diffMinutes / 60);
                                const remainingMinutes = diffMinutes % 60;
                                const timeText = diffHours > 0
                                  ? `${diffHours} ساعة و ${remainingMinutes} دقيقة`
                                  : `${diffMinutes} دقيقة`;
                                return (
                                  <p className="text-xs text-gray-500 mt-1">
                                    (بعد {timeText} من الإنشاء)
                                  </p>
                                );
                              }
                              return null;
                            })()}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                </div>

                {/* Rating Section — عرض وتعديل من الأدمن */}
                {(selectedRequest.rated || selectedRequest.status === 'completed' || selectedRequest.providerId) && (
                  <div className="bg-yellow-50 rounded-xl p-4 border border-yellow-100">
                    <div className="flex items-center justify-between gap-3 mb-3">
                      <h3 className="font-semibold text-gray-700 flex items-center gap-2">
                        <Star className="text-yellow-500 fill-yellow-500" size={20} />
                        تقييم العميل
                      </h3>
                      {!isEditingRating && (
                        <button
                          type="button"
                          onClick={startEditRating}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded-lg bg-white border border-yellow-200 text-yellow-800 hover:bg-yellow-100"
                        >
                          <Edit size={14} />
                          {selectedRequest.rated ? 'تعديل التقييم' : 'إضافة تقييم'}
                        </button>
                      )}
                    </div>

                    {isEditingRating ? (
                      <div className="space-y-3">
                        <div className="flex items-center gap-1 flex-wrap">
                          {[1, 2, 3, 4, 5].map((star) => (
                            <button
                              key={star}
                              type="button"
                              onClick={() => setRatingForm((f) => ({ ...f, rating: star }))}
                              className="p-0.5"
                              aria-label={`${star} نجوم`}
                            >
                              <Star
                                size={28}
                                className={star <= ratingForm.rating
                                  ? 'text-yellow-500 fill-yellow-500'
                                  : 'text-gray-300'}
                              />
                            </button>
                          ))}
                          <span className="mr-2 font-bold text-gray-700">
                            ({ratingForm.rating || 0}/5)
                          </span>
                        </div>
                        <textarea
                          value={ratingForm.comment}
                          onChange={(e) => setRatingForm((f) => ({ ...f, comment: e.target.value }))}
                          rows={3}
                          placeholder="تعليق التقييم (اختياري)"
                          className="w-full px-3 py-2 rounded-lg border border-yellow-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-yellow-400"
                          dir="rtl"
                        />
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={savingRating}
                            onClick={handleSaveRating}
                            className="px-4 py-2 rounded-lg bg-teal-600 text-white font-semibold hover:bg-teal-700 disabled:opacity-50"
                          >
                            {savingRating ? 'جاري الحفظ...' : 'حفظ التقييم'}
                          </button>
                          <button
                            type="button"
                            disabled={savingRating}
                            onClick={() => setIsEditingRating(false)}
                            className="px-4 py-2 rounded-lg bg-gray-200 text-gray-700 font-semibold hover:bg-gray-300"
                          >
                            إلغاء
                          </button>
                        </div>
                      </div>
                    ) : selectedRequest.rated ? (
                      <>
                        <div className="flex items-center gap-1 mb-2">
                          {[...Array(5)].map((_, i) => (
                            <Star
                              key={i}
                              size={20}
                              className={`${i < selectedRequest.rating
                                ? 'text-yellow-500 fill-yellow-500'
                                : 'text-gray-300'
                                }`}
                            />
                          ))}
                          <span className="mr-2 font-bold text-gray-700">
                            ({selectedRequest.rating}/5)
                          </span>
                        </div>
                        {selectedRequest.ratingComment && (
                          <p className="text-gray-600 text-sm bg-white p-3 rounded-lg border border-yellow-100 italic">
                            "{selectedRequest.ratingComment}"
                          </p>
                        )}
                        {selectedRequest.ratedAt && (
                          <p className="text-xs text-gray-500 mt-2">
                            تاريخ التقييم: {format(
                              selectedRequest.ratedAt?.toMillis
                                ? new Date(selectedRequest.ratedAt.toMillis())
                                : new Date(selectedRequest.ratedAt),
                              'dd MMM yyyy, HH:mm',
                              { locale: ar }
                            )}
                          </p>
                        )}
                        {selectedRequest.ratingUpdatedByAdmin && (
                          <p className="text-xs text-teal-700 mt-1 font-semibold">تم تعديله من لوحة الإدارة</p>
                        )}
                      </>
                    ) : (
                      <p className="text-sm text-gray-500">لم يُقيَّم هذا الطلب بعد — يمكنك إضافة تقييم من الإدارة.</p>
                    )}
                  </div>
                )}

                {/* Car Plate Image */}
                {selectedRequest.carPlateImage && (
                  <div>
                    <h3 className="font-semibold text-gray-700 mb-3">صورة لوحة السيارة</h3>
                    <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-teal-400 transition-all">
                      <img
                        src={selectedRequest.carPlateImage}
                        alt="لوحة السيارة"
                        className="w-full h-auto object-cover cursor-pointer"
                        onClick={() => window.open(selectedRequest.carPlateImage, '_blank')}
                      />
                      <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                        <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={32} />
                      </div>
                    </div>
                    {selectedRequest.carPlateImageTimestamp && (
                      <p className="text-xs text-gray-500 mt-2">
                        تم الرفع: {format(new Date(selectedRequest.carPlateImageTimestamp), 'dd MMM yyyy, HH:mm', { locale: ar })}
                      </p>
                    )}
                  </div>
                )}

                {/* Service Documentation Images (Before/After) */}
                {(selectedRequest.serviceDocumentationBefore || selectedRequest.serviceDocumentationAfter) && (
                  <div>
                    <h3 className="font-semibold text-gray-700 mb-3">صور توثيق الخدمة</h3>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Before Image */}
                      {selectedRequest.serviceDocumentationBefore && (
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <span className="px-2 py-1 bg-orange-100 text-orange-700 text-xs font-semibold rounded">قبل الخدمة</span>
                          </div>
                          <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-orange-400 transition-all">
                            <img
                              src={selectedRequest.serviceDocumentationBefore}
                              alt="قبل الخدمة"
                              className="w-full h-48 object-cover cursor-pointer"
                              onClick={() => window.open(selectedRequest.serviceDocumentationBefore, '_blank')}
                            />
                            <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                              <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={28} />
                            </div>
                          </div>
                          {selectedRequest.serviceDocumentationBeforeTimestamp && (
                            <p className="text-xs text-gray-500 mt-1">
                              {format(new Date(selectedRequest.serviceDocumentationBeforeTimestamp), 'HH:mm', { locale: ar })}
                            </p>
                          )}
                        </div>
                      )}

                      {/* After Image */}
                      {selectedRequest.serviceDocumentationAfter && (
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <span className="px-2 py-1 bg-green-100 text-green-700 text-xs font-semibold rounded">بعد الخدمة</span>
                          </div>
                          <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-green-400 transition-all">
                            <img
                              src={selectedRequest.serviceDocumentationAfter}
                              alt="بعد الخدمة"
                              className="w-full h-48 object-cover cursor-pointer"
                              onClick={() => window.open(selectedRequest.serviceDocumentationAfter, '_blank')}
                            />
                            <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                              <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={28} />
                            </div>
                          </div>
                          {selectedRequest.serviceDocumentationAfterTimestamp && (
                            <p className="text-xs text-gray-500 mt-1">
                              {format(new Date(selectedRequest.serviceDocumentationAfterTimestamp), 'HH:mm', { locale: ar })}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Legal Documents (Ownership Proof / Disclaimer / Lock Form) */}
                {(selectedRequest.legalOwnershipProof || selectedRequest.legalDisclaimerForm || selectedRequest.legalLockForm) && (
                  <div>
                    <h3 className="font-semibold text-gray-700 mb-3">المستندات والنماذج</h3>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Ownership Proof */}
                      {selectedRequest.legalOwnershipProof && (
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <span className="px-2 py-1 bg-purple-100 text-purple-700 text-xs font-semibold rounded">إثبات الملكية</span>
                          </div>
                          <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-purple-400 transition-all">
                            <img
                              src={selectedRequest.legalOwnershipProof}
                              alt="إثبات الملكية"
                              className="w-full h-48 object-cover cursor-pointer"
                              onClick={() => window.open(selectedRequest.legalOwnershipProof, '_blank')}
                            />
                            <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                              <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={28} />
                            </div>
                          </div>
                          {selectedRequest.legalOwnershipProofTimestamp && (
                            <p className="text-xs text-gray-500 mt-1">
                              {format(new Date(selectedRequest.legalOwnershipProofTimestamp), 'dd MMM yyyy, HH:mm', { locale: ar })}
                            </p>
                          )}
                        </div>
                      )}

                      {/* Lock Opening Service Form */}
                      {selectedRequest.legalLockForm && (
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <span className="px-2 py-1 bg-amber-100 text-amber-800 text-xs font-semibold rounded">نموذج خدمة فتح السيارة</span>
                          </div>
                          <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-amber-400 transition-all">
                            <img
                              src={selectedRequest.legalLockForm}
                              alt="نموذج خدمة فتح السيارة"
                              className="w-full h-48 object-cover cursor-pointer"
                              onClick={() => window.open(selectedRequest.legalLockForm, '_blank')}
                            />
                            <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                              <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={28} />
                            </div>
                          </div>
                          {selectedRequest.legalLockFormTimestamp && (
                            <p className="text-xs text-gray-500 mt-1">
                              {format(new Date(selectedRequest.legalLockFormTimestamp), 'dd MMM yyyy, HH:mm', { locale: ar })}
                            </p>
                          )}
                        </div>
                      )}

                      {/* Disclaimer Form */}
                      {selectedRequest.legalDisclaimerForm && (
                        <div>
                          <div className="mb-2 flex items-center gap-2">
                            <span className="px-2 py-1 bg-yellow-100 text-yellow-700 text-xs font-semibold rounded">نموذج إخلاء المسؤولية</span>
                          </div>
                          <div className="relative group overflow-hidden rounded-xl border-2 border-gray-200 hover:border-yellow-400 transition-all">
                            <img
                              src={selectedRequest.legalDisclaimerForm}
                              alt="نموذج إخلاء المسؤولية"
                              className="w-full h-48 object-cover cursor-pointer"
                              onClick={() => window.open(selectedRequest.legalDisclaimerForm, '_blank')}
                            />
                            <div className="absolute inset-0 pointer-events-none bg-black bg-opacity-0 group-hover:bg-opacity-20 transition-all flex items-center justify-center">
                              <Eye className="text-white opacity-0 group-hover:opacity-100 transition-opacity" size={28} />
                            </div>
                          </div>
                          {selectedRequest.legalDisclaimerFormTimestamp && (
                            <p className="text-xs text-gray-500 mt-1">
                              {format(new Date(selectedRequest.legalDisclaimerFormTimestamp), 'dd MMM yyyy, HH:mm', { locale: ar })}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* No Images Message */}
                {!selectedRequest.carPlateImage &&
                  !selectedRequest.serviceDocumentationBefore &&
                  !selectedRequest.serviceDocumentationAfter &&
                  !selectedRequest.legalOwnershipProof &&
                  !selectedRequest.legalDisclaimerForm &&
                  !selectedRequest.legalLockForm && (
                    <div className="bg-gray-50 rounded-xl p-6 text-center">
                      <p className="text-gray-500 text-sm">لا توجد صور توثيق لهذا الطلب</p>
                    </div>
                  )}
              </div>
            </div>
          </div>
        )
      }

      {/* Provider Details Modal */}
      {
        selectedProvider && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-3 sm:p-4 md:p-6">
            <div className="bg-white rounded-xl sm:rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-auto">
              <div className="p-4 sm:p-5 md:p-6 border-b border-gray-200">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg sm:text-xl md:text-2xl font-bold text-gray-800">تفاصيل المزود</h2>
                  {selectedProvider.id && (
                    // نفس ملف المزود الكامل في صفحة المزودين (?highlight يفتح نافذته) — تبويب جديد حتى لا تضيع قائمة الطلبات
                    <a
                      href={`/admin/providers?highlight=${encodeURIComponent(selectedProvider.id)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mr-auto ml-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 text-white text-xs sm:text-sm font-bold hover:bg-teal-700"
                    >
                      فتح ملف المزود الكامل ↗
                    </a>
                  )}
                  <button
                    onClick={() => setSelectedProvider(null)}
                    className="text-gray-500 hover:text-gray-700 text-xl sm:text-2xl"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="p-4 sm:p-5 md:p-6 space-y-4">
                {loadingProvider ? (
                  <div className="text-center py-8">
                    <p className="text-gray-500">جاري التحميل...</p>
                  </div>
                ) : (
                  <>
                    {/* الاسم */}
                    <div className="bg-gradient-to-r from-teal-50 to-blue-50 rounded-xl p-4 sm:p-5 border border-teal-200">
                      <div className="flex items-center gap-3 mb-3">
                        <div className="w-12 h-12 bg-teal-500 rounded-full flex items-center justify-center">
                          <User className="text-white w-6 h-6" />
                        </div>
                        <div>
                          <h3 className="text-lg sm:text-xl font-bold text-gray-800">
                            {selectedProvider.firstName || ''} {selectedProvider.lastName || ''}
                          </h3>
                          <p className="text-sm text-gray-600">المزود</p>
                        </div>
                      </div>
                    </div>

                    {/* معلومات التواصل */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="bg-white rounded-xl p-4 border border-gray-200">
                        <div className="flex items-center gap-2 mb-2">
                          <Phone className="w-5 h-5 text-gray-600" />
                          <h4 className="font-semibold text-sm sm:text-base text-gray-700">رقم الجوال</h4>
                        </div>
                        {(() => {
                          const rawPhone = selectedProvider.phone || selectedProvider.phoneNumber || '';
                          const displayPhone = formatPhoneWith00(rawPhone);
                          const waPhone = phoneForWhatsApp(rawPhone);
                          if (!displayPhone) {
                            return <p className="text-sm sm:text-base text-gray-800">غير محدد</p>;
                          }
                          return (
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm sm:text-base text-gray-800 font-semibold tracking-wide" dir="ltr">
                                {displayPhone}
                              </p>
                              <button
                                type="button"
                                onClick={() => copyProviderPhone(rawPhone)}
                                title="نسخ الرقم"
                                className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-gray-100 text-gray-700 hover:bg-teal-50 hover:text-teal-700 transition-colors"
                              >
                                {copiedProviderPhone ? <Check size={16} className="text-teal-600" /> : <Copy size={16} />}
                              </button>
                              {waPhone && (
                                <a
                                  href={`https://wa.me/${waPhone}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title="فتح واتساب"
                                  className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-[#25D366]/10 text-[#25D366] hover:bg-[#25D366]/20 transition-colors"
                                >
                                  <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                                    <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.435 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
                                  </svg>
                                </a>
                              )}
                            </div>
                          );
                        })()}
                      </div>

                      {selectedProvider.email && (
                        <div className="bg-white rounded-xl p-4 border border-gray-200">
                          <div className="flex items-center gap-2 mb-2">
                            <Mail className="w-5 h-5 text-gray-600" />
                            <h4 className="font-semibold text-sm sm:text-base text-gray-700">البريد الإلكتروني</h4>
                          </div>
                          <p className="text-sm sm:text-base text-gray-800 break-words">{selectedProvider.email}</p>
                        </div>
                      )}
                    </div>

                    {/* الحالة */}
                    <div className="bg-white rounded-xl p-4 border border-gray-200">
                      <div className="flex items-center gap-2 mb-2">
                        <CheckCircle className="w-5 h-5 text-gray-600" />
                        <h4 className="font-semibold text-sm sm:text-base text-gray-700">حالة الموافقة</h4>
                      </div>
                      <span className={`inline-block px-3 py-1 rounded-full text-xs sm:text-sm font-semibold ${selectedProvider.approvalStatus === 'approved'
                        ? 'bg-green-100 text-green-700'
                        : selectedProvider.approvalStatus === 'pending'
                          ? 'bg-yellow-100 text-yellow-700'
                          : selectedProvider.approvalStatus === 'rejected'
                            ? 'bg-red-100 text-red-700'
                            : 'bg-gray-100 text-gray-700'
                        }`}>
                        {selectedProvider.approvalStatus === 'approved' ? 'موافق عليه' :
                          selectedProvider.approvalStatus === 'pending' ? 'قيد الانتظار' :
                            selectedProvider.approvalStatus === 'rejected' ? 'مرفوض' : 'غير محدد'}
                      </span>
                    </div>

                    {/* الخدمات */}
                    {selectedProvider.services && Object.keys(selectedProvider.services).length > 0 && (
                      <div className="bg-white rounded-xl p-4 border border-gray-200">
                        <div className="flex items-center gap-2 mb-3">
                          <Package className="w-5 h-5 text-gray-600" />
                          <h4 className="font-semibold text-sm sm:text-base text-gray-700">الخدمات</h4>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {Object.entries(selectedProvider.services).map(([serviceId, serviceData]) => {
                            const isActive = serviceData === true || (serviceData && serviceData.isActive !== false);
                            // البحث عن اسم الخدمة من mainServices
                            const service = mainServices.find(s =>
                              s.id === serviceId ||
                              s.serviceId === serviceId ||
                              s.id?.toLowerCase() === serviceId?.toLowerCase()
                            );
                            const serviceName = service?.name || serviceId;

                            return (
                              <div
                                key={serviceId}
                                className={`p-3 rounded-lg border ${isActive
                                  ? 'bg-green-50 border-green-200'
                                  : 'bg-gray-50 border-gray-200'
                                  }`}
                              >
                                <div className="flex items-center justify-between">
                                  <div className="flex-1 min-w-0">
                                    <span className="text-sm font-medium text-gray-800 block truncate">
                                      {serviceName}
                                    </span>
                                    {service && serviceName !== serviceId && (
                                      <span className="text-xs text-gray-500 block mt-0.5 truncate">
                                        {serviceId}
                                      </span>
                                    )}
                                  </div>
                                  {isActive ? (
                                    <CheckCircle className="w-4 h-4 text-green-600 flex-shrink-0 mr-2" />
                                  ) : (
                                    <XCircle className="w-4 h-4 text-gray-400 flex-shrink-0 mr-2" />
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* سجل الطلبات والإحصائيات */}
                    <div className="bg-white rounded-xl p-4 border border-gray-200">
                      <div className="flex items-center gap-2 mb-4">
                        <ShoppingBag className="w-5 h-5 text-gray-600" />
                        <h4 className="font-semibold text-sm sm:text-base text-gray-700">سجل نشاط المزود</h4>
                      </div>

                      {loadingProviderOrders ? (
                        <div className="text-center py-8 text-gray-400 text-sm">جاري تحميل سجل النشاط...</div>
                      ) : (() => {
                        const countOf = (key) => providerOrders.filter((o) => o.providerOutcome === key).length;
                        const filteredList = activityFilter === 'all'
                          ? providerOrders
                          : providerOrders.filter((o) => o.providerOutcome === activityFilter);
                        const activityCards = [
                          { key: 'all', label: 'إجمالي التفاعل', value: providerOrders.length, cls: 'blue' },
                          { key: 'completed', label: 'مكتملة', value: countOf('completed'), cls: 'green' },
                          { key: 'active', label: 'نشطة', value: countOf('active'), cls: 'teal' },
                          { key: 'provider_cancelled', label: 'إلغاء من المزود', value: countOf('provider_cancelled'), cls: 'red' },
                          { key: 'client_cancelled', label: 'إلغاء من العميل', value: countOf('client_cancelled'), cls: 'orange' },
                          { key: 'other_cancelled', label: 'إدارة/انتهاء وقت', value: countOf('other_cancelled'), cls: 'gray' },
                        ];
                        const activityTones = {
                          blue: 'bg-blue-50 text-blue-700 ring-blue-300',
                          green: 'bg-green-50 text-green-700 ring-green-300',
                          teal: 'bg-teal-50 text-teal-700 ring-teal-300',
                          red: 'bg-red-50 text-red-700 ring-red-300',
                          orange: 'bg-orange-50 text-orange-700 ring-orange-300',
                          gray: 'bg-gray-50 text-gray-700 ring-gray-300',
                        };

                        return (
                          <div className="space-y-4">
                            <div className="grid grid-cols-3 gap-2 sm:gap-3">
                              {activityCards.map((c) => (
                                <button
                                  key={c.key}
                                  type="button"
                                  onClick={() => setActivityFilter(activityFilter === c.key ? 'all' : c.key)}
                                  className={`p-2 sm:p-3 rounded-lg text-center transition-all ${activityTones[c.cls]} ${activityFilter === c.key ? 'ring-2' : 'hover:ring-1'}`}
                                >
                                  <p className="text-[10px] sm:text-xs font-bold mb-1">{c.label}</p>
                                  <p className="text-lg sm:text-xl font-black">{c.value}</p>
                                </button>
                              ))}
                            </div>

                            <div className="space-y-2">
                              <h5 className="text-[10px] sm:text-xs font-bold text-gray-400 uppercase tracking-wider">
                                {activityFilter === 'all' ? `كل النشاطات (${filteredList.length})` : `${PROVIDER_OUTCOME_LABELS[activityFilter] || ''} (${filteredList.length})`}
                              </h5>
                              {filteredList.length > 0 ? (
                                filteredList.map((order, idx) => {
                                  let statusText = getStatusBadge(resolveDisplayStatus(order)).text;
                                  let statusColor = getStatusBadge(resolveDisplayStatus(order)).color;

                                  const didCancelThis = Array.isArray(order.history) && order.history.some(h =>
                                    h.providerId === selectedProvider.id &&
                                    (h.action === 'provider_cancellation' || h.status === 'canceled_by_provider' || h.status === 'canceled_by_provider_with_reason')
                                  );

                                  if ((didCancelThis || order.providerOutcome === 'provider_cancelled') && order.providerId !== selectedProvider.id) {
                                    statusText = "تم الاعتذار عنه";
                                    statusColor = "bg-red-100 text-red-700";
                                  } else if (didProviderRejectOrder(order, selectedProvider.id)) {
                                    statusText = "رفضه المزود";
                                    statusColor = "bg-gray-100 text-gray-700";
                                  }

                                  const orderDate = order.createdAt?.toMillis
                                    ? new Date(order.createdAt.toMillis())
                                    : order.createdAt?.seconds
                                      ? new Date(order.createdAt.seconds * 1000)
                                      : order.createdAt ? new Date(order.createdAt) : null;

                                  return (
                                    <div
                                      key={order.id || idx}
                                      className="flex items-center justify-between p-2.5 hover:bg-gray-50 rounded-lg border border-gray-100 transition-colors cursor-pointer"
                                      onClick={() => {
                                        // الطلبات القديمة قد لا تكون ضمن المحمّل — نستخدم بيانات الطلب نفسه
                                        const found = requests.find(r => r.id === order.id) || order;
                                        setSelectedRequest(found);
                                        setSelectedProvider(null);
                                      }}
                                    >
                                      <div className="flex-1 min-w-0 pr-2">
                                        <p className="text-xs sm:text-sm font-bold text-gray-800 truncate">{order.serviceName || order.serviceType || 'خدمة'}</p>
                                        <div className="flex items-center gap-2 mt-1">
                                          {order.location && (
                                            <button 
                                              onClick={() => handleOpenLocation(order)}
                                              className="text-[10px] text-teal-600 font-bold hover:underline truncate max-w-[120px]"
                                            >
                                              {order.location}
                                            </button>
                                          )}
                                          {orderDate && (
                                            <span className="text-[10px] text-gray-500">
                                              {format(orderDate, 'dd MMM, HH:mm', { locale: ar })}
                                            </span>
                                          )}
                                          {resolveOrderPrice(order) > 0 && (
                                            <span className="text-[10px] text-teal-600 font-bold">{resolveOrderPrice(order)} ر.س</span>
                                          )}
                                        </div>
                                      </div>
                                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap ${statusColor}`}>
                                        {statusText}
                                      </span>
                                    </div>
                                  );
                                })
                              ) : (
                                <p className="text-center py-4 text-xs text-gray-400 italic">لا يوجد سجل طلبات متاح</p>
                              )}
                              {filteredList.length > 10 && (
                                <p className="text-center text-xs text-gray-400 pt-1">
                                  يعرض 10 من أصل {filteredList.length} طلب
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* النوع والمجموعة */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {selectedProvider.type && (
                        <div className="bg-white rounded-xl p-4 border border-gray-200">
                          <h4 className="font-semibold text-sm sm:text-base text-gray-700 mb-2">النوع</h4>
                          <span className={`inline-block px-3 py-1 rounded-full text-xs sm:text-sm font-semibold ${selectedProvider.type === 'vip'
                            ? 'bg-purple-100 text-purple-700'
                            : 'bg-gray-100 text-gray-700'
                            }`}>
                            {selectedProvider.type === 'vip' ? 'VIP' : 'عام'}
                          </span>
                        </div>
                      )}

                      {selectedProvider.createdAt && (
                        <div className="bg-white rounded-xl p-4 border border-gray-200">
                          <h4 className="font-semibold text-sm sm:text-base text-gray-700 mb-2">تاريخ التسجيل</h4>
                          <p className="text-sm text-gray-600">
                            {(() => {
                              let date;
                              if (selectedProvider.createdAt?.toMillis) {
                                date = new Date(selectedProvider.createdAt.toMillis());
                              } else if (selectedProvider.createdAt?.toDate) {
                                date = selectedProvider.createdAt.toDate();
                              } else if (selectedProvider.createdAt?.seconds) {
                                date = new Date(selectedProvider.createdAt.seconds * 1000);
                              } else {
                                date = new Date(selectedProvider.createdAt);
                              }
                              return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy', { locale: ar });
                            })()}
                          </p>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )
      }

      {/* Manual Order Modal */}
      {
        isManualModalOpen && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-auto">
              <div className="p-6 border-b border-gray-200 flex justify-between items-center">
                <h2 className="text-xl font-bold text-gray-800">إنشاء طلب يدوي جديد</h2>
                <button onClick={() => setIsManualModalOpen(false)} className="text-gray-400 hover:text-gray-600">
                  <X size={24} />
                </button>
              </div>

              <form onSubmit={handleCreateManualOrder} className="p-6 space-y-6">
                {/* Customer Search Section */}
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">البحث عن عميل</label>
                  <div className="relative">
                    <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                    <input
                      type="text"
                      placeholder="ابحث بالاسم، الجوال (بمقدمة أو بدونها)، الإيميل…"
                      value={customerSearchTerm}
                      onChange={(e) => handleCustomerSearch(e.target.value)}
                      className="w-full pr-10 pl-10 py-3 border-2 border-gray-200 rounded-xl focus:border-teal-400 outline-none transition-all text-sm"
                      dir="rtl"
                    />
                    {isSearchingCustomer ? (
                      <div className="absolute left-3 top-1/2 -translate-y-1/2">
                        <RefreshCw size={16} className="animate-spin text-teal-500" />
                      </div>
                    ) : customerSearchTerm.trim().length >= 2 && !isSearchingCustomer && (
                      <button
                        type="button"
                        onClick={() => { setCustomerSearchTerm(''); setCustomerSearchResults([]); }}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                      >
                        <X size={15} />
                      </button>
                    )}
                  </div>

                  {/* Search Results */}
                  {!selectedCustomerForOrder && customerSearchTerm.trim().length >= 2 && !isSearchingCustomer && (
                    <div className="border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                      {customerSearchResults.length === 0 ? (
                        <div className="p-5 text-center">
                          <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center mx-auto mb-2">
                            <User size={18} className="text-gray-400" />
                          </div>
                          <p className="text-sm font-semibold text-gray-600">لا توجد نتائج</p>
                          <p className="text-xs text-gray-400 mt-0.5">جرّب بصيغة أخرى: الرقم بدون صفر، بـ +966، أو بالاسم كاملاً</p>
                        </div>
                      ) : (
                        <div className="max-h-52 overflow-y-auto divide-y divide-gray-100">
                          <div className="px-3 py-2 bg-gray-50 flex items-center justify-between">
                            <span className="text-xs text-gray-500 font-medium">النتائج</span>
                            <span className="text-xs font-bold text-teal-600 bg-teal-50 px-2 py-0.5 rounded-full">
                              {customerSearchResults.length} عميل
                            </span>
                          </div>
                          {customerSearchResults.map(customer => {
                            const displayName = customer.name ||
                              [customer.firstName, customer.lastName].filter(Boolean).join(' ') ||
                              customer.displayName || 'مستخدم';
                            const initials = displayName.trim().split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
                            return (
                              <button
                                key={customer.id}
                                type="button"
                                onClick={() => {
                                  setSelectedCustomerForOrder(customer);
                                  setCustomerSearchTerm(displayName);
                                  setCustomerSearchResults([]);
                                }}
                                className="w-full text-right px-4 py-3 hover:bg-teal-50 cursor-pointer flex items-center gap-3 transition-colors"
                              >
                                <div className="w-9 h-9 rounded-full bg-teal-100 flex items-center justify-center flex-shrink-0">
                                  <span className="text-xs font-black text-teal-700">{initials || '—'}</span>
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="font-bold text-gray-800 text-sm truncate">{displayName}</p>
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5">
                                    {customer.phone && (
                                      <span className="text-xs text-gray-500 flex items-center gap-1">
                                        <Phone size={10} className="text-gray-400" />
                                        {customer.phone}
                                      </span>
                                    )}
                                    {customer.email && (
                                      <span className="text-xs text-gray-400 truncate max-w-[160px]">
                                        {customer.email}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <UserPlus size={15} className="text-teal-500 flex-shrink-0" />
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Selected Customer Card */}
                  {selectedCustomerForOrder && (
                    <div className="mt-2 p-3 bg-teal-50 border border-teal-100 rounded-xl flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-teal-500 rounded-full flex items-center justify-center text-white">
                          <User size={20} />
                        </div>
                        <div>
                          <p className="font-bold text-teal-900">{selectedCustomerForOrder.name || 'مستخدم'}</p>
                          <p className="text-xs text-teal-700">{selectedCustomerForOrder.phone}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCustomerForOrder(null);
                          setCustomerSearchTerm('');
                        }}
                        className="text-teal-600 hover:text-teal-800"
                      >
                        <Trash2 size={18} />
                      </button>
                    </div>
                  )}
                </div>

                {/* Provider (optional direct assignment) */}
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">
                    إسناد لمزود محدد <span className="text-xs font-normal text-gray-400">(اختياري — بدونه يبدأ البحث التلقائي)</span>
                  </label>
                  <div className="relative">
                    <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                    <input
                      type="text"
                      placeholder="ابحث عن المزود بالاسم أو الجوال أو الرقم المرجعي P…"
                      value={providerSearchTerm}
                      onChange={(e) => handleProviderSearchForOrder(e.target.value)}
                      className="w-full pr-10 pl-10 py-3 border-2 border-gray-200 rounded-xl focus:border-indigo-400 outline-none transition-all text-sm"
                      dir="rtl"
                    />
                    {isSearchingProviderForOrder ? (
                      <div className="absolute left-3 top-1/2 -translate-y-1/2">
                        <RefreshCw size={16} className="animate-spin text-indigo-500" />
                      </div>
                    ) : providerSearchTerm.trim().length >= 2 && (
                      <button
                        type="button"
                        onClick={() => { setProviderSearchTerm(''); setProviderSearchResults([]); }}
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                      >
                        <X size={15} />
                      </button>
                    )}
                  </div>

                  {!selectedProviderForOrder && providerSearchTerm.trim().length >= 2 && !isSearchingProviderForOrder && (
                    <div className="border border-gray-200 rounded-xl overflow-hidden shadow-sm">
                      {providerSearchResults.length === 0 ? (
                        <div className="p-4 text-center">
                          <p className="text-sm font-semibold text-gray-600">لا يوجد مزود مطابق</p>
                        </div>
                      ) : (
                        <div className="max-h-52 overflow-y-auto divide-y divide-gray-100">
                          {providerSearchResults.map((prov) => {
                            const pName = [prov.firstName, prov.lastName].filter(Boolean).join(' ') || prov.name || 'مزود';
                            const approval = prov.approvalStatus || prov.status;
                            const isApproved = approval === 'approved';
                            const busy = !!(prov.isBusy || prov.activeRequestId);
                            return (
                              <button
                                key={prov.id}
                                type="button"
                                disabled={!isApproved}
                                onClick={() => {
                                  setSelectedProviderForOrder({ ...prov, name: pName });
                                  setProviderSearchTerm(pName);
                                  setProviderSearchResults([]);
                                }}
                                className={`w-full text-right px-4 py-3 flex items-center gap-3 transition-colors ${isApproved ? 'hover:bg-indigo-50 cursor-pointer' : 'opacity-50 cursor-not-allowed'}`}
                              >
                                <div className="w-9 h-9 rounded-full bg-indigo-100 flex items-center justify-center flex-shrink-0">
                                  <span className="text-xs font-black text-indigo-700">{pName.trim().split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase() || '—'}</span>
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="font-bold text-gray-800 text-sm truncate">{pName}</p>
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-0.5 text-xs text-gray-500">
                                    {prov.phone && <span className="flex items-center gap-1"><Phone size={10} className="text-gray-400" />{prov.phone}</span>}
                                    {prov.providerNumber && <span className="text-gray-400">{prov.providerNumber}</span>}
                                    {prov.city && <span className="text-gray-400">{prov.city}</span>}
                                    {!isApproved && <span className="text-red-500 font-semibold">غير معتمد</span>}
                                    {isApproved && busy && <span className="text-amber-600 font-semibold">مشغول بطلب</span>}
                                  </div>
                                </div>
                                <UserPlus size={15} className="text-indigo-500 flex-shrink-0" />
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedProviderForOrder && (
                    <div className="mt-2 p-3 bg-indigo-50 border border-indigo-100 rounded-xl flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-indigo-500 rounded-full flex items-center justify-center text-white">
                          <UserPlus size={20} />
                        </div>
                        <div>
                          <p className="font-bold text-indigo-900">{selectedProviderForOrder.name}</p>
                          <p className="text-xs text-indigo-700">{selectedProviderForOrder.phone} — سيُنشأ الطلب مقبولاً لهذا المزود مباشرة</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { setSelectedProviderForOrder(null); setProviderSearchTerm(''); }}
                        className="text-indigo-600 hover:text-indigo-800"
                      >
                        <Trash2 size={18} />
                      </button>
                    </div>
                  )}
                </div>

                {/* Service Details Section */}
                <div className="space-y-3">
                  <label className="block text-sm font-semibold text-gray-700">اختر الخدمة</label>
                  <div className="space-y-3 max-h-64 overflow-y-auto border border-gray-100 rounded-xl p-3">
                    {mainServices.filter(s => s.isActive !== false).map(service => (
                      <div key={service.id} className="space-y-1">
                        {/* الخدمة الرئيسية كعنوان قابل للاختيار */}
                        <button
                          type="button"
                          onClick={() => {
                            setNewOrderData({
                              ...newOrderData,
                              serviceId: service.id,
                              serviceName: service.name,
                              serviceCategory: service.name,
                              price: ''
                            });
                          }}
                          className={`w-full text-right px-4 py-3 rounded-xl font-bold transition-all flex items-center justify-between ${newOrderData.serviceId === service.id ? 'bg-teal-500 text-white shadow-md' : 'bg-gray-50 text-gray-800 hover:bg-teal-50'}`}
                        >
                          <span className="text-xs opacity-70">{service.subServices?.length || 0} خدمة فرعية</span>
                          <span>{service.name}</span>
                        </button>
                        {/* الخدمات الفرعية */}
                        {service.subServices && service.subServices.length > 0 && (
                          <div className="mr-4 space-y-1">
                            {service.subServices.map(sub => (
                              <button
                                key={sub.id}
                                type="button"
                                onClick={() => {
                                  setNewOrderData({
                                    ...newOrderData,
                                    serviceId: sub.id,
                                    serviceName: sub.name,
                                    serviceCategory: service.name,
                                    price: sub.price ? String(sub.price) : newOrderData.price
                                  });
                                }}
                                className={`w-full text-right px-4 py-2.5 rounded-lg text-sm transition-all flex items-center justify-between ${newOrderData.serviceId === sub.id ? 'bg-teal-100 text-teal-800 border-2 border-teal-400 font-bold' : 'bg-white text-gray-700 hover:bg-gray-50 border border-gray-100'}`}
                              >
                                {sub.price > 0 && <span className="text-xs font-semibold text-green-600">{sub.price} ر.س</span>}
                                <span>{sub.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  {newOrderData.serviceId && (
                    <p className="text-xs text-teal-700 bg-teal-50 px-3 py-2 rounded-lg">
                      المحدد: <strong>{newOrderData.serviceName}</strong>
                      {newOrderData.serviceCategory && newOrderData.serviceCategory !== newOrderData.serviceName && (
                        <span className="text-gray-500"> ({newOrderData.serviceCategory})</span>
                      )}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-gray-700">السعر (ر.س)</label>
                    <input
                      type="number"
                      required
                      placeholder="0.00"
                      value={newOrderData.price}
                      onChange={(e) => setNewOrderData({ ...newOrderData, price: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-teal outline-none transition-all"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-sm font-semibold text-gray-700">المدينة</label>
                    <select
                      required
                      value={newOrderData.cityId}
                      onChange={(e) => setNewOrderData({ ...newOrderData, cityId: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-teal outline-none transition-all"
                    >
                      <option value="">اختر المدينة...</option>
                      {cities.map((city) => (
                        <option key={city.id} value={city.id}>
                          {city.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* الموقع - خريطة تفاعلية + بحث مع اقتراحات */}
                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">الموقع</label>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <MapPin className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                      <input
                        type="text"
                        placeholder="اكتب العنوان أو اختر من الخريطة..."
                        value={newOrderData.location}
                        onChange={(e) => setNewOrderData({ ...newOrderData, location: e.target.value })}
                        className="w-full pr-10 pl-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-teal outline-none transition-all"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowMapPicker(!showMapPicker)}
                      className={`px-4 py-3 rounded-xl font-semibold transition-all flex items-center gap-2 whitespace-nowrap ${showMapPicker ? 'bg-teal-500 text-white' : 'bg-teal-50 text-teal-700 hover:bg-teal-100 border border-teal-200'}`}
                    >
                      <Target size={18} />
                      الخريطة
                    </button>
                  </div>
                  {newOrderData.coordinates && (
                    <p className="text-xs text-green-700 bg-green-50 px-3 py-1.5 rounded-lg flex items-center gap-1">
                      <CheckCircle size={14} />
                      تم تحديد الإحداثيات: {newOrderData.coordinates.latitude.toFixed(5)}, {newOrderData.coordinates.longitude.toFixed(5)}
                    </p>
                  )}
                  {showMapPicker && (
                    <MapPickerWidget
                      coordinates={newOrderData.coordinates}
                      onLocationSelect={(coords, address) => {
                        setNewOrderData(prev => ({
                          ...prev,
                          coordinates: coords,
                          location: address || prev.location || `${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)}`
                        }));
                      }}
                    />
                  )}
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">ملاحظات إضافية (اختياري)</label>
                  <textarea
                    placeholder="أي تفاصيل أخرى..."
                    value={newOrderData.notes}
                    onChange={(e) => setNewOrderData({ ...newOrderData, notes: e.target.value })}
                    className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-teal outline-none transition-all h-24 resize-none"
                  ></textarea>
                </div>

                <div className="flex gap-4 pt-4">
                  <button
                    type="submit"
                    className="flex-1 py-3 bg-primary-teal text-white rounded-xl font-bold hover:bg-teal-600 transition-all shadow-lg shadow-teal-100"
                  >
                    إنشاء الطلب
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsManualModalOpen(false)}
                    className="flex-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-bold hover:bg-gray-200 transition-all"
                  >
                    إلغاء
                  </button>
                </div>
              </form>
            </div>
          </div>
        )
      }

      {/* Edit Order Modal */}
      {
        isEditModalOpen && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-auto relative">
              <div className="p-6 border-b border-gray-200 flex justify-between items-center">
                <h2 className="text-xl font-bold text-gray-800">تعديل الطلب {formatOrderNumberLabel(editingOrder?.orderNumber)}</h2>
                <button
                  onClick={() => {
                    setShowEditServiceConfirm(false);
                    setIsEditModalOpen(false);
                  }}
                  className="text-gray-400 hover:text-gray-600"
                >
                  <X size={24} />
                </button>
              </div>

              <form onSubmit={handleUpdateOrderSubmit} className="p-6 space-y-6">
                <div className="space-y-3">
                  <label className="block text-sm font-semibold text-gray-700">اختر الخدمة</label>
                  <div className="space-y-3 max-h-64 overflow-y-auto border border-gray-100 rounded-xl p-3">
                    {mainServices.filter((s) => s.isActive !== false).map((service) => (
                      <div key={service.id} className="space-y-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditOrderData({
                              ...editOrderData,
                              serviceId: service.id,
                              serviceName: service.name,
                              serviceCategory: service.name,
                              price: service.price != null && service.price !== ''
                                ? String(service.price)
                                : editOrderData.price,
                            });
                          }}
                          className={`w-full text-right px-4 py-3 rounded-xl font-bold transition-all flex items-center justify-between ${
                            editOrderData.serviceId === service.id && editOrderData.serviceName === service.name
                              ? 'bg-teal-500 text-white shadow-md'
                              : 'bg-gray-50 text-gray-800 hover:bg-teal-50'
                          }`}
                        >
                          <span className="text-xs opacity-70">{service.subServices?.length || 0} خدمة فرعية</span>
                          <span>{service.name}</span>
                        </button>
                        {service.subServices && service.subServices.length > 0 && (
                          <div className="mr-4 space-y-1">
                            {service.subServices.map((sub) => (
                              <button
                                key={sub.id}
                                type="button"
                                onClick={() => {
                                  setEditOrderData({
                                    ...editOrderData,
                                    serviceId: sub.id,
                                    serviceName: sub.name,
                                    serviceCategory: service.name,
                                    price: sub.price != null ? String(sub.price) : '',
                                  });
                                }}
                                className={`w-full text-right px-4 py-2.5 rounded-lg text-sm transition-all flex items-center justify-between ${
                                  editOrderData.serviceId === sub.id || editOrderData.serviceName === sub.name
                                    ? 'bg-teal-100 text-teal-800 border-2 border-teal-400 font-bold'
                                    : 'bg-white text-gray-700 hover:bg-gray-50 border border-gray-100'
                                }`}
                              >
                                {sub.price > 0 && (
                                  <span className="text-xs font-semibold text-green-600">{sub.price} ر.س</span>
                                )}
                                <span>{sub.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  {editOrderData.serviceName && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm bg-teal-50 text-teal-800 px-3 py-2.5 rounded-xl border border-teal-100">
                      <span>
                        المحدد: <strong>{editOrderData.serviceName}</strong>
                        {editOrderData.serviceCategory &&
                          editOrderData.serviceCategory !== editOrderData.serviceName && (
                            <span className="text-gray-500"> ({editOrderData.serviceCategory})</span>
                          )}
                      </span>
                      <span className="font-black text-green-700">
                        {editOrderData.price !== '' && editOrderData.price != null
                          ? `${editOrderData.price} ر.س`
                          : '—'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">السعر (ر.س)</label>
                  <input
                    type="number"
                    required
                    readOnly
                    value={editOrderData.price}
                    className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl bg-gray-50 text-gray-700 outline-none cursor-not-allowed"
                    title="يُحدَّث تلقائياً عند اختيار الخدمة"
                  />
                  <p className="text-xs text-gray-500">يظهر السعر تلقائياً عند اختيار الخدمة من القائمة</p>
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">الموقع</label>
                  <input
                    type="text"
                    required
                    value={editOrderData.location}
                    onChange={(e) => setEditOrderData({ ...editOrderData, location: e.target.value })}
                    className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-blue outline-none transition-all"
                  />
                </div>

                <div className="space-y-2">
                  <label className="block text-sm font-semibold text-gray-700">الحالة</label>
                  <select
                    value={editOrderData.status}
                    onChange={(e) => setEditOrderData({ ...editOrderData, status: e.target.value })}
                    className="w-full px-4 py-3 border-2 border-gray-100 rounded-xl focus:border-primary-blue outline-none transition-all"
                  >
                    <option value="searching">جاري البحث</option>
                    <option value="assigned">تم التعيين</option>
                    <option value="in_progress">قيد التنفيذ</option>
                    <option value="pending_client_confirmation">بانتظار تأكيد العميل</option>
                    <option value="pending_review">قيد المراجعة</option>
                    <option value="pending_payment">معلق لعدم الدفع</option>
                    <option value="completed">مكتمل</option>
                    <option value="canceled_by_client">ملغي من العميل</option>
                    <option value="canceled_by_provider">ملغي من المزود</option>
                    <option value="canceled_by_provider_with_reason">ملغي من المزود (بسبب)</option>
                    <option value="canceled_by_admin">ملغي من الإدارة</option>
                  </select>
                </div>

                {editOrderData.status === 'pending_payment' && (
                  <div className="space-y-2 animate-fadeIn">
                    <label className="block text-sm font-semibold text-rose-700">ملاحظة التعليق (اختياري)</label>
                    <textarea
                      placeholder="مثال: العميل لم يسدد 49 ر.س للمزود..."
                      value={editOrderData.paymentHoldReason || ''}
                      onChange={(e) => setEditOrderData({ ...editOrderData, paymentHoldReason: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-rose-100 rounded-xl focus:border-rose-400 outline-none transition-all h-20 resize-none"
                    ></textarea>
                    <p className="text-xs text-gray-500">يُحرَّر المزود فوراً، ويُمنع العميل من طلب خدمة جديدة حتى تُغيَّر الحالة إلى مكتمل أو ملغي.</p>
                  </div>
                )}

                {editOrderData.status.includes('canceled') && (
                  <div className="space-y-2 animate-fadeIn">
                    <label className="block text-sm font-semibold text-red-700 font-bold">سبب الإلغاء</label>
                    <textarea
                      required
                      placeholder="اكتب سبب الإلغاء بالتفصيل..."
                      value={editOrderData.cancelReason}
                      onChange={(e) => setEditOrderData({ ...editOrderData, cancelReason: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-red-100 rounded-xl focus:border-red-400 outline-none transition-all h-24 resize-none"
                    ></textarea>
                  </div>
                )}

                <div className="flex gap-4 pt-4">
                  <button
                    type="submit"
                    disabled={savingEditOrder}
                    className="flex-1 py-3 bg-primary-blue text-white rounded-xl font-bold hover:bg-blue-600 transition-all shadow-lg shadow-blue-100 disabled:opacity-50"
                  >
                    حفظ التغييرات
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowEditServiceConfirm(false);
                      setIsEditModalOpen(false);
                    }}
                    className="flex-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-bold hover:bg-gray-200 transition-all"
                  >
                    إلغاء
                  </button>
                </div>
              </form>
            </div>

            {showEditServiceConfirm && (
              <div className="absolute inset-0 bg-black/40 flex items-center justify-center p-4 rounded-2xl">
                <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 space-y-4 border border-gray-100">
                  <h3 className="text-lg font-bold text-gray-800 text-center">تأكيد تغيير الخدمة</h3>
                  <p className="text-sm text-gray-700 text-center leading-7">
                    هل أنت متأكد من تغيير الخدمة إلى{' '}
                    <strong className="text-teal-700">«{editOrderData.serviceName}»</strong>
                    {editOrderData.price !== '' && editOrderData.price != null ? (
                      <> بسعر <strong>{editOrderData.price} ر.س</strong></>
                    ) : null}
                    ؟
                  </p>
                  {(editingOrder?.serviceName || editingOrder?.servicePrice != null) && (
                    <p className="text-xs text-gray-500 text-center bg-gray-50 rounded-lg px-3 py-2">
                      الخدمة الحالية: {editingOrder.serviceName || '—'}
                      {' · '}
                      {(editingOrder.price ?? editingOrder.servicePrice ?? 0)} ر.س
                    </p>
                  )}
                  <div className="flex gap-3 pt-1">
                    <button
                      type="button"
                      disabled={savingEditOrder}
                      onClick={handleUpdateOrder}
                      className="flex-1 py-3 bg-teal-600 text-white rounded-xl font-bold hover:bg-teal-700 disabled:opacity-50"
                    >
                      نعم
                    </button>
                    <button
                      type="button"
                      disabled={savingEditOrder}
                      onClick={() => setShowEditServiceConfirm(false)}
                      className="flex-1 py-3 bg-gray-100 text-gray-700 rounded-xl font-bold hover:bg-gray-200"
                    >
                      تراجع
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )
      }
    </div >
  );
};

