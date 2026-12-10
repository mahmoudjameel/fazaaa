import { ExportButtons } from '../components/ExportButtons';
import { formatPhoneForExport } from '../utils/exportTable';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Search, Users as UsersIcon, Mail, Phone, Calendar, MapPin, Filter, Loader2, Package, Clock, AlertCircle, XCircle, Plus, ShieldBan, ShieldOff, Trash2, Award, UserX, ArrowUpDown } from 'lucide-react';
import { collection, getDocs, query, orderBy, where, doc, setDoc, serverTimestamp } from 'firebase/firestore';
import { createUserWithEmailAndPassword } from 'firebase/auth';
import { db, secondaryAuth } from '../services/firebase';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import {
  getAllCities,
  getCustomerBlockedProviders,
  unblockProviderForCustomer,
  BLOCK_REASON_LABELS,
  permanentlyDeleteCustomer,
  buildCustomerOrderStats,
  getCustomerRequestsSummary,
  banPhoneNumber,
  unbanPhoneNumber,
  getPhoneBlock,
} from '../services/adminService';
import SAUDI_CITIES_FALLBACK from '../services/cities.json';
import { canonicalCityName } from '../utils/cityLabel';
import { matchesAccountNumber } from '../utils/accountNumber';

const SERVICE_TOKENS = ['بطار', 'إطار', 'اطار', 'بنشر', 'قفال', 'فتح', 'سطح', 'ونش', 'وقود'];

/** يربط الطلب بالخدمة الرئيسية (بطارية، بنشر، فتح سيارة…) */
function matchRequestServiceIds(req, services) {
  const sid = String(req.serviceId || '');
  const parentId = String(req.parentServiceId || '');
  const name = String(req.serviceName || '').trim().toLowerCase();
  const category = String(req.category || req.serviceCategory || '').trim().toLowerCase();
  const ids = [];

  services.forEach((svc) => {
    const parentName = String(svc.name || '').trim().toLowerCase();
    const subIds = (svc.subServices || []).map((sub) => String(sub.id || ''));
    const subNames = (svc.subServices || []).map((sub) => String(sub.name || '').trim().toLowerCase()).filter(Boolean);
    if (
      sid === svc.id ||
      parentId === svc.id ||
      subIds.includes(sid) ||
      (parentName && (name === parentName || category === parentName || name.includes(parentName) || category.includes(parentName))) ||
      subNames.some((subName) => subName === name || subName === category)
    ) {
      ids.push(svc.id);
      return;
    }
    for (const token of SERVICE_TOKENS) {
      if (parentName.includes(token) && (name.includes(token) || category.includes(token))) {
        ids.push(svc.id);
        return;
      }
    }
  });

  return ids;
}

const USER_STATUS_LABELS = { active: 'نشط', inactive: 'غير نشط', banned: 'محظور' };

// رسم آلاف البطاقات دفعة واحدة يستنزف ذاكرة المتصفح فيعيد تحميل التبويب عند التمرير
const USERS_PAGE_SIZE = 50;
const USERS_CACHE_TTL_MS = 5 * 60 * 1000;

// جلب كل الطلبات مكلف؛ نحتفظ بالنتيجة أثناء التنقل بين صفحات اللوحة
let usersCache = null;

/** تاريخ الحظر بصيغة مقروءة (Timestamp أو ISO) */
const formatBanWhen = (value) => {
  const ms = typeof value?.toMillis === 'function'
    ? value.toMillis()
    : (typeof value?.seconds === 'number' ? value.seconds * 1000 : Date.parse(value));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('ar-SA-u-ca-gregory', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
};

export const Users = () => {
  const [usersList, setUsersList] = useState(() => usersCache?.usersList || []);
  const [filteredUsers, setFilteredUsers] = useState(() => usersCache?.usersList || []);
  const [loading, setLoading] = useState(!usersCache);
  const [ordersStatus, setOrdersStatus] = useState(usersCache ? 'ready' : 'loading');
  const [visibleCount, setVisibleCount] = useState(USERS_PAGE_SIZE);
  const loadMoreRef = useRef(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [cityFilter, setCityFilter] = useState('all');
  const [serviceFilter, setServiceFilter] = useState('all');
  const [serviceOptions, setServiceOptions] = useState(() => usersCache?.serviceOptions || []);
  const [behaviorFilter, setBehaviorFilter] = useState('all');
  const [sortBy, setSortBy] = useState('registered_newest');
  const [cities, setCities] = useState(SAUDI_CITIES_FALLBACK);
  const navigate = useNavigate();
  const [selectedUser, setSelectedUser] = useState(null);
  const [userOrders, setUserOrders] = useState([]);
  const [userPhoneBanned, setUserPhoneBanned] = useState(false);
  const [userPhoneBlock, setUserPhoneBlock] = useState(null);
  const [banningUserPhone, setBanningUserPhone] = useState(false);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [isAddUserModalOpen, setIsAddUserModalOpen] = useState(false);
  const [userFormData, setUserFormData] = useState({
    name: '',
    email: '',
    phone: '',
    password: ''
  });
  const [isAddingUser, setIsAddingUser] = useState(false);
  const [customerBlocks, setCustomerBlocks] = useState([]);
  const [loadingCustomerBlocks, setLoadingCustomerBlocks] = useState(false);
  const [unblockingBlockKey, setUnblockingBlockKey] = useState(null);
  const [showDeleteUserModal, setShowDeleteUserModal] = useState(false);
  const [deletingUser, setDeletingUser] = useState(false);

  const isSuperAdmin = typeof window !== 'undefined' && localStorage.getItem('admin_role') === 'super_admin';

  useEffect(() => {
    // Fetch Cities
    const fetchCities = async () => {
      const result = await getAllCities();
      if (result.success && result.cities.length > 0) {
        setCities(result.cities);
      }
    };
    fetchCities();

    if (!usersCache || Date.now() - usersCache.loadedAt > USERS_CACHE_TTL_MS) {
      fetchUsers();
    }
  }, []);

  // ?highlight=<id> يفتح ملف العميل (من صفحة حظر الأرقام)، و?search=<جوال> يملأ البحث
  const location = useLocation();
  const appliedHighlightRef = useRef(null);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const searchQ = params.get('search');
    if (searchQ) setSearchTerm(searchQ);
  }, [location.search]);
  useEffect(() => {
    const highlightId = new URLSearchParams(location.search).get('highlight');
    if (!highlightId || usersList.length === 0 || appliedHighlightRef.current === highlightId) return;
    const user = usersList.find((u) => u.id === highlightId);
    if (user) {
      appliedHighlightRef.current = highlightId;
      setSelectedUser(user);
    }
  }, [usersList, location.search]);

  useEffect(() => {
    filterUsers();
  }, [usersList, searchTerm, statusFilter, cityFilter, serviceFilter, behaviorFilter, sortBy]);

  useEffect(() => {
    setVisibleCount(USERS_PAGE_SIZE);
  }, [searchTerm, statusFilter, cityFilter, serviceFilter, behaviorFilter, sortBy]);

  const hasMoreUsers = visibleCount < filteredUsers.length;

  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel) return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setVisibleCount((count) => count + USERS_PAGE_SIZE);
      },
      { root: sentinel.closest('main'), rootMargin: '600px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loading, hasMoreUsers, visibleCount]);

  // جلب طلبات المستخدم عند فتح Modal
  useEffect(() => {
    const fetchUserOrders = async () => {
      if (!selectedUser) {
        setUserOrders([]);
        return;
      }

      const userId = selectedUser.id || selectedUser.uid;
      if (!userId) {
        setUserOrders([]);
        return;
      }

      setLoadingOrders(true);
      try {
        // الطلبات تُخزَّن غالباً بـ customerId (وقديماً userId) — نجلب الاثنين وندمج.
        // بدون orderBy حتى لا نحتاج فهرساً مركّباً؛ الترتيب يتم محلياً.
        const requestsRef = collection(db, 'requests');
        const results = await Promise.allSettled([
          getDocs(query(requestsRef, where('customerId', '==', userId))),
          getDocs(query(requestsRef, where('userId', '==', userId))),
        ]);
        const byId = new Map();
        results.forEach((r) => {
          if (r.status !== 'fulfilled') {
            console.error('Error fetching user orders:', r.reason);
            return;
          }
          r.value.forEach((d) => byId.set(d.id, { id: d.id, ...d.data() }));
        });
        const toMs = (v) => v?.toMillis?.() ?? (v?.seconds ? v.seconds * 1000 : (v ? new Date(v).getTime() || 0 : 0));
        setUserOrders(Array.from(byId.values()).sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt)));
      } finally {
        setLoadingOrders(false);
      }
    };

    fetchUserOrders();
    fetchCustomerBlocks();
  }, [selectedUser]);

  useEffect(() => {
    let cancelled = false;
    const checkBan = async () => {
      if (!selectedUser?.phone) {
        setUserPhoneBanned(false);
        setUserPhoneBlock(null);
        return;
      }
      try {
        const block = await getPhoneBlock(selectedUser.phone);
        if (!cancelled) {
          setUserPhoneBlock(block);
          setUserPhoneBanned(!!block || !!selectedUser.isBanned);
        }
      } catch (_) {
        if (!cancelled) {
          setUserPhoneBlock(null);
          setUserPhoneBanned(!!selectedUser.isBanned);
        }
      }
    };
    checkBan();
    return () => { cancelled = true; };
  }, [selectedUser]);

  const fetchCustomerBlocks = async () => {
    if (!selectedUser) {
      setCustomerBlocks([]);
      return;
    }
    const customerId = selectedUser.id || selectedUser.uid;
    if (!customerId) {
      setCustomerBlocks([]);
      return;
    }
    setLoadingCustomerBlocks(true);
    try {
      const result = await getCustomerBlockedProviders(customerId);
      setCustomerBlocks(result.success ? result.blocks || [] : []);
    } catch (error) {
      console.error('Error fetching customer blocks:', error);
      setCustomerBlocks([]);
    } finally {
      setLoadingCustomerBlocks(false);
    }
  };

  const handleUnblockForCustomer = async (customerId, providerId) => {
    const key = `${customerId}:${providerId}`;
    if (!window.confirm('رفع الحظر عن هذا المزود لهذا العميل؟')) return;
    setUnblockingBlockKey(key);
    try {
      await unblockProviderForCustomer(customerId, providerId);
      setCustomerBlocks((prev) => prev.filter(
        (b) => !(b.customerId === customerId && b.providerId === providerId)
      ));
    } catch (error) {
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

  const fetchCollectionDocs = async (collectionName) => {
    try {
      const snap = await getDocs(
        query(collection(db, collectionName), orderBy('createdAt', 'desc'))
      );
      return snap.docs;
    } catch {
      const snap = await getDocs(collection(db, collectionName));
      return snap.docs;
    }
  };

  const fetchUsers = async () => {
    try {
      // العملاء يظهرون فوراً، والطلبات الأثقل تُكمل الإحصائيات بعدها
      const ordersPromise = Promise.all([
        getCustomerRequestsSummary(),
        fetchCollectionDocs('emergency-services').catch(() => []),
      ]);
      ordersPromise.catch(() => {});
      const [customerDocs, legacyUserDocs] = await Promise.all([
        fetchCollectionDocs('customers'),
        fetchCollectionDocs('users'),
      ]);

      const merged = new Map();

      const addEntry = (docSnap, source) => {
        const data = docSnap.data();
        // نسخة قديمة لنفس الشخص (نفس الجوال) — تظهر في «سجل الحساب» لا في القائمة
        if (data?.mergedInto) return;
        const id = docSnap.id;
        const existing = merged.get(id);
        const name =
          data.name ||
          [data.firstName, data.lastName].filter(Boolean).join(' ') ||
          data.displayName ||
          'غير محدد';
        const sources = existing?.sources ? [...new Set([...existing.sources, source])] : [source];

        merged.set(id, {
          ...(existing || {}),
          id,
          ...data,
          name,
          phone: data.phone || data.phoneNumber || existing?.phone || '',
          email: data.email || existing?.email || '',
          status: data.status || existing?.status || 'active',
          sources,
          isCustomer: source === 'customers' || existing?.isCustomer,
        });
      };

      customerDocs.forEach((d) => addEntry(d, 'customers'));
      legacyUserDocs.forEach((d) => addEntry(d, 'users'));

      const byNewest = (a, b) => getUserCreatedMs(b) - getUserCreatedMs(a);
      if (!usersCache) {
        setUsersList(Array.from(merged.values()).sort(byNewest));
        setLoading(false);
      }

      const [requests, serviceDocs] = await ordersPromise;

      const catalog = serviceDocs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: data.name || '',
          subServices: Array.isArray(data.subServices) ? data.subServices : [],
        };
      }).filter((s) => s.name);
      setServiceOptions(catalog);

      const orderStats = buildCustomerOrderStats(requests);

      const serviceIdsByCustomer = new Map();
      requests.forEach((req) => {
        const customerId = req.customerId || req.userId;
        if (!customerId) return;
        const matched = matchRequestServiceIds(req, catalog);
        if (!matched.length) return;
        const bucket = serviceIdsByCustomer.get(customerId) || new Set();
        matched.forEach((id) => bucket.add(id));
        serviceIdsByCustomer.set(customerId, bucket);
      });

      const usersData = Array.from(merged.values()).map((user) => {
        const stats = orderStats.get(user.id) || { total: 0, completed: 0, attempts: 0, lastOrderMs: 0 };
        return {
          ...user,
          orderCount: stats.total,
          completedOrderCount: stats.completed,
          canceledAttemptCount: stats.attempts || 0,
          lastOrderAt: stats.lastOrderMs || null,
          serviceIds: Array.from(serviceIdsByCustomer.get(user.id) || []),
        };
      }).sort(byNewest);

      usersCache = { usersList: usersData, serviceOptions: catalog, loadedAt: Date.now() };
      setUsersList(usersData);
      setOrdersStatus('ready');
    } catch (error) {
      console.error('Error fetching users:', error);
      setOrdersStatus((status) => (status === 'ready' ? status : 'failed'));
    } finally {
      setLoading(false);
    }
  };

  const getUserCreatedMs = (user) => {
    if (user.createdAt?.toMillis) return user.createdAt.toMillis();
    if (typeof user.createdAt?.seconds === 'number') return user.createdAt.seconds * 1000;
    if (user.createdAt) {
      const ms = new Date(user.createdAt).getTime();
      return Number.isNaN(ms) ? 0 : ms;
    }
    return 0;
  };

  const matchesBehaviorFilter = (user, filter) => {
    const count = user.orderCount ?? 0;
    switch (filter) {
      case 'no_orders':
        return count === 0;
      case 'has_orders':
        return count >= 1;
      case 'one_order':
        return count === 1;
      case 'returning_2_3':
        return count >= 2 && count <= 3;
      case 'loyal_3plus':
        return count > 3;
      default:
        return true;
    }
  };

  const sortUsers = (list) => {
    const sorted = [...list];
    switch (sortBy) {
      case 'registered_oldest':
        return sorted.sort((a, b) => getUserCreatedMs(a) - getUserCreatedMs(b));
      case 'most_orders':
        return sorted.sort(
          (a, b) =>
            (b.orderCount ?? 0) - (a.orderCount ?? 0) ||
            getUserCreatedMs(b) - getUserCreatedMs(a)
        );
      case 'least_orders':
        return sorted.sort(
          (a, b) =>
            (a.orderCount ?? 0) - (b.orderCount ?? 0) ||
            getUserCreatedMs(b) - getUserCreatedMs(a)
        );
      case 'last_order_newest':
        return sorted.sort(
          (a, b) =>
            (b.lastOrderAt ?? 0) - (a.lastOrderAt ?? 0) ||
            getUserCreatedMs(b) - getUserCreatedMs(a)
        );
      default:
        return sorted.sort((a, b) => getUserCreatedMs(b) - getUserCreatedMs(a));
    }
  };

  const handlePermanentDeleteUser = async () => {
    if (!selectedUser) return;
    const userId = selectedUser.id || selectedUser.uid;
    if (!userId) return;

    setDeletingUser(true);
    try {
      const result = await permanentlyDeleteCustomer(userId);
      const s = result?.summary;
      const detail = s
        ? `\nطلبات: ${s.requests || 0} | رسائل: ${s.chatMessages || 0} | شكاوى وتذاكر محفوظة: ${(s.complaintsKept || 0) + (s.supportTicketsKept || 0)}`
        : '';
      alert(`تم حذف المستخدم نهائياً${detail}`);
      setShowDeleteUserModal(false);
      setSelectedUser(null);
      await fetchUsers();
    } catch (error) {
      alert(error?.message || 'فشل الحذف');
    } finally {
      setDeletingUser(false);
    }
  };

  const markUserBanned = (userId, isBanned) => {
    const withBanFlag = (list) => list.map((u) => (u.id === userId ? { ...u, isBanned } : u));
    if (usersCache) usersCache = { ...usersCache, usersList: withBanFlag(usersCache.usersList) };
    setUsersList(withBanFlag);
  };

  const handleBanUserPhone = async () => {
    if (!selectedUser?.phone) {
      alert('لا يوجد رقم جوال لهذا الحساب');
      return;
    }
    const reason = window.prompt('سبب الحظر (اختياري):', '') ?? null;
    if (reason === null) return;
    if (!window.confirm(`حظر الرقم ${selectedUser.phone}؟ لن يستطيع التسجيل أو الدخول كعميل أو مزود.`)) return;
    setBanningUserPhone(true);
    try {
      await banPhoneNumber({
        phone: selectedUser.phone,
        reason,
        accountKind: 'customer',
        relatedUserId: selectedUser.id || selectedUser.uid,
        relatedUserName: selectedUser.name || selectedUser.fullName || null,
        bannedBy: localStorage.getItem('admin_email') || null,
        bannedByName: localStorage.getItem('admin_name') || null,
      });
      setUserPhoneBanned(true);
      setUserPhoneBlock({
        reason: String(reason || '').trim() || null,
        createdAtIso: new Date().toISOString(),
        bannedByName: localStorage.getItem('admin_name') || null,
        bannedBy: localStorage.getItem('admin_email') || null,
      });
      markUserBanned(selectedUser.id, true);
      setSelectedUser((prev) => (prev ? { ...prev, isBanned: true } : prev));
      alert('تم حظر الرقم بنجاح');
    } catch (error) {
      alert(error?.message || 'فشل الحظر');
    } finally {
      setBanningUserPhone(false);
    }
  };

  const handleUnbanUserPhone = async () => {
    if (!selectedUser?.phone) return;
    if (!window.confirm(`إلغاء الحظر عن ${selectedUser.phone}؟`)) return;
    setBanningUserPhone(true);
    try {
      await unbanPhoneNumber(selectedUser.phone);
      setUserPhoneBanned(false);
      setUserPhoneBlock(null);
      markUserBanned(selectedUser.id, false);
      setSelectedUser((prev) => (prev ? { ...prev, isBanned: false } : prev));
      alert('تم إلغاء الحظر');
    } catch (error) {
      alert(error?.message || 'فشل إلغاء الحظر');
    } finally {
      setBanningUserPhone(false);
    }
  };

  const buildUserExportColumns = () => [
    { header: 'الاسم', value: (u) => u.name || [u.firstName, u.lastName].filter(Boolean).join(' ') },
    { header: 'الجوال', value: (u) => formatPhoneForExport(u.phone || u.phoneNumber) },
    { header: 'البريد', value: (u) => u.email || '' },
    { header: 'المدينة', value: (u) => canonicalCityName(u.cityId || u.city) || '' },
    { header: 'الحالة', value: (u) => USER_STATUS_LABELS[u.status] || u.status || '' },
    { header: 'عدد الطلبات', value: (u) => u.orderCount || 0 },
    { header: 'طلبات مكتملة', value: (u) => u.completedOrderCount || 0 },
    { header: 'طلبات ملغاة', value: (u) => u.canceledAttemptCount || 0 },
    { header: 'آخر طلب', value: (u) => (u.lastOrderAt ? new Date(u.lastOrderAt) : null) },
    { header: 'تاريخ التسجيل', value: (u) => { const ms = getUserCreatedMs(u); return ms ? new Date(ms) : null; } },
  ];

  const filterUsers = () => {
    let filtered = usersList;

    if (statusFilter !== 'all') {
      filtered = filtered.filter((u) => u.status === statusFilter);
    }

    if (cityFilter !== 'all') {
      // العملاء يخزّنون slug (riyadh) بينما الفلتر يحمل معرّف مستند cities — نقارن بالاسم الموحّد
      const selected = cities.find((c) => c.id === cityFilter);
      const target = canonicalCityName(selected?.slug || selected?.name || cityFilter);
      filtered = filtered.filter(
        (u) =>
          u.cityId === cityFilter ||
          canonicalCityName(u.cityId || u.city) === target
      );
    }

    if (serviceFilter !== 'all') {
      filtered = filtered.filter((u) => (u.serviceIds || []).includes(serviceFilter));
    }

    if (behaviorFilter !== 'all') {
      filtered = filtered.filter((u) => matchesBehaviorFilter(u, behaviorFilter));
    }

    if (searchTerm) {
      const searchLower = searchTerm.toLowerCase().trim();
      // أرقام فقط (مع تحويل الأرقام العربية) وآخر 9 أرقام: 05… / 9665… / +9665… كلها تتطابق
      const toDigits = (v) =>
        String(v || '')
          .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
          .replace(/\D/g, '');
      const searchDigits = toDigits(searchTerm);
      const phoneKey = searchDigits.length >= 9 ? searchDigits.slice(-9) : searchDigits;
      filtered = filtered.filter(
        (u) =>
          u.name?.toLowerCase().includes(searchLower) ||
          u.email?.toLowerCase().includes(searchLower) ||
          u.phone?.includes(searchTerm) ||
          (phoneKey.length >= 3 && toDigits(u.phone || u.phoneNumber).includes(phoneKey)) ||
          u.firstName?.toLowerCase().includes(searchLower) ||
          u.lastName?.toLowerCase().includes(searchLower) ||
          matchesAccountNumber(u.customerNumber, searchTerm)
      );
    }

    setFilteredUsers(sortUsers(filtered));
  };

  const behaviorCounts = {
    no_orders: usersList.filter((u) => (u.orderCount ?? 0) === 0).length,
    loyal_3plus: usersList.filter((u) => (u.orderCount ?? 0) > 3).length,
    has_orders: usersList.filter((u) => (u.orderCount ?? 0) >= 1).length,
  };

  const getStatusBadge = (status) => {
    const badges = {
      active: { text: 'نشط', color: 'bg-green-100 text-green-700' },
      inactive: { text: 'غير نشط', color: 'bg-gray-100 text-gray-700' },
      banned: { text: 'محظور', color: 'bg-red-100 text-red-700' },
    };
    return badges[status] || { text: status, color: 'bg-blue-100 text-blue-700' };
  };

  const getOrderStatusBadge = (status) => {
    const badges = {
      searching: { text: 'جاري البحث', color: 'bg-yellow-100 text-yellow-700' },
      assigned: { text: 'مقبول', color: 'bg-teal-100 text-teal-700' },
      en_route: { text: 'في الطريق', color: 'bg-blue-100 text-blue-700' },
      arrived: { text: 'وصل', color: 'bg-purple-100 text-purple-700' },
      in_progress: { text: 'قيد التنفيذ', color: 'bg-orange-100 text-orange-700' },
      pending_client_confirmation: { text: 'بانتظار تأكيد العميل', color: 'bg-yellow-100 text-yellow-700' },
      suspended: { text: 'معلق', color: 'bg-gray-100 text-gray-700' },
      completed: { text: 'مكتمل', color: 'bg-green-100 text-green-700' },
      canceled_by_client: { text: 'ملغي من العميل', color: 'bg-red-100 text-red-700' },
      canceled_by_provider: { text: 'ملغي من المزود', color: 'bg-red-100 text-red-700' },
      canceled_by_client_with_reason: { text: 'ملغي من العميل', color: 'bg-red-100 text-red-700' },
      canceled_by_provider_with_reason: { text: 'ملغي من المزود', color: 'bg-red-100 text-red-700' },
    };
    return badges[status] || { text: status, color: 'bg-gray-100 text-gray-700' };
  };

  const handleAddUser = async (e) => {
    e.preventDefault();
    setIsAddingUser(true);

    try {
      // 1. Create User in Firebase Auth
      const userCredential = await createUserWithEmailAndPassword(
        secondaryAuth,
        userFormData.email,
        userFormData.password
      );
      const user = userCredential.user;

      // 2. Create User Document in Firestore
      await setDoc(doc(db, 'users', user.uid), {
        name: userFormData.name,
        email: userFormData.email,
        phone: userFormData.phone,
        status: 'active',
        createdAt: serverTimestamp(),
        role: 'user',
        uid: user.uid
      });

      alert('تم إضافة المستخدم بنجاح');
      fetchUsers();
      setIsAddUserModalOpen(false);
      setUserFormData({
        name: '',
        email: '',
        phone: '',
        password: ''
      });
    } catch (error) {
      console.error('Error adding user:', error);
      if (error.code === 'auth/email-already-in-use') {
        alert('البريد الإلكتروني مستخدم بالفعل');
      } else {
        alert('حدث خطأ أثناء إضافة المستخدم: ' + error.message);
      }
    } finally {
      setIsAddingUser(false);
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
      <div className="mb-4 sm:mb-6 md:mb-8 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-gray-800 mb-1 sm:mb-2">إدارة المستخدمين</h1>
          <p className="text-sm sm:text-base text-gray-600">عرض ومتابعة جميع المستخدمين المسجلين</p>
        </div>
        <button
          onClick={() => setIsAddUserModalOpen(true)}
          className="flex items-center gap-2 px-6 py-3 bg-teal-500 text-white rounded-xl hover:bg-teal-600 transition-all font-bold shadow-lg"
        >
          <Plus size={20} />
          إضافة مستخدم جديد
        </button>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 md:gap-6 mb-3 sm:mb-4">
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <UsersIcon className="text-blue-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">إجمالي المستخدمين</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">{usersList.length}</p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <UsersIcon className="text-green-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">نشطون</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">
            {usersList.filter((u) => u.status === 'active').length}
          </p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <UserX className="text-amber-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">سجّلوا ولم يطلبوا</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">{ordersStatus === 'ready' ? behaviorCounts.no_orders : '…'}</p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <Award className="text-purple-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">أكثر من 3 طلبات</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">{ordersStatus === 'ready' ? behaviorCounts.loyal_3plus : '…'}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 md:gap-6 mb-4 sm:mb-6">
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <Package className="text-teal-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">طلبوا خدمة</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">{ordersStatus === 'ready' ? behaviorCounts.has_orders : '…'}</p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <UsersIcon className="text-gray-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">غير نشطون</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">
            {usersList.filter((u) => u.status === 'inactive').length}
          </p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg">
          <div className="flex items-center justify-between mb-2">
            <UsersIcon className="text-red-500 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">محظورون</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-gray-800">
            {usersList.filter((u) => u.status === 'banned').length}
          </p>
        </div>
        <div className="bg-white rounded-xl sm:rounded-2xl p-4 sm:p-5 md:p-6 shadow-lg border-2 border-teal-100">
          <div className="flex items-center justify-between mb-2">
            <Filter className="text-teal-600 w-5 h-5 sm:w-6 sm:h-6" />
            <span className="text-xs sm:text-sm text-gray-600">نتائج الفلتر الحالي</span>
          </div>
          <p className="text-2xl sm:text-3xl font-black text-teal-700">{filteredUsers.length}</p>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-xl sm:rounded-2xl shadow-lg p-4 sm:p-5 md:p-6 mb-4 sm:mb-6">
        <div className="flex flex-col gap-3 sm:gap-4">
          <ExportButtons baseName="customers" columns={buildUserExportColumns} rows={filteredUsers} className="justify-end" />
          <div className="flex flex-col md:flex-row gap-3 sm:gap-4">
            <div className="flex-1 relative">
              <Search className="absolute right-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4 sm:w-5 sm:h-5" />
              <input
                type="text"
                placeholder="ابحث بالاسم، البريد الإلكتروني، أو رقم الهاتف..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pr-9 sm:pr-10 pl-4 py-2.5 sm:py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm sm:text-base"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full md:w-auto px-4 py-2.5 sm:py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm sm:text-base"
            >
              <option value="all">جميع الحالات</option>
              <option value="active">نشط</option>
              <option value="inactive">غير نشط</option>
              <option value="banned">محظور</option>
            </select>
            <select
              value={cityFilter}
              onChange={(e) => setCityFilter(e.target.value)}
              className="w-full md:w-auto px-4 py-2.5 sm:py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm sm:text-base text-right"
            >
              <option value="all">جميع المدن</option>
              {cities.map(city => (
                <option key={city.id} value={city.id}>{city.name}</option>
              ))}
            </select>
            <select
              value={serviceFilter}
              onChange={(e) => setServiceFilter(e.target.value)}
              className="w-full md:w-auto px-4 py-2.5 sm:py-3 border-2 border-teal-200 bg-teal-50 rounded-lg focus:border-teal-400 focus:outline-none text-sm sm:text-base text-right font-medium"
            >
              <option value="all">كل أنواع الخدمات</option>
              {serviceOptions.map((service) => (
                <option key={service.id} value={service.id}>{service.name}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-col md:flex-row gap-3 sm:gap-4">
            <select
              value={behaviorFilter}
              onChange={(e) => setBehaviorFilter(e.target.value)}
              className="flex-1 px-4 py-2.5 sm:py-3 border-2 border-purple-200 bg-purple-50 rounded-lg focus:border-purple-400 focus:outline-none text-sm sm:text-base text-right font-medium"
            >
              <option value="all">جميع العملاء — حسب السلوك</option>
              <option value="no_orders">سجّل ولم يطلب أي خدمة (إشعار تحفيزي)</option>
              <option value="loyal_3plus">أكثر من 3 طلبات (مكافآت / عملاء مخلصون)</option>
              <option value="has_orders">طلب خدمة مرة على الأقل</option>
              <option value="one_order">طلب مرة واحدة فقط</option>
              <option value="returning_2_3">2–3 طلبات (عملاء عائدون)</option>
            </select>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="w-full md:w-auto px-4 py-2.5 sm:py-3 border-2 border-gray-200 rounded-lg focus:border-teal-400 focus:outline-none text-sm sm:text-base text-right"
            >
              <option value="registered_newest">الأحدث تسجيلاً</option>
              <option value="registered_oldest">الأقدم تسجيلاً</option>
              <option value="most_orders">الأكثر طلبات</option>
              <option value="least_orders">الأقل طلبات</option>
              <option value="last_order_newest">آخر طلب (الأحدث)</option>
            </select>
          </div>
          <p className="text-sm sm:text-base text-teal-900 bg-teal-50 border border-teal-100 rounded-lg px-3 py-2.5 font-bold">
            عدد العملاء في هذا البحث: {filteredUsers.length}
            <span className="font-medium text-teal-700"> من أصل {usersList.length}</span>
            {cityFilter !== 'all' && (
              <span className="font-medium"> — {cities.find((c) => c.id === cityFilter)?.name || 'المدينة'}</span>
            )}
            {serviceFilter !== 'all' && (
              <span className="font-medium"> — {serviceOptions.find((s) => s.id === serviceFilter)?.name || 'الخدمة'}</span>
            )}
          </p>
          {behaviorFilter !== 'all' && (
            <p className="text-xs sm:text-sm text-purple-700 bg-purple-50 border border-purple-100 rounded-lg px-3 py-2 flex items-center gap-2">
              <ArrowUpDown className="w-4 h-4 shrink-0" />
              <span>
                {behaviorFilter === 'no_orders' && 'جاهزون لإشعار تحفيزي'}
                {behaviorFilter === 'loyal_3plus' && 'مرشّحون للمكافآت'}
                {behaviorFilter !== 'no_orders' && behaviorFilter !== 'loyal_3plus' && 'فلتر السلوك مفعّل'}
              </span>
            </p>
          )}
        </div>
      </div>

      {/* Users List */}
      <div className="space-y-4">
        {ordersStatus !== 'ready' && (
          <p className="text-sm text-gray-500 text-center">
            {ordersStatus === 'loading'
              ? 'جاري حساب طلبات العملاء… الأرقام وفلاتر الطلبات تكتمل بعد قليل'
              : 'تعذّر جلب طلبات العملاء — أعد فتح الصفحة لعرض أرقام الطلبات'}
          </p>
        )}
        {filteredUsers.length === 0 ? (
          <div className="bg-white rounded-2xl shadow-lg p-12 text-center">
            <p className="text-gray-500">لا توجد مستخدمين</p>
          </div>
        ) : (
          filteredUsers.slice(0, visibleCount).map((user) => {
            const statusBadge = getStatusBadge(user.status);
            return (
              <div
                key={user.id}
                className="bg-white rounded-xl sm:rounded-2xl shadow-lg p-4 sm:p-5 md:p-6 hover:shadow-xl transition-all"
              >
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 sm:gap-4">
                  <div className="flex items-start gap-3 sm:gap-4 flex-1">
                    <div className="bg-gradient-to-r from-green-500 to-green-600 p-2 sm:p-3 rounded-full flex-shrink-0">
                      <UsersIcon className="text-white w-5 h-5 sm:w-6 sm:h-6" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 mb-2 flex-wrap">
                        <h3 className="text-lg sm:text-xl font-bold text-gray-800 truncate">{user.name || 'غير محدد'}</h3>
                        <span
                          className={`px-2 sm:px-3 py-1 rounded-full text-xs font-semibold ${statusBadge.color} whitespace-nowrap`}
                        >
                          {statusBadge.text}
                        </span>
                        {ordersStatus !== 'ready' ? null : (user.orderCount ?? 0) === 0 ? (
                          <span className="inline-flex items-center gap-1 px-2 sm:px-3 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800 whitespace-nowrap">
                            <UserX className="w-3 h-3" />
                            لم يطلب بعد
                            {(user.canceledAttemptCount ?? 0) > 0 && (
                              <button
                                type="button"
                                onClick={() => setSelectedUser(user)}
                                title="طلبات أُلغيت أو انتهت بلا مزود — لا تُحسب طلبات"
                                className="opacity-75 underline-offset-2 hover:underline"
                              >
                                ({user.canceledAttemptCount} ملغى)
                              </button>
                            )}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setSelectedUser(user)}
                            title="عرض طلبات العميل"
                            className={`inline-flex items-center gap-1 px-2 sm:px-3 py-1 rounded-full text-xs font-semibold whitespace-nowrap underline-offset-2 hover:underline ${
                              (user.orderCount ?? 0) > 3
                                ? 'bg-purple-100 text-purple-800'
                                : 'bg-teal-100 text-teal-800'
                            }`}
                          >
                            {(user.orderCount ?? 0) > 3 ? (
                              <Award className="w-3 h-3" />
                            ) : (
                              <Package className="w-3 h-3" />
                            )}
                            {user.orderCount} {user.orderCount === 1 ? 'طلب' : 'طلبات'}
                            {(user.completedOrderCount ?? 0) > 0 && (
                              <span className="opacity-75">({user.completedOrderCount} مكتمل)</span>
                            )}
                            {(user.canceledAttemptCount ?? 0) > 0 && (
                              <span className="opacity-60">+{user.canceledAttemptCount} ملغى</span>
                            )}
                          </button>
                        )}
                      </div>
                      <div className="space-y-1 text-xs sm:text-sm text-gray-600">
                        {user.email && (
                          <div className="flex items-center gap-2 truncate">
                            <Mail className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0" />
                            <span className="truncate">{user.email}</span>
                          </div>
                        )}
                        {user.phone && (
                          <div className="flex items-center gap-2">
                            <Phone className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0" />
                            <span>{user.phone}</span>
                          </div>
                        )}
                        {user.customerNumber && (
                          <div className="text-xs font-bold text-gray-500" dir="ltr">{user.customerNumber}</div>
                        )}
                        <div className="flex items-center gap-2">
                          <Calendar className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0" />
                          <span>
                            {/* createdAt قد يكون Timestamp من Firestore — new Date(Timestamp) كان يعطي «-» */}
                            {getUserCreatedMs(user)
                              ? format(new Date(getUserCreatedMs(user)), 'dd MMM yyyy, HH:mm', { locale: ar })
                              : '-'}
                          </span>
                        </div>
                        {user.city && (
                          <div className="flex items-center gap-2">
                            <MapPin className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0" />
                            <span>المدينة: {canonicalCityName(user.cityId || user.city) || '—'}</span>
                          </div>
                        )}
                        {user.lastOrderAt ? (
                          <div className="flex items-center gap-2">
                            <Clock className="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0" />
                            <span>
                              آخر طلب:{' '}
                              {format(new Date(user.lastOrderAt), 'dd MMM yyyy, HH:mm', { locale: ar })}
                            </span>
                          </div>
                        ) : null}
                        {user.isCustomer && (
                          <div className="text-xs text-teal-700 font-medium">عميل تطبيق فزاعين</div>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="text-left sm:text-right sm:ml-4">
                    <button
                      onClick={() => setSelectedUser(user)}
                      className="flex items-center justify-center sm:justify-start gap-2 px-3 sm:px-4 py-2 bg-blue-50 text-blue-600 rounded-lg hover:bg-blue-100 transition-all text-xs sm:text-sm font-semibold w-full sm:w-auto"
                    >
                      <Filter className="w-4 h-4" />
                      التفاصيل
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
        {hasMoreUsers && (
          <button
            ref={loadMoreRef}
            type="button"
            onClick={() => setVisibleCount((count) => count + USERS_PAGE_SIZE)}
            className="w-full py-3 bg-white rounded-xl shadow text-sm font-semibold text-teal-700 hover:bg-teal-50 transition-all"
          >
            عرض المزيد ({Math.min(visibleCount, filteredUsers.length)} من {filteredUsers.length})
          </button>
        )}
      </div>

      {/* User Details Modal */}
      {
        selectedUser && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-3 sm:p-4 md:p-6">
            <div className="bg-white rounded-xl sm:rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-auto">
              <div className="p-4 sm:p-5 md:p-6 border-b border-gray-200">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg sm:text-xl md:text-2xl font-bold text-gray-800">تفاصيل المستخدم</h2>
                  <button
                    onClick={() => setSelectedUser(null)}
                    className="text-gray-500 hover:text-gray-700 text-xl sm:text-2xl"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="p-4 sm:p-5 md:p-6 space-y-3 sm:space-y-4">
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الرقم المرجعي</h3>
                  <p className="text-sm sm:text-base text-gray-800 font-bold tracking-wide" dir="ltr">{selectedUser.customerNumber ? <Link to={`/admin/account-history?q=${selectedUser.customerNumber}`} className="text-teal-700 underline decoration-dotted hover:text-teal-900" title="سجل الحساب">{selectedUser.customerNumber}</Link> : '—'}</p>
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الاسم</h3>
                  <p className="text-sm sm:text-base text-gray-800">{selectedUser.name || 'غير محدد'}</p>
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">البريد الإلكتروني</h3>
                  <p className="text-sm sm:text-base text-gray-800 break-all">{selectedUser.email || 'غير محدد'}</p>
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">رقم الهاتف</h3>
                  <p className="text-sm sm:text-base text-gray-800">{selectedUser.phone || 'غير محدد'}</p>
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الحالة</h3>
                  <span
                    className={`inline-block px-3 py-1 rounded-full text-xs sm:text-sm font-semibold ${getStatusBadge(selectedUser.status).color
                      }`}
                  >
                    {getStatusBadge(selectedUser.status).text}
                  </span>
                </div>
                <div>
                  <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">تاريخ التسجيل</h3>
                  <p className="text-sm sm:text-base text-gray-800">
                    {selectedUser.createdAt
                      ? (() => {
                        const date = new Date(selectedUser.createdAt);
                        return isNaN(date.getTime()) ? '-' : format(date, 'dd MMM yyyy, HH:mm:ss', { locale: ar });
                      })()
                      : '-'}
                  </p>
                </div>
                {selectedUser.location && (
                  <div>
                    <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">الموقع</h3>
                    <p className="text-sm sm:text-base text-gray-800">{selectedUser.location}</p>
                  </div>
                )}
                {selectedUser.city && (
                  <div>
                    <h3 className="font-semibold text-sm sm:text-base text-gray-700 mb-1 sm:mb-2">المدينة</h3>
                    <p className="text-sm sm:text-base text-gray-800">
                      {canonicalCityName(selectedUser.cityId || selectedUser.city)}
                    </p>
                  </div>
                )}

                {/* المزودون المحظورون */}
                <div className="border-t border-gray-200 pt-4 mt-4">
                  <div className="flex items-center gap-2 mb-3">
                    <ShieldBan className="w-5 h-5 text-amber-600" />
                    <h3 className="font-semibold text-base sm:text-lg text-gray-700">المزودون المحظورون</h3>
                    <span className="bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full text-xs font-semibold">
                      {customerBlocks.filter((b) => b.isActive).length} نشط
                    </span>
                  </div>
                  <p className="text-xs text-gray-500 mb-3">
                    يُنشأ الحظر تلقائياً لمدة ساعة عندما يرفض المزود طلباً أو يلغيه بعد القبول.
                  </p>
                  {loadingCustomerBlocks ? (
                    <div className="flex items-center gap-2 text-gray-500 py-4">
                      <Loader2 className="w-5 h-5 animate-spin" />
                      <span className="text-sm">جاري التحميل...</span>
                    </div>
                  ) : customerBlocks.length === 0 ? (
                    <p className="text-sm text-gray-500 bg-gray-50 rounded-lg p-4">لا يوجد حظر مسجّل لهذا العميل.</p>
                  ) : (
                    <div className="space-y-2 max-h-48 overflow-y-auto mb-2">
                      {customerBlocks.map((block) => {
                        const blockKey = `${block.customerId}:${block.providerId}`;
                        return (
                          <div
                            key={blockKey}
                            className={`rounded-lg border p-3 text-sm ${block.isActive ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-gray-50'}`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div>
                                <p className="font-semibold text-gray-800">
                                  {block.providerName || 'مزود'}
                                  {block.providerPhone && (
                                    <span className="text-gray-500 font-normal mr-1" dir="ltr">
                                      ({block.providerPhone})
                                    </span>
                                  )}
                                </p>
                                <p className="text-xs text-gray-600 mt-1">
                                  {BLOCK_REASON_LABELS[block.reason] || block.reason || '—'}
                                </p>
                                <p className="text-xs text-gray-500">
                                  ينتهي: {formatBlockUntil(block)}
                                  {!block.isActive && <span className="mr-1">(منتهٍ)</span>}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleUnblockForCustomer(block.customerId, block.providerId)}
                                disabled={unblockingBlockKey === blockKey}
                                className="inline-flex items-center gap-1 px-2.5 py-1 bg-teal-600 text-white text-xs font-semibold rounded-lg hover:bg-teal-700 disabled:opacity-50 shrink-0"
                              >
                                {unblockingBlockKey === blockKey ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <ShieldOff className="w-3.5 h-3.5" />
                                )}
                                رفع الحظر
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* قائمة الطلبات */}
                <div className="border-t border-gray-200 pt-4 mt-4">
                  <div className="flex items-center gap-2 mb-4">
                    <Package className="w-5 h-5 text-gray-600" />
                    <h3 className="font-semibold text-base sm:text-lg text-gray-700">طلبات المستخدم</h3>
                    <span className="bg-gray-100 text-gray-700 px-2 py-1 rounded-full text-xs font-semibold">
                      {userOrders.length}
                    </span>
                  </div>

                  {loadingOrders ? (
                    <div className="text-center py-8">
                      <Loader2 className="w-6 h-6 animate-spin text-gray-400 mx-auto mb-2" />
                      <p className="text-sm text-gray-500">جاري تحميل الطلبات...</p>
                    </div>
                  ) : userOrders.length === 0 ? (
                    <div className="bg-gray-50 rounded-lg p-6 text-center">
                      <Package className="w-12 h-12 text-gray-300 mx-auto mb-2" />
                      <p className="text-sm text-gray-500">لا توجد طلبات لهذا المستخدم</p>
                    </div>
                  ) : (
                    <div className="space-y-3 max-h-96 overflow-y-auto">
                      {userOrders.map((order) => {
                        const orderStatusBadge = getOrderStatusBadge(order.status);
                        const isCanceled = order.status?.includes('canceled');
                        const cancelReason = order.cancelReason ||
                          (Array.isArray(order.history)
                            ? order.history.find(h => h.cancelReason)?.cancelReason
                            : null);

                        // تحديد تاريخ الإنشاء
                        let createdAt = null;
                        if (order.createdAt) {
                          if (order.createdAt?.toMillis) {
                            createdAt = new Date(order.createdAt.toMillis());
                          } else if (order.createdAt?.toDate) {
                            createdAt = order.createdAt.toDate();
                          } else if (order.createdAt?.seconds) {
                            createdAt = new Date(order.createdAt.seconds * 1000);
                          } else {
                            createdAt = new Date(order.createdAt);
                          }
                        }

                        // تحديد تاريخ الإلغاء إن وجد
                        let canceledAt = null;
                        if (order.cancelledAt) {
                          if (order.cancelledAt?.toMillis) {
                            canceledAt = new Date(order.cancelledAt.toMillis());
                          } else if (order.cancelledAt?.toDate) {
                            canceledAt = order.cancelledAt.toDate();
                          } else if (order.cancelledAt?.seconds) {
                            canceledAt = new Date(order.cancelledAt.seconds * 1000);
                          } else {
                            canceledAt = new Date(order.cancelledAt);
                          }
                        }

                        return (
                          <div
                            key={order.id}
                            role="button"
                            tabIndex={0}
                            title="فتح تفاصيل الطلب"
                            onClick={() => navigate(`/admin/orders?orderId=${order.id}`)}
                            onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/admin/orders?orderId=${order.id}`); }}
                            className={`cursor-pointer hover:shadow-md transition-shadow bg-white rounded-lg p-4 border ${isCanceled
                              ? 'border-red-200 bg-red-50'
                              : order.status === 'completed'
                                ? 'border-green-200 bg-green-50'
                                : 'border-gray-200'
                              }`}
                          >
                            <div className="flex items-start justify-between gap-3 mb-2">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2 mb-1">
                                  <Package className="w-4 h-4 text-gray-600 flex-shrink-0" />
                                  <h4 className="font-semibold text-sm text-gray-800 truncate">
                                    {order.serviceName || order.serviceType || 'خدمة'}
                                  </h4>
                                </div>
                                {order.location && (
                                  <div className="flex items-center gap-2 text-xs text-gray-600 mb-1">
                                    <MapPin className="w-3 h-3" />
                                    <span className="truncate">{order.location}</span>
                                  </div>
                                )}
                                {createdAt && !isNaN(createdAt.getTime()) && (
                                  <div className="flex items-center gap-2 text-xs text-gray-500">
                                    <Clock className="w-3 h-3" />
                                    <span>تاريخ الطلب: {format(createdAt, 'dd MMM yyyy, HH:mm', { locale: ar })}</span>
                                  </div>
                                )}
                              </div>
                              <span className={`px-2 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${orderStatusBadge.color}`}>
                                {orderStatusBadge.text}
                              </span>
                            </div>

                            {/* تفاصيل الإلغاء */}
                            {isCanceled && (
                              <div className="mt-3 pt-3 border-t border-red-200">
                                <div className="flex items-start gap-2">
                                  <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
                                  <div className="flex-1">
                                    <p className="text-xs font-semibold text-red-800 mb-1">تفاصيل الإلغاء:</p>
                                    {cancelReason && (
                                      <p className="text-xs text-red-700 mb-1">
                                        <span className="font-semibold">السبب:</span> {cancelReason}
                                      </p>
                                    )}
                                    {canceledAt && !isNaN(canceledAt.getTime()) && (
                                      <p className="text-xs text-red-600">
                                        <span className="font-semibold">تاريخ الإلغاء:</span> {format(canceledAt, 'dd MMM yyyy, HH:mm', { locale: ar })}
                                      </p>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* معلومات إضافية */}
                            {order.price && (
                              <div className="mt-2 pt-2 border-t border-gray-100">
                                <p className="text-xs text-gray-600">
                                  <span className="font-semibold">السعر:</span> {order.price} ر.س
                                </p>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="pt-4 border-t border-gray-200 space-y-3">
                  <p className="text-xs text-gray-500">
                    حظر الرقم يمنع التسجيل والدخول من تطبيق العميل أو المزود بنفس الجوال.
                  </p>
                  {userPhoneBanned && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
                      <p className="font-bold text-amber-800">الرقم محظور</p>
                      <p className="text-gray-800 mt-1 whitespace-pre-wrap">
                        السبب: {userPhoneBlock?.reason || selectedUser.bannedReason || 'لم يُكتب سبب'}
                      </p>
                      <p className="text-xs text-gray-500 mt-1">
                        {[
                          formatBanWhen(userPhoneBlock?.createdAtIso || userPhoneBlock?.createdAt || selectedUser.bannedAt),
                          (userPhoneBlock?.bannedByName || userPhoneBlock?.bannedBy) && `بواسطة ${userPhoneBlock.bannedByName || userPhoneBlock.bannedBy}`,
                        ].filter(Boolean).join(' · ') || '—'}
                      </p>
                    </div>
                  )}
                  {userPhoneBanned ? (
                    <button
                      type="button"
                      disabled={banningUserPhone}
                      onClick={handleUnbanUserPhone}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-lg hover:bg-emerald-100 font-semibold text-sm disabled:opacity-50"
                    >
                      {banningUserPhone ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldOff className="w-4 h-4" />}
                      إلغاء حظر الرقم
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={banningUserPhone || !selectedUser.phone}
                      onClick={handleBanUserPhone}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 font-semibold text-sm disabled:opacity-50"
                    >
                      {banningUserPhone ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldBan className="w-4 h-4" />}
                      حظر الرقم
                    </button>
                  )}
                </div>

                {isSuperAdmin && (
                  <div className="pt-4 border-t border-gray-200">
                    <p className="text-xs text-gray-500 mb-3">
                      يحذف الحساب نهائياً من قاعدة البيانات: الطلبات، المحادثات، التقييمات، وإشعارات العميل. الشكاوى وتذاكر الدعم تبقى في اللوحة بعلامة «حساب محذوف».
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowDeleteUserModal(true)}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 font-semibold text-sm"
                    >
                      <Trash2 className="w-4 h-4" />
                      حذف نهائي
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )
      }

      {showDeleteUserModal && selectedUser && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6">
            <h3 className="text-lg font-bold text-gray-900 mb-2">حذف المستخدم نهائياً؟</h3>
            <p className="text-sm text-gray-600 mb-2">
              {selectedUser.name || 'مستخدم'}{' '}
              {selectedUser.phone && <span dir="ltr">({selectedUser.phone})</span>}
            </p>
            <p className="text-xs text-red-700 bg-red-50 border border-red-100 rounded-lg p-3 mb-5">
              لا يمكن التراجع. سيُحذف الحساب وجميع الطلبات والمحادثات المرتبطة به من Firebase. الشكاوى وتذاكر الدعم تبقى محفوظة.
              إن وُجد طلب نشط سيُرفض الحذف.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={deletingUser}
                onClick={handlePermanentDeleteUser}
                className="flex-1 py-2.5 bg-red-600 text-white rounded-xl font-semibold hover:bg-red-700 disabled:opacity-50"
              >
                {deletingUser ? 'جاري الحذف...' : 'حذف نهائي'}
              </button>
              <button
                type="button"
                disabled={deletingUser}
                onClick={() => setShowDeleteUserModal(false)}
                className="flex-1 py-2.5 bg-gray-200 text-gray-800 rounded-xl font-semibold hover:bg-gray-300"
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add User Modal */}
      {
        isAddUserModalOpen && (
          <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto shadow-2xl animate-fadeIn">
              <div className="p-6 border-b border-gray-100 flex justify-between items-center bg-gray-50">
                <h2 className="text-xl font-bold text-gray-800">إضافة مستخدم جديد</h2>
                <button
                  onClick={() => setIsAddUserModalOpen(false)}
                  className="p-2 hover:bg-gray-200 rounded-full transition-colors"
                >
                  <XCircle size={20} className="text-gray-500" />
                </button>
              </div>

              <form onSubmit={handleAddUser} className="p-6 space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 mb-2">الاسم</label>
                    <input
                      type="text"
                      required
                      value={userFormData.name}
                      onChange={(e) => setUserFormData({ ...userFormData, name: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-500 focus:outline-none"
                      placeholder="اسم المستخدم"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 mb-2">رقم الهاتف</label>
                    <input
                      type="tel"
                      required
                      value={userFormData.phone}
                      onChange={(e) => setUserFormData({ ...userFormData, phone: e.target.value })}
                      className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-500 focus:outline-none"
                      placeholder="05XXXXXXXX"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-semibold text-gray-700 mb-2">البريد الإلكتروني</label>
                  <input
                    type="email"
                    required
                    value={userFormData.email}
                    onChange={(e) => setUserFormData({ ...userFormData, email: e.target.value })}
                    className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-500 focus:outline-none"
                    placeholder="email@example.com"
                  />
                </div>

                <div>
                  <label className="block text-sm font-semibold text-gray-700 mb-2">كلمة المرور</label>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={userFormData.password}
                    onChange={(e) => setUserFormData({ ...userFormData, password: e.target.value })}
                    className="w-full px-4 py-3 border-2 border-gray-200 rounded-lg focus:border-teal-500 focus:outline-none"
                    placeholder="******"
                  />
                </div>

                <div className="flex gap-4 pt-4 border-t border-gray-100">
                  <button
                    type="submit"
                    disabled={isAddingUser}
                    className="flex-1 bg-teal-500 text-white py-3 rounded-xl font-bold hover:bg-teal-600 transition-colors disabled:opacity-50"
                  >
                    {isAddingUser ? 'جاري الإضافة...' : 'حفظ المستخدم'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsAddUserModalOpen(false)}
                    className="flex-1 bg-gray-100 text-gray-700 py-3 rounded-xl font-bold hover:bg-gray-200 transition-colors"
                  >
                    إلغاء
                  </button>
                </div>
              </form>
            </div>
          </div>
        )
      }
    </div >
  );
};
