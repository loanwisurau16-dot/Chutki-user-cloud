import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { get, onValue, push, ref, runTransaction, set, update } from 'firebase/database';
import { db } from './firebase';
import { addCustomerFavorite, addCustomerSavedStore, cancelCustomerAccountDeletion, createCustomerOrder, createWalletRequest, customerLogout, getCustomerAccountDeletion, getCustomerCatalog, getCustomerFeedbacks, getCustomerFavorites, getCustomerOrders, getCustomerProfile, getCustomerPublicSettings, getCustomerSavedStores, getCustomerSession, getCustomerWallet, removeCustomerFavorite, removeCustomerSavedStore, scheduleCustomerAccountDeletion, submitCustomerFeedback, updateCustomerProfile, type CustomerUser } from './customerApi';
import type {
  AdminSettings,
  CartItem,
  CategoryDef,
  CustomerProfile,
  DeliveryPartner,
  FeedbackItem,
  MenuItem,
  OrderRecord,
  Store,
  TabKey,
  WalletTransaction,
} from './types/bazar';
import {
  DEFAULT_ADMIN_SETTINGS,
  DEFAULT_CATEGORIES,
  DEFAULT_NEARBY_RADIUS_KM,
  calculateOrderCashback,
  darkenHexColor,
  decodeCartFromShareParam,
  deriveGroupOrderStatus,
  doesItemMatchCategory,
  evaluateSpamRisk,
  findNearestAvailableRider,
  generateDeliveryQrToken,
  getProductStockInfo,
  groupCustomerOrders,
  isChutkiPlusActive,
  isValidIndianMobile,
  matchesKeywordSearch,
  mergePastOrderIntoCart,
  mergeSharedCartItems,
  normalizeOrderStatus,
  sanitizeText,
  sortProductsByProximity,
  sortStoresByProximity,
} from './utils/bazarLogic';
import {
  collectKnownUtrs,
  detectSpamContent,
  evaluateActionRateLimit,
  evaluateOrderFraudShield,
  evaluateWalletWithdrawalSafety,
  mapAuthErrorSafe,
  reconcileCartWithCatalog,
  recordRateLimitedAction,
  sanitizeInputBounded,
  sanitizeStoredCartItems,
  stripForbiddenKeysDeep,
  validateScreenshotPayload,
  validateUpiUtr,
} from './utils/security';
import {
  buildOrderSnapshotMap,
  detectOrderNotificationEvents,
  detectWalletNotificationEvents,
  type OrderSnapshotState,
} from './utils/notifications';
import { triggerHaptic } from './utils/haptics';
import { usePushNotifications } from './hooks/usePushNotifications';
import {
  checkAccount30DayAutoDeleteStatus,
  prune30DayExpiredOrders,
} from './utils/dataRetention';
import { AuthScreen } from './components/AuthScreen';
import { HomeTab } from './components/HomeTab';
import { OrdersTab } from './components/OrdersTab';
import { WalletTab } from './components/WalletTab';
import { ProfileTab } from './components/ProfileTab';
import { ProductDetailModal, StoreMenuModal } from './components/CatalogModals';
import {
  CancelOrderModal,
  CheckoutModal,
  FeedbackModal,
  RefundRequestModal,
  TipRiderModal,
  WalletDepositModal,
  WalletWithdrawModal,
} from './components/CheckoutAndActionModals';
import {
  LivePushBanner,
  NotificationInboxModal,
  OfflineIndicator,
} from './components/PWAControls';

interface ToastItem {
  id: number;
  msg: string;
  type: 'success' | 'danger' | 'info';
}

const CART_STORAGE_KEY = 'gb_ultra_cart';
const USED_UTRS_STORAGE_KEY = 'gb_used_utrs';
const TIMELINE_TS_STORAGE_KEY = 'gb_order_timeline_ts_v1';

function loadSavedTimelineTimestamps(): Record<string, Record<string, number>> {
  try {
    const raw = localStorage.getItem(TIMELINE_TS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, Record<string, number>>;
  } catch {
    return {};
  }
}

function loadSavedCart(): CartItem[] {
  try {
    const raw = localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { items?: unknown };
    return sanitizeStoredCartItems(parsed.items);
  } catch {
    return [];
  }
}

function loadSavedUsedUtrs(): string[] {
  try {
    const raw = localStorage.getItem(USED_UTRS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((v) => String(v || '').trim())
      .filter((v) => /^\d{12}$/.test(v))
      .slice(-50);
  } catch {
    return [];
  }
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const activeUid = currentUser?.uid || null;
  const isLoggedIn = Boolean(currentUser);
  const needsEmailVerification = false;

  // Core Firebase states
  const [customerProfile, setCustomerProfile] = useState<CustomerProfile | null>(null);
  const [stores, setStores] = useState<Record<string, Store>>({});
  const [allMenus, setAllMenus] = useState<
    Record<string, Record<string, Omit<MenuItem, 'itemId' | 'storeId'>>>
  >({});
  const [deliveryPartners, setDeliveryPartners] = useState<
    Record<string, DeliveryPartner>
  >({});
  const [cachedOrders, setCachedOrders] = useState<
    Record<string, Omit<OrderRecord, 'orderId'>>
  >({});
  const [walletTransactions, setWalletTransactions] = useState<
    Record<string, WalletTransaction>
  >({});
  const [myFeedbacks, setMyFeedbacks] = useState<Record<string, FeedbackItem>>({});
  const [settings, setSettings] = useState<AdminSettings>(DEFAULT_ADMIN_SETTINGS);

  // Navigation & filter states
  const [activeTab, setActiveTab] = useState<TabKey>(() => {
    if (typeof window === 'undefined') return 'home';
    const urlTab = new URLSearchParams(window.location.search).get('tab');
    if (urlTab === 'orders' || urlTab === 'wallet' || urlTab === 'profile') {
      return urlTab;
    }
    return 'home';
  });
  const [currentCategoryFilter, setCurrentCategoryFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [isVoiceListening, setIsVoiceListening] = useState(false);

  // Cart & modals
  const [cartItems, setCartItems] = useState<CartItem[]>(loadSavedCart);
  const [localUsedUtrs, setLocalUsedUtrs] = useState<string[]>(loadSavedUsedUtrs);
  const [menuStoreId, setMenuStoreId] = useState<string | null>(null);
  const [detailItemRef, setDetailItemRef] = useState<{
    storeId: string;
    itemId: string;
  } | null>(null);
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false);
  const [isDepositOpen, setIsDepositOpen] = useState(false);
  const [isWithdrawOpen, setIsWithdrawOpen] = useState(false);
  const [tipRiderGroupKey, setTipRiderGroupKey] = useState<string | null>(null);
  const [refundOrderTarget, setRefundOrderTarget] = useState<OrderRecord | null>(null);
  const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
  const [cancelGroupKey, setCancelGroupKey] = useState<string | null>(null);
  const [isInboxOpen, setIsInboxOpen] = useState(false);

  // GPS & Async states
  const [detectedLat, setDetectedLat] = useState<number | null>(null);
  const [detectedLng, setDetectedLng] = useState<number | null>(null);
  const [detectedLocationLink, setDetectedLocationLink] = useState('');
  const [isFetchingCheckoutGps, setIsFetchingCheckoutGps] = useState(false);
  const [isDetectingProfileGps, setIsDetectingProfileGps] = useState(false);
  const [isDetectingHomeGps, setIsDetectingHomeGps] = useState(false);
  const [isLiveGpsTracking, setIsLiveGpsTracking] = useState(false);
  const [isPlacingOrder, setIsPlacingOrder] = useState(false);
  const [isActivatingPlus, setIsActivatingPlus] = useState(false);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  // Toasts & Maps Quota Guard
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastCounter = useRef(0);
  const lastBackPressRef = useRef(0);
  const lastWithdrawAtRef = useRef(0);
  const checkoutIdempotencyRef = useRef('');
  const actionRateHistoryRef = useRef<Record<string, number[]>>({});
  const pendingSharedCartTokenRef = useRef<string | null>(
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('cart')
      : null
  );
  const cartItemsRef = useRef<CartItem[]>(cartItems);
  cartItemsRef.current = cartItems;

  useEffect(() => {
    const onQuotaExceeded = () => setGmpQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => {
      window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
    };
  }, []);

  const showToast = useCallback(
    (msg: string, type: 'success' | 'danger' | 'info' = 'success') => {
      const id = ++toastCounter.current;
      setToasts((prev) => [...prev.filter((t) => t.msg !== msg), { id, msg, type }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3500);
    },
    []
  );

  const switchNav = useCallback(
    (tabName: TabKey, pushHistory = true, withHaptic = false) => {
      if (withHaptic && activeTab !== tabName) {
        triggerHaptic('tap');
      }
      setActiveTab((prev) => {
        if (prev === tabName) return prev;
        if (pushHistory) {
          window.history.pushState({ screen: tabName }, '');
        }
        return tabName;
      });
    },
    [activeTab]
  );

  // Push Notifications hook
  const {
    permission: pushPermission,
    notifications,
    unreadCount,
    activeBanner,
    promptDismissed,
    enablePushNotifications,
    sendTestPush,
    pushNotification,
    markNotificationRead,
    markAllRead,
    clearInbox,
    dismissBanner,
    dismissPrompt,
  } = usePushNotifications(activeUid, (tab) => switchNav(tab));

  // Persist cart
  useEffect(() => {
    try {
      localStorage.setItem(CART_STORAGE_KEY, JSON.stringify({ items: cartItems }));
    } catch {
      // Ignore quota errors
    }
  }, [cartItems]);

  const recordUsedUtr = useCallback((utr: string) => {
    const clean = String(utr || '').trim();
    if (!/^\d{12}$/.test(clean)) return;
    setLocalUsedUtrs((prev) => {
      if (prev.includes(clean)) return prev;
      const next = [...prev, clean].slice(-50);
      try {
        localStorage.setItem(USED_UTRS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  // Reconcile persisted/client cart prices against authoritative live catalog
  useEffect(() => {
    if (
      cartItemsRef.current.length === 0 ||
      Object.keys(stores).length === 0 ||
      Object.keys(allMenus).length === 0
    ) {
      return;
    }
    const { safeCart, tamperedCount, removedCount } = reconcileCartWithCatalog(
      cartItemsRef.current,
      stores,
      allMenus
    );
    if (tamperedCount > 0 || removedCount > 0) {
      setCartItems(safeCart);
      showToast('🛡️ Cart prices synced to live verified store catalog.', 'info');
    }
  }, [allMenus, showToast, stores]);

  // Hydrate shared cart from ?cart=... URL parameter once catalog & session are ready
  useEffect(() => {
    const token = pendingSharedCartTokenRef.current;
    if (!token || !isLoggedIn) return;
    if (Object.keys(stores).length === 0 || Object.keys(allMenus).length === 0) {
      return;
    }

    pendingSharedCartTokenRef.current = null;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('cart')) {
        url.searchParams.delete('cart');
        const nextQuery = url.searchParams.toString();
        const cleanedUrl = `${url.pathname}${nextQuery ? `?${nextQuery}` : ''}${url.hash}`;
        window.history.replaceState(window.history.state, '', cleanedUrl);
      }
    } catch {
      // Ignore URL cleanup errors
    }

    const decoded = decodeCartFromShareParam(token);
    if (decoded.length === 0) {
      showToast('⚠️ Shared cart link is invalid or empty.', 'danger');
      return;
    }

    const { nextCart, addedUnits, skippedCount } = mergeSharedCartItems(
      cartItemsRef.current,
      decoded,
      stores,
      allMenus
    );

    if (addedUnits === 0) {
      showToast('⚠️ Items in this shared basket are currently unavailable.', 'danger');
      return;
    }

    setCartItems(nextCart);
    setIsCheckoutOpen(true);
    window.history.pushState({ modal: 'checkout' }, '');
    if (skippedCount > 0) {
      showToast(
        `🛍️ Loaded ${addedUnits} shared item${addedUnits > 1 ? 's' : ''} (${skippedCount} unavailable skipped)`,
        'info'
      );
    } else {
      showToast(
        `🛍️ Loaded ${addedUnits} shared item${addedUnits > 1 ? 's' : ''} into your basket!`,
        'success'
      );
    }
  }, [allMenus, isLoggedIn, showToast, stores]);

  // Derived CMS configuration
  const adminUpiId = settings.upiId || 'gossaigaonbazar@apl';
  const appBrandName = settings.appBrandName || 'Chutki';
  const baseDeliveryCharge =
    settings.deliveryCharge !== undefined ? Number(settings.deliveryCharge) : 25;
  const freeDeliveryMinOrder =
    settings.freeDeliveryAbove !== undefined
      ? Number(settings.freeDeliveryAbove)
      : 299;
  const handlingFee =
    settings.handlingFee !== undefined ? Number(settings.handlingFee) : 0;
  const allowChutkiPlus = settings.allowChutkiPlus !== false;
  const plusPlanPrice =
    settings.plusPlanPrice !== undefined ? Number(settings.plusPlanPrice) : 99;
  const plusValidityDays =
    settings.plusValidityDays !== undefined
      ? Math.max(1, Number(settings.plusValidityDays))
      : 30;
  const allowCashback = settings.allowCashback !== false;
  const cashbackPercent =
    settings.cashbackPercent !== undefined ? Number(settings.cashbackPercent) : 5;
  const allowRiderTip = settings.allowRiderTip !== false;
  const riderTipOptions = useMemo(
    () =>
      Array.isArray(settings.riderTipOptions) && settings.riderTipOptions.length > 0
        ? settings.riderTipOptions
        : [10, 20, 30, 50],
    [settings.riderTipOptions]
  );
  const allowScheduledDelivery = settings.allowScheduledDelivery !== false;
  const customDeliverySlots = settings.customDeliverySlots;
  const showStockBadges = settings.showStockBadges !== false;
  const enforceStockLimits = settings.enforceStockLimits !== false;
  const allowFavoriteStores = settings.allowFavoriteStores !== false;
  const allowStoreQuickAdd = settings.allowStoreQuickAdd !== false;
  const allowRefundRequests = settings.allowRefundRequests !== false;
  const allowDeliveryQr = settings.allowDeliveryQr !== false;
  const nearbyRadiusKm =
    settings.nearbyRadiusKm !== undefined && Number(settings.nearbyRadiusKm) > 0
      ? Number(settings.nearbyRadiusKm)
      : DEFAULT_NEARBY_RADIUS_KM;
  const prioritizeNearbyStores = settings.prioritizeNearbyStores !== false;
  const activeCustomerLat =
    detectedLat !== null && Number.isFinite(detectedLat)
      ? detectedLat
      : typeof customerProfile?.lat === 'number' && Number.isFinite(customerProfile.lat)
        ? customerProfile.lat
        : null;
  const activeCustomerLng =
    detectedLng !== null && Number.isFinite(detectedLng)
      ? detectedLng
      : typeof customerProfile?.lng === 'number' && Number.isFinite(customerProfile.lng)
        ? customerProfile.lng
        : null;
  const isPlusActive = isChutkiPlusActive(customerProfile);
  const minOrderAmount =
    settings.minOrderAmount !== undefined ? Number(settings.minOrderAmount) : 0;

  const minCustomerDeposit =
    settings.minCustomerDeposit !== undefined
      ? Number(settings.minCustomerDeposit)
      : 50;
  const maxCustomerDeposit =
    settings.maxCustomerDeposit !== undefined
      ? Number(settings.maxCustomerDeposit)
      : 5000;
  const minCustomerWithdraw =
    settings.minCustomerWithdraw !== undefined
      ? Number(settings.minCustomerWithdraw)
      : 50;
  const maxCustomerWithdraw =
    settings.maxCustomerWithdraw !== undefined
      ? Number(settings.maxCustomerWithdraw)
      : 5000;

  const allowReferrals = settings.allowReferrals !== false;
  const referrerBonus =
    settings.referrerBonus !== undefined ? Number(settings.referrerBonus) : 25;
  const refereeBonus =
    settings.refereeBonus !== undefined ? Number(settings.refereeBonus) : 25;

  const cmsCouponCode = settings.activeCouponCode
    ? settings.activeCouponCode.toUpperCase()
    : 'GOSSAIGAON20';
  const cmsCouponDiscount = Number(settings.activeCouponDiscount || 20);
  const cmsCouponMinOrder = Number(
    settings.couponMinOrder !== undefined ? settings.couponMinOrder : 100
  );

  const allowCod = settings.allowCod !== false;
  const allowUpi = settings.allowUpi !== false;
  const allowWalletPayment = settings.allowWalletPayment !== false;
  const allowCoupons = settings.allowCoupons !== false;
  const allowVoiceSearch = settings.allowVoiceSearch !== false;
  const strictAntiScamShield = settings.strictAntiScamShield !== false;
  const codMaxOrderAmount =
    settings.codMaxOrderAmount !== undefined && Number(settings.codMaxOrderAmount) > 0
      ? Number(settings.codMaxOrderAmount)
      : 3000;
  const maxActiveOrdersPerUser =
    settings.maxActiveOrdersPerUser !== undefined && Number(settings.maxActiveOrdersPerUser) > 0
      ? Number(settings.maxActiveOrdersPerUser)
      : 5;
  const blockCodForFlaggedUsers = settings.blockCodForFlaggedUsers !== false;
  const spamAutoBlockThreshold =
    settings.spamAutoBlockThreshold !== undefined && Number(settings.spamAutoBlockThreshold) > 0
      ? Number(settings.spamAutoBlockThreshold)
      : 3;
  const actionCooldownMs =
    settings.actionCooldownMs !== undefined && Number(settings.actionCooldownMs) >= 0
      ? Number(settings.actionCooldownMs)
      : 15000;
  const maintenanceMode = settings.maintenanceMode === true;
  const maintenanceMessage =
    settings.maintenanceMessage ||
    'Chutki is currently closed for maintenance. Opening soon!';

  const categories = useMemo<CategoryDef[]>(() => {
    if (Array.isArray(settings.customCategories) && settings.customCategories.length > 0) {
      const list = settings.customCategories.filter((c) => c && c.active !== false);
      if (!list.some((c) => c.id === 'ALL_STORES')) {
        list.splice(1, 0, {
          id: 'ALL_STORES',
          name: 'All Store',
          icon: '🏪',
          keywords: [],
          active: true,
        });
      }
      if (!list.some((c) => c.id === 'FAVORITES')) {
        list.splice(2, 0, {
          id: 'FAVORITES',
          name: 'Favorites',
          icon: '❤️',
          keywords: [],
          active: true,
        });
      }
      return list;
    }
    return DEFAULT_CATEGORIES;
  }, [settings.customCategories]);

  useEffect(() => {
    if (!categories.some((c) => c.id === currentCategoryFilter)) {
      setCurrentCategoryFilter('ALL');
    }
  }, [categories, currentCategoryFilter]);

  // Apply CMS Theme CSS variables
  useEffect(() => {
    const root = document.documentElement;
    if (settings.themePrimaryColor) {
      root.style.setProperty('--brand-green', settings.themePrimaryColor);
      root.style.setProperty('--primary', settings.themePrimaryColor);
      root.style.setProperty('--success', settings.themePrimaryColor);
      root.style.setProperty(
        '--brand-green-dark',
        darkenHexColor(settings.themePrimaryColor)
      );
    } else {
      root.style.setProperty('--brand-green', '#0c831f');
      root.style.setProperty('--primary', '#0c831f');
      root.style.setProperty('--success', '#0c831f');
      root.style.setProperty('--brand-green-dark', '#075e14');
    }
    if (settings.themeAccentColor) {
      root.style.setProperty('--brand-yellow', settings.themeAccentColor);
    } else {
      root.style.setProperty('--brand-yellow', '#f8cb46');
    }
    if (settings.themeBgColor) {
      root.style.setProperty('--bg', settings.themeBgColor);
    } else {
      root.style.setProperty('--bg', '#f4f6fb');
    }
    if (settings.appBrandName) {
      document.title = `${settings.appBrandName} - Express Delivery`;
    } else {
      document.title = 'Chutki - 15-Minute Grocery Delivery';
    }
  }, [settings]);

  // Restore the Cloudflare customer session on app startup.
  useEffect(() => {
    let cancelled = false;
    void getCustomerSession()
      .then((user) => {
        if (!cancelled && user) {
          setCurrentUser({
            uid: user.id,
            email: user.email,
            emailVerified: true,
          } as User);
        }
      })
      .catch(() => {
        if (!cancelled) customerLogout();
      })
      .finally(() => {
        if (!cancelled) setAuthReady(true);
      });
    return () => { cancelled = true; };
  }, []);

  // Refs for diffing push notifications cleanly without duplicate triggers
  const orderSnapshotRef = useRef<Record<string, OrderSnapshotState> | null>(null);
  const ordersHydratedRef = useRef<boolean>(false);
  const prevUidForSnapshotRef = useRef<string | null>(null);
  const walletKeysRef = useRef<Set<string> | null>(null);
  const lastAnnouncementRef = useRef<string | null>(null);

  // Global public real-time RTDB listeners (syncs live stores, menus, settings)
  useEffect(() => {
    const unsubs: Array<() => void> = [];

    let settingsCancelled = false;
    void getCustomerPublicSettings().then(({ settings: publicSettings }) => {
      if (settingsCancelled) return;
      const s = (publicSettings || {}) as AdminSettings;
      setSettings((prev) => ({ ...DEFAULT_ADMIN_SETTINGS, ...prev, ...s }));
      const activeAnn = s.announcementActive && s.announcementText ? s.announcementText : '';
      if (lastAnnouncementRef.current !== null && activeAnn && activeAnn !== lastAnnouncementRef.current) {
        pushNotification({
          id: `promo_${Date.now()}`,
          title: '📢 Chutki Offer Alert',
          body: activeAnn,
          tag: 'gb-announcement',
          type: 'PROMO',
          targetTab: 'home',
          createdAt: Date.now(),
          read: false,
        }, true);
      }
      lastAnnouncementRef.current = activeAnn;
    }).catch((error) => {
      console.error('Cloudflare public settings load failed:', error);
    });

    // Customer catalog is served from the shared Cloudflare D1 database.
    // Do not read legacy Firebase restaurants/menus after the Cloudflare cutover.
    let catalogCancelled = false;
    void getCustomerCatalog()
      .then(({ stores: apiStores, products: apiProducts }) => {
        if (catalogCancelled) return;
        const nextStores: Record<string, Store> = {};
        for (const store of apiStores || []) {
          nextStores[String(store.id)] = {
            name: store.name || 'Grocery Store',
            cuisine: store.cuisine || '',
            imageUrl: store.image_url || '',
            approved: true,
            suspended: false,
            isOpen: Number(store.is_open) === 1,
            lat: store.latitude == null ? undefined : Number(store.latitude),
            lng: store.longitude == null ? undefined : Number(store.longitude),
          };
        }
        const nextMenus: Record<string, Record<string, Omit<MenuItem, 'itemId' | 'storeId'>>> = {};
        for (const product of apiProducts || []) {
          const storeId = String(product.store_id);
          const productId = String(product.id);
          if (!nextMenus[storeId]) nextMenus[storeId] = {};
          nextMenus[storeId][productId] = {
            name: product.name || 'Grocery Item',
            description: product.description || '',
            searchKeywords: '',
            category: product.category || 'Other',
            price: Number(product.price_paise || 0) / 100,
            mrp: Number(product.mrp_paise || 0) / 100,
            discountPercent: Number(product.discount_percent || 0),
            imageUrl: product.image_key || '',
            available: true,
            adminApproved: true,
            stockCount: Number(product.stock || 0),
            storeName: product.store_name || nextStores[storeId]?.name || '',
          };
        }
        setStores(nextStores);
        setAllMenus(nextMenus);
      })
      .catch((error) => {
        if (!catalogCancelled) {
          console.error('Cloudflare customer catalog failed:', error);
          showToast('Catalog load nahi hua. Internet/API connection check karo.', 'danger');
        }
      });

    unsubs.push(
      onValue(ref(db, 'deliveryPartners'), (snap) => {
        const val = snap.val() as Record<string, DeliveryPartner> | null;
        if (val && Object.keys(val).length > 0) {
          setDeliveryPartners(val);
        }
      })
    );

    return () => {
      catalogCancelled = true;
      settingsCancelled = true;
      unsubs.forEach((fn) => fn());
    };
  }, [pushNotification, showToast]);

  // Authenticated customer-specific real-time listeners
  useEffect(() => {
    if (!currentUser || needsEmailVerification) return;
    const uid = currentUser.uid;
    orderSnapshotRef.current = null;
    walletKeysRef.current = null;

    const unsubs: Array<() => void> = [];

    let customerDataCancelled = false;

    // Customer-owned records now load through authenticated Cloudflare APIs.
    void Promise.all([
      getCustomerProfile(),
      getCustomerWallet(),
      getCustomerOrders(),
      getCustomerFavorites(),
      getCustomerFeedbacks(),
      getCustomerSavedStores(),
      getCustomerAccountDeletion(),
    ]).then(([profileResult, walletResult, ordersResult, favoritesResult, feedbackResult, savedStoresResult, deletionResult]) => {
      if (customerDataCancelled) return;

      const user = profileResult.user;
      const profile = profileResult.profile;
      const favoriteStores: Record<string, boolean> = {};
      for (const saved of savedStoresResult.stores || []) {
        const storeId = String(saved.store_id || '');
        if (storeId) favoriteStores[storeId] = true;
      }
      const favorites: Record<string, boolean> = {};
      for (const favorite of favoritesResult.favorites || []) {
        const storeId = String(favorite.store_id || '');
        const productId = String(favorite.product_id || '');
        if (storeId && productId) favorites[`${storeId}___${productId}`] = true;
      }
      const latitude = profile?.latitude == null ? null : Number(profile.latitude);
      const longitude = profile?.longitude == null ? null : Number(profile.longitude);
      const data: CustomerProfile = {
        name: user?.name || '',
        email: user?.email || '',
        phone: user?.phone || '',
        address: profile?.address || '',
        locationLink: profile?.location_link || '',
        referralCode: profile?.referral_code || '',
        referredBy: profile?.referred_by || '',
        lat: latitude,
        lng: longitude,
        walletBalance: Number(walletResult.balance_paise || 0) / 100,
        favorites,
        favoriteStores,
        deleteScheduledAt: deletionResult.request?.requested_at ? Date.parse(deletionResult.request.requested_at) : null,
        deleteAutoPurgeDays: deletionResult.request?.cancelled_at ? null : 30,
      };
      setCustomerProfile(data);
      if (latitude !== null && longitude !== null) {
        setDetectedLat(latitude);
        setDetectedLng(longitude);
        setDetectedLocationLink(data.locationLink || '');
      }

      const txMap: Record<string, WalletTransaction> = {};
      for (const tx of walletResult.transactions || []) {
        const id = String(tx.id || crypto.randomUUID());
        txMap[id] = {
          type: String(tx.type || 'CREDIT').toUpperCase() === 'DEBIT' ? 'DEBIT' : 'CREDIT',
          amount: Number(tx.amount_paise || 0) / 100,
          note: String(tx.note || ''),
          createdAt: tx.created_at ? Date.parse(String(tx.created_at)) : Date.now(),
        };
      }
      setWalletTransactions(txMap);
      const keys = new Set(Object.keys(txMap));
      if (walletKeysRef.current !== null) {
        detectWalletNotificationEvents(walletKeysRef.current, txMap).forEach((n) => pushNotification(n, true));
      }
      walletKeysRef.current = keys;

      const mine: Record<string, Omit<OrderRecord, 'orderId'>> = {};
      for (const raw of ordersResult.orders || []) {
        const orderId = String(raw.id || '');
        if (!orderId) continue;
        const storeId = String(raw.store_id || '');
        const storeName = String(raw.store_name || stores[storeId]?.name || 'Grocery Store');
        const createdAt = raw.created_at ? Date.parse(String(raw.created_at)) : Date.now();
        const items = Array.isArray(raw.items) ? raw.items.map((item: Record<string, unknown>) => ({
          itemId: String(item.product_id || ''),
          name: String(item.product_name || 'Grocery Item'),
          price: Number(item.unit_price_paise || 0) / 100,
          qty: Number(item.quantity || 0),
          imageUrl: '',
          storeId,
          storeName,
        })) : [];
        mine[orderId] = {
          customerUid: uid,
          restaurantId: storeId,
          batchGroupId: String(raw.batch_group_id || raw.checkout_request_id || orderId),
          deliveryOtp: String(raw.delivery_otp || ''),
          deliveryUid: raw.rider_id ? String(raw.rider_id) : null,
          items,
          subtotalAmount: Number(raw.subtotal_paise || 0) / 100,
          deliveryCharge: Number(raw.delivery_fee_paise || 0) / 100,
          totalAmount: Number(raw.total_paise || 0) / 100,
          address: data.address,
          phone: data.phone,
          customerLat: raw.delivery_latitude == null ? latitude : Number(raw.delivery_latitude),
          customerLng: raw.delivery_longitude == null ? longitude : Number(raw.delivery_longitude),
          locationLink: data.locationLink || '',
          status: String(raw.status || 'PENDING').toUpperCase(),
          paymentMode: String(raw.payment_method || 'COD').toUpperCase(),
          paymentStatus: String(raw.payment_status || 'PENDING').toUpperCase(),
          transactionId: String(raw.transaction_id || raw.payment_reference || ''),
          placedAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
          createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
          updatedAt: raw.updated_at ? Date.parse(String(raw.updated_at)) : Date.now(),
        };
      }
      ordersHydratedRef.current = true;
      const { retainedOrders } = prune30DayExpiredOrders(mine);
      setCachedOrders(retainedOrders);

      const feedbackMap: Record<string, FeedbackItem> = {};
      for (const feedback of feedbackResult.feedback || []) {
        const id = String(feedback.id || '');
        if (!id) continue;
        feedbackMap[id] = {
          id,
          uid,
          role: 'customer',
          subject: String(feedback.subject || ''),
          message: String(feedback.message || ''),
          status: String(feedback.status || 'OPEN'),
          adminReply: String(feedback.admin_reply || ''),
          createdAt: feedback.created_at ? Date.parse(String(feedback.created_at)) : Date.now(),
        };
      }
      setMyFeedbacks(feedbackMap);
    }).catch((error) => {
      if (!customerDataCancelled) {
        console.error('Cloudflare customer data load failed:', error);
        showToast('Account data load nahi hua. Please refresh or sign in again.', 'danger');
        ordersHydratedRef.current = true;
        setCachedOrders({});
      }
    });

    return () => {
      customerDataCancelled = true;
      ordersHydratedRef.current = false;
      unsubs.forEach((fn) => fn());
    };

    return () => {
      ordersHydratedRef.current = false;
      unsubs.forEach((fn) => fn());
    };
  }, [currentUser, needsEmailVerification, pushNotification, showToast, stores]);

  const navStateRef = useRef({
    isInboxOpen,
    refundOrderTarget,
    tipRiderGroupKey,
    isFeedbackOpen,
    isDepositOpen,
    isWithdrawOpen,
    cancelGroupKey,
    isCheckoutOpen,
    detailItemRef,
    menuStoreId,
    activeTab,
  });
  navStateRef.current = {
    isInboxOpen,
    refundOrderTarget,
    tipRiderGroupKey,
    isFeedbackOpen,
    isDepositOpen,
    isWithdrawOpen,
    cancelGroupKey,
    isCheckoutOpen,
    detailItemRef,
    menuStoreId,
    activeTab,
  };

  // Hardware back button / popstate handling (mount-only listener so history entries stay intact)
  useEffect(() => {
    if (!window.history.state) {
      window.history.replaceState({ screen: 'home' }, '');
    }
    const handlePopState = () => {
      const s = navStateRef.current;
      if (s.isInboxOpen) {
        setIsInboxOpen(false);
        return;
      }
      if (s.refundOrderTarget) {
        setRefundOrderTarget(null);
        return;
      }
      if (s.tipRiderGroupKey) {
        setTipRiderGroupKey(null);
        return;
      }
      if (s.isFeedbackOpen) {
        setIsFeedbackOpen(false);
        return;
      }
      if (s.isDepositOpen) {
        setIsDepositOpen(false);
        return;
      }
      if (s.isWithdrawOpen) {
        setIsWithdrawOpen(false);
        return;
      }
      if (s.cancelGroupKey) {
        setCancelGroupKey(null);
        return;
      }
      if (s.isCheckoutOpen) {
        setIsCheckoutOpen(false);
        return;
      }
      if (s.detailItemRef) {
        setDetailItemRef(null);
        return;
      }
      if (s.menuStoreId) {
        setMenuStoreId(null);
        return;
      }
      if (s.activeTab !== 'home') {
        switchNav('home', false);
        return;
      }
      const now = Date.now();
      if (now - lastBackPressRef.current < 2000) {
        window.history.back();
      } else {
        lastBackPressRef.current = now;
        showToast('Press BACK again to exit', 'info');
        window.history.pushState({ screen: 'home' }, '');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [showToast, switchNav]);

  // Memoized products & stores lists (prioritizing <= nearbyRadiusKm stores & search hits first)
  const filteredProducts = useMemo<MenuItem[]>(() => {
    const query = searchQuery.toLowerCase().trim();
    const list: MenuItem[] = [];
    Object.entries(allMenus).forEach(([storeId, storeItems]) => {
      const store = stores[storeId];
      if (
        store &&
        store.approved === true &&
        store.suspended !== true &&
        store.isOpen !== false
      ) {
        Object.entries(storeItems || {}).forEach(([itemId, item]) => {
          if (item.available !== false && item.adminApproved === true) {
            list.push({ ...item, itemId, storeId, storeName: store.name });
          }
        });
      }
    });

    const filtered = list.filter((item) => {
      if (
        currentCategoryFilter !== 'ALL' &&
        currentCategoryFilter !== 'ALL_STORES' &&
        !doesItemMatchCategory(
          item,
          currentCategoryFilter,
          categories,
          customerProfile?.favorites
        )
      ) {
        return false;
      }
      if (query && !matchesKeywordSearch(item, item.storeName || '', query)) {
        return false;
      }
      return true;
    });

    return sortProductsByProximity(filtered, stores, activeCustomerLat, activeCustomerLng, {
      radiusKm: nearbyRadiusKm,
      prioritizeNearby: prioritizeNearbyStores,
      searchQuery: query,
    });
  }, [
    activeCustomerLat,
    activeCustomerLng,
    allMenus,
    categories,
    currentCategoryFilter,
    customerProfile?.favorites,
    nearbyRadiusKm,
    prioritizeNearbyStores,
    searchQuery,
    stores,
  ]);

  const approvedStores = useMemo(() => {
    const query = searchQuery.toLowerCase().trim();
    const matching = Object.entries(stores).filter(([storeId, s]) => {
      if (s.approved !== true || s.suspended === true) return false;
      if (!query) return true;
      const storeMetaMatches =
        (s.name || '').toLowerCase().includes(query) ||
        (s.cuisine || '').toLowerCase().includes(query) ||
        (s.category || '').toLowerCase().includes(query);
      if (storeMetaMatches) return true;
      return Object.values(allMenus[storeId] || {}).some(
        (item) =>
          item &&
          item.available !== false &&
          item.adminApproved === true &&
          matchesKeywordSearch(item, s.name || '', query)
      );
    });
    return sortStoresByProximity(matching, activeCustomerLat, activeCustomerLng, {
      radiusKm: nearbyRadiusKm,
      prioritizeNearby: prioritizeNearbyStores,
    });
  }, [
    activeCustomerLat,
    activeCustomerLng,
    allMenus,
    nearbyRadiusKm,
    prioritizeNearbyStores,
    searchQuery,
    stores,
  ]);

  const [observedStatusTimestamps, setObservedStatusTimestamps] = useState<
    Record<string, Record<string, number>>
  >(loadSavedTimelineTimestamps);

  const groupedOrders = useMemo(
    () => groupCustomerOrders(cachedOrders),
    [cachedOrders]
  );

  // Unified real-time order-status push watcher & timeline timestamp recorder
  useEffect(() => {
    if (!activeUid) {
      orderSnapshotRef.current = null;
      prevUidForSnapshotRef.current = null;
      return;
    }
    if (!ordersHydratedRef.current) return;

    const now = Date.now();
    setObservedStatusTimestamps((prev) => {
      let changed = false;
      const next = { ...prev };
      groupedOrders.forEach((grp) => {
        const derived = deriveGroupOrderStatus(grp);
        const curStatus = normalizeOrderStatus(derived.status);
        const existingMap = { ...(next[grp.groupKey] || {}) };
        let grpChanged = false;

        if (grp.statusTimestamps) {
          Object.entries(grp.statusTimestamps).forEach(([k, v]) => {
            if (Number.isFinite(v) && v > 0 && !existingMap[k]) {
              existingMap[k] = v;
              grpChanged = true;
            }
          });
        }
        if (!existingMap.PLACED && (grp.placedAt || grp.createdAt)) {
          existingMap.PLACED = Number(grp.placedAt || grp.createdAt);
          grpChanged = true;
        }
        if (!existingMap[curStatus]) {
          existingMap[curStatus] = now;
          grpChanged = true;
        }

        if (grpChanged) {
          next[grp.groupKey] = existingMap;
          changed = true;
        }
      });
      if (changed) {
        try {
          localStorage.setItem(TIMELINE_TS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore storage quota
        }
      }
      return changed ? next : prev;
    });

    if (
      orderSnapshotRef.current === null ||
      prevUidForSnapshotRef.current !== activeUid
    ) {
      orderSnapshotRef.current = buildOrderSnapshotMap(groupedOrders);
      prevUidForSnapshotRef.current = activeUid;
      return;
    }

    const alerts = detectOrderNotificationEvents(
      orderSnapshotRef.current,
      groupedOrders
    );
    if (alerts.length > 0) {
      triggerHaptic('notification');
      alerts.forEach((n) => pushNotification(n, true));
    }
    orderSnapshotRef.current = buildOrderSnapshotMap(groupedOrders);
  }, [activeUid, groupedOrders, pushNotification]);

  // Cart actions
  const getItemQuantityInCart = useCallback(
    (itemId: string, storeId: string) => {
      const found = cartItems.find(
        (i) =>
          String(i.itemId) === String(itemId) &&
          (!storeId || String(i.storeId) === String(storeId))
      );
      return found ? found.qty : 0;
    },
    [cartItems]
  );

  const updateCartQtySafe = useCallback(
    (
      itemId: string,
      storeId: string,
      change: number,
      e?: React.MouseEvent
    ): boolean => {
      if (e) e.stopPropagation();
      const storeData = stores[storeId];
      if (
        change > 0 &&
        (!storeData ||
          storeData.approved !== true ||
          storeData.suspended === true ||
          storeData.isOpen === false)
      ) {
        triggerHaptic('error');
        showToast(
          '🔴 Yeh store abhi offline/closed hai. Order nahi le raha!',
          'danger'
        );
        return false;
      }
      const itemData = allMenus[storeId]?.[itemId];
      if (
        change > 0 &&
        (!itemData || itemData.available === false || itemData.adminApproved !== true)
      ) {
        triggerHaptic('error');
        showToast('Yeh product abhi sale ke liye available nahi hai.', 'danger');
        return false;
      }

      if (change > 0) {
        const stockInfo = getProductStockInfo(itemData);
        if (enforceStockLimits && stockInfo.isOutOfStock) {
          triggerHaptic('error');
          showToast(`⚠️ "${itemData?.name || 'Product'}" abhi Out of Stock hai!`, 'danger');
          return false;
        }
        const curQty =
          cartItemsRef.current.find(
            (i) =>
              String(i.itemId) === String(itemId) &&
              String(i.storeId) === String(storeId)
          )?.qty || 0;
        if (
          enforceStockLimits &&
          stockInfo.count !== null &&
          curQty + change > stockInfo.count
        ) {
          triggerHaptic('error');
          showToast(
            `Only ${stockInfo.count} unit${stockInfo.count > 1 ? 's' : ''} left in stock for ${itemData?.name || 'this item'}!`,
            'danger'
          );
          return false;
        }
        triggerHaptic('cartAdd');
      } else if (change < 0) {
        triggerHaptic('cartRemove');
      }

      setCartItems((prev) => {
        const next = [...prev];
        const idx = next.findIndex(
          (i) =>
            String(i.itemId) === String(itemId) &&
            String(i.storeId) === String(storeId)
        );
        if (idx > -1) {
          const updatedQty = next[idx].qty + change;
          if (updatedQty <= 0) next.splice(idx, 1);
          else next[idx] = { ...next[idx], qty: updatedQty };
        } else if (change > 0 && itemData) {
          next.push({
            itemId: String(itemId),
            name: itemData.name || 'Grocery Item',
            price: Number(itemData.price || 0),
            qty: 1,
            imageUrl: itemData.imageUrl || '',
            storeId: String(storeId || ''),
            storeName: storeData?.name || 'Grocery Store',
          });
        }
        return next;
      });
      return true;
    },
    [allMenus, enforceStockLimits, showToast, stores]
  );

  const handleQuickAddStorePopular = useCallback(
    (storeId: string, item: MenuItem, e: React.MouseEvent) => {
      const added = updateCartQtySafe(item.itemId, storeId, 1, e);
      if (!added) return;
      const storeName = stores[storeId]?.name || item.storeName || 'store';
      showToast(
        `⚡ Added ${item.name} (₹${Number(item.price || 0).toFixed(0)}) from ${storeName}`,
        'success'
      );
    },
    [showToast, stores, updateCartQtySafe]
  );

  const handleReorderPastOrder = useCallback(
    (order: OrderRecord) => {
      const { nextCart, addedUnits, skippedCount } = mergePastOrderIntoCart(
        cartItems,
        order,
        stores,
        allMenus
      );

      if (addedUnits === 0) {
        triggerHaptic('error');
        showToast(
          'Sorry, items from this past order are currently unavailable.',
          'danger'
        );
        return;
      }

      triggerHaptic('cartAdd');
      setCartItems(nextCart);
      setIsCheckoutOpen(true);
      window.history.pushState({ modal: 'checkout' }, '');
      if (skippedCount > 0) {
        showToast(
          `🛒 Added ${addedUnits} item${addedUnits > 1 ? 's' : ''} (${skippedCount} unavailable skipped)`,
          'info'
        );
      } else {
        showToast(
          `🛒 Added ${addedUnits} item${addedUnits > 1 ? 's' : ''} to cart!`,
          'success'
        );
      }
    },
    [allMenus, cartItems, showToast, stores]
  );

  const toggleFavoriteItem = useCallback(
    async (storeId: string, itemId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (!activeUid) return;
      const key = `${storeId}___${itemId}`;
      const currentlyFav = Boolean(customerProfile?.favorites?.[key]);
      triggerHaptic(currentlyFav ? 'tap' : 'favorite');
      try {
        if (currentlyFav) await removeCustomerFavorite(itemId);
        else await addCustomerFavorite(itemId);
        setCustomerProfile((prev) => {
          const favorites = { ...(prev?.favorites || {}) };
          if (currentlyFav) delete favorites[key];
          else favorites[key] = true;
          return { ...(prev || {}), favorites };
        });
        showToast(currentlyFav ? 'Removed from Favorites' : '❤️ Added to Favorites!', 'info');
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Could not update favorites. Try again.', 'danger');
      }
    },
    [activeUid, customerProfile?.favorites, showToast]
  );

  const toggleFavoriteStore = useCallback(
    async (storeId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (!activeUid || !storeId) return;
      const currentlyFav = Boolean(customerProfile?.favoriteStores?.[storeId]);
      const storeName = stores[storeId]?.name || 'Store';
      triggerHaptic(currentlyFav ? 'tap' : 'favorite');
      try {
        if (currentlyFav) await removeCustomerSavedStore(storeId);
        else await addCustomerSavedStore(storeId);
        setCustomerProfile((prev) => {
          const favoriteStores = { ...(prev?.favoriteStores || {}) };
          if (currentlyFav) delete favoriteStores[storeId];
          else favoriteStores[storeId] = true;
          return { ...(prev || {}), favoriteStores };
        });
        showToast(currentlyFav ? `Removed ${storeName} from Saved Stores` : `❤️ ${storeName} saved to Favourite Stores!`, 'info');
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Could not update saved stores. Try again.', 'danger');
      }
    },
    [activeUid, customerProfile?.favoriteStores, showToast, stores]
  );

  const handleActivateChutkiPlus = useCallback(async () => {
    if (!activeUid || isActivatingPlus) return;
    if (!allowChutkiPlus) {
      showToast('Chutki Plus plan is currently paused by Admin.', 'info');
      return;
    }
    if (isPlusActive) {
      showToast('👑 Your Chutki Plus membership is already active!', 'info');
      return;
    }
    const curBal = Number(customerProfile?.walletBalance || 0);
    if (curBal < plusPlanPrice) {
      triggerHaptic('error');
      showToast(
        `Add ₹${Math.ceil(plusPlanPrice - curBal)} more to Wallet to activate Chutki Plus (₹${plusPlanPrice})!`,
        'danger'
      );
      switchNav('wallet');
      setIsDepositOpen(true);
      return;
    }

    setIsActivatingPlus(true);
    try {
      const activeUntil = Date.now() + plusValidityDays * 24 * 60 * 60 * 1000;
      const txResult = await runTransaction(
        ref(db, `customers/${activeUid}/walletBalance`),
        (bal) => {
          const cur = Number(bal || 0);
          if (cur < plusPlanPrice) return;
          return Number((cur - plusPlanPrice).toFixed(2));
        }
      );
      if (!txResult.committed) {
        triggerHaptic('error');
        showToast('Insufficient Wallet balance for Chutki Plus!', 'danger');
        return;
      }
      await update(ref(db, `customers/${activeUid}`), {
        plusActiveUntil: activeUntil,
        updatedAt: Date.now(),
      });
      await push(ref(db, `walletTransactions/${activeUid}`), {
        type: 'DEBIT',
        amount: plusPlanPrice,
        note: `👑 Chutki Plus ${plusValidityDays}-Day Free Delivery Pass`,
        createdAt: Date.now(),
      });
      triggerHaptic('success');
      showToast(
        `👑 Chutki Plus Activated for ${plusValidityDays} days! Enjoy FREE delivery.`,
        'success'
      );
    } catch (err) {
      triggerHaptic('error');
      showToast(
        err instanceof Error ? err.message : 'Could not activate Chutki Plus. Try again.',
        'danger'
      );
    } finally {
      setIsActivatingPlus(false);
    }
  }, [
    activeUid,
    allowChutkiPlus,
    customerProfile?.walletBalance,
    isActivatingPlus,
    isPlusActive,
    plusPlanPrice,
    plusValidityDays,
    showToast,
    switchNav,
  ]);

  // Voice search
  const startVoiceSearch = () => {
    const win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        onresult: (ev: { results: Array<Array<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        onresult: (ev: { results: Array<Array<{ transcript: string }>> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
      };
    };
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SR) {
      showToast('Voice search supported on Chrome/Android.', 'info');
      return;
    }
    const rec = new SR();
    rec.lang = 'en-IN';
    setIsVoiceListening(true);
    rec.onresult = (ev) => {
      setSearchQuery(sanitizeText(ev.results[0][0].transcript));
      setIsVoiceListening(false);
    };
    rec.onerror = () => setIsVoiceListening(false);
    rec.onend = () => setIsVoiceListening(false);
    rec.start();
  };

  // Real-time GPS listener for continuous 5km store/product sorting on Home & Search
  const applyRealtimeGpsCoords = useCallback(
    (rawLat: number, rawLng: number) => {
      if (!Number.isFinite(rawLat) || !Number.isFinite(rawLng)) return;
      const lat = Number(rawLat.toFixed(6));
      const lng = Number(rawLng.toFixed(6));
      const link = `https://www.google.com/maps?q=${lat},${lng}`;
      setDetectedLat((prev) =>
        prev !== null && Math.abs(prev - lat) < 0.00025 ? prev : lat
      );
      setDetectedLng((prev) =>
        prev !== null && Math.abs(prev - lng) < 0.00025 ? prev : lng
      );
      setDetectedLocationLink(link);
    },
    []
  );

  useEffect(() => {
    if (!prioritizeNearbyStores) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;

    let watchId: number | null = null;
    let cancelled = false;
    let permStatus: PermissionStatus | null = null;

    const startWatch = () => {
      if (cancelled || watchId !== null) return;
      setIsLiveGpsTracking(true);
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (cancelled) return;
          applyRealtimeGpsCoords(pos.coords.latitude, pos.coords.longitude);
        },
        () => {
          if (!cancelled) setIsLiveGpsTracking(false);
        },
        { enableHighAccuracy: true, maximumAge: 15000, timeout: 12000 }
      );
    };

    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions
        .query({ name: 'geolocation' })
        .then((status) => {
          if (cancelled) return;
          permStatus = status;
          if (status.state === 'granted') {
            startWatch();
          }
          status.onchange = () => {
            if (status.state === 'granted') {
              startWatch();
            } else if (watchId !== null) {
              navigator.geolocation.clearWatch(watchId);
              watchId = null;
              setIsLiveGpsTracking(false);
            }
          };
        })
        .catch(() => {
          // Ignore environments without Permissions API support
        });
    }

    return () => {
      cancelled = true;
      if (permStatus) permStatus.onchange = null;
      if (watchId !== null) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, [applyRealtimeGpsCoords, isLoggedIn, prioritizeNearbyStores]);

  // GPS handlers
  const handleHomeGpsDetect = () => {
    if (!navigator.geolocation) {
      showToast('GPS unavailable on this device.', 'danger');
      return;
    }
    setIsDetectingHomeGps(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        applyRealtimeGpsCoords(pos.coords.latitude, pos.coords.longitude);
        setIsLiveGpsTracking(true);
        setIsDetectingHomeGps(false);
        triggerHaptic('success');
        showToast(
          `📍 Live GPS updated — stores within ${nearbyRadiusKm} km sorted first!`,
          'success'
        );
      },
      (err) => {
        setIsDetectingHomeGps(false);
        showToast('GPS Error: ' + err.message, 'danger');
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 }
    );
  };

  const handleCheckoutGps = () => {
    if (!navigator.geolocation) {
      showToast('GPS unavailable.', 'danger');
      return;
    }
    setIsFetchingCheckoutGps(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        const link = `https://www.google.com/maps?q=${lat},${lng}`;
        setDetectedLat(lat);
        setDetectedLng(lng);
        setDetectedLocationLink(link);
        try {
          const resp = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&addressdetails=1`
          );
          const data = (await resp.json()) as {
            address?: {
              house_number?: string;
              road?: string;
              suburb?: string;
              village?: string;
              town?: string;
              city?: string;
            };
          };
          if (data?.address) {
            const addr = data.address;
            const area = addr.village || addr.town || addr.city || 'Gossaigaon';
            const built =
              [addr.house_number, addr.road || addr.suburb, area]
                .filter(Boolean)
                .join(', ') || 'Gossaigaon';
            setCustomerProfile((prev) => ({
              ...(prev || {}),
              lat,
              lng,
              locationLink: link,
              address: built,
            }));
          } else {
            setCustomerProfile((prev) => ({ ...(prev || {}), lat, lng, locationLink: link }));
          }
        } catch {
          setCustomerProfile((prev) => ({ ...(prev || {}), lat, lng, locationLink: link }));
        } finally {
          setIsFetchingCheckoutGps(false);
        }
        showToast('📍 Doorstep GPS Fixed!', 'success');
      },
      (err) => {
        setIsFetchingCheckoutGps(false);
        showToast('GPS Error: ' + err.message, 'danger');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  };

  const handleProfileGps = () => {
    if (!navigator.geolocation) {
      showToast('GPS unavailable.', 'danger');
      return;
    }
    setIsDetectingProfileGps(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        const link = `https://www.google.com/maps?q=${lat},${lng}`;
        setDetectedLat(lat);
        setDetectedLng(lng);
        setDetectedLocationLink(link);
        let newAddress = customerProfile?.address || 'Gossaigaon';
        try {
          const resp = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&addressdetails=1`
          );
          const data = (await resp.json()) as {
            address?: {
              road?: string;
              town?: string;
              city?: string;
              village?: string;
            };
          };
          if (data?.address) {
            const town =
              data.address.town ||
              data.address.city ||
              data.address.village ||
              'Gossaigaon';
            newAddress = `${data.address.road ? data.address.road + ', ' : ''}${town}`;
          }
          setCustomerProfile((prev) => ({
            ...(prev || {}),
            lat,
            lng,
            locationLink: link,
            address: newAddress,
          }));
          if (currentUser) {
            await update(ref(db, `customers/${currentUser.uid}`), {
              lat,
              lng,
              locationLink: link,
              address: newAddress,
              updatedAt: Date.now(),
            });
          }
          showToast('📍 Exact Profile GPS Saved!', 'success');
        } catch {
          setCustomerProfile((prev) => ({
            ...(prev || {}),
            lat,
            lng,
            locationLink: link,
            address: newAddress,
          }));
          showToast('📍 GPS Coordinates Pinned!', 'success');
        } finally {
          setIsDetectingProfileGps(false);
        }
      },
      (err) => {
        setIsDetectingProfileGps(false);
        showToast('GPS Error: ' + err.message, 'danger');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  };

  // Profile Save
  const handleSaveProfile = async (nameRaw: string, phoneRaw: string, addressRaw: string) => {
    const name = sanitizeInputBounded(nameRaw, 80);
    const phone = phoneRaw.replace(/\D/g, '').slice(0, 10);
    const address = sanitizeInputBounded(addressRaw, 220);
    if (name.length < 2) {
      showToast('Enter your full name!', 'danger');
      return;
    }
    if (!isValidIndianMobile(phone)) {
      showToast('Enter valid 10-digit mobile number!', 'danger');
      return;
    }
    if (address.length < 5) {
      showToast('Enter complete delivery address!', 'danger');
      return;
    }
    if (!activeUid) return;
    try {
      await updateCustomerProfile({
        name,
        phone,
        address,
        location_link: detectedLocationLink || customerProfile?.locationLink || '',
        latitude: detectedLat ?? customerProfile?.lat ?? null,
        longitude: detectedLng ?? customerProfile?.lng ?? null,
      });
      setCustomerProfile((prev) => ({
        ...(prev || {}),
        name,
        phone,
        address,
        lat: detectedLat ?? prev?.lat ?? null,
        lng: detectedLng ?? prev?.lng ?? null,
        locationLink: detectedLocationLink || prev?.locationLink || '',
      }));
      showToast('Profile saved!', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not save profile. Please retry.', 'danger');
    }
  };

  // Place Order — all money, stock and order writes are committed by Cloudflare D1.
  const handlePlaceOrder = async (payload: {
    address: string;
    phone: string;
    paymentMode: 'COD' | 'UPI' | 'WALLET';
    utr: string;
    screenshotData: string;
    appliedDiscount: number;
    appliedCouponCode: string;
    riderTip: number;
    deliverySlot: string;
  }) => {
    if (isPlacingOrder || !activeUid) return;
    if (maintenanceMode) {
      triggerHaptic('error');
      showToast(`🚧 ${maintenanceMessage}`, 'danger');
      return;
    }
    if (!cartItems.length) {
      setIsCheckoutOpen(false);
      showToast('Cart is empty!', 'danger');
      return;
    }
    const { safeCart, tamperedCount, removedCount } = reconcileCartWithCatalog(cartItems, stores, allMenus);
    if (tamperedCount || removedCount) {
      setCartItems(safeCart);
      showToast('Product price/availability changed. Cart review karke dobara checkout karein.', 'danger');
      return;
    }
    const address = sanitizeInputBounded(payload.address, 220);
    const phone = payload.phone.replace(/\D/g, '').slice(-10);
    const utr = payload.utr.replace(/\D/g, '').slice(0, 12);
    if (address.length < 6) {
      showToast('Poora delivery address enter karein!', 'danger');
      return;
    }
    if (!isValidIndianMobile(phone)) {
      showToast('Valid 10-digit mobile number enter karein!', 'danger');
      return;
    }
    if (payload.paymentMode === 'UPI') {
      const utrCheck = validateUpiUtr(utr, collectKnownUtrs(cachedOrders, localUsedUtrs));
      if (!utrCheck.valid) {
        showToast(utrCheck.reason || 'Enter a valid 12-digit UPI UTR.', 'danger');
        return;
      }
    }

    const batches: Record<string, { subtotal: number; items: CartItem[] }> = {};
    let subtotal = 0;
    for (const item of safeCart) {
      if (!batches[item.storeId]) batches[item.storeId] = { subtotal: 0, items: [] };
      batches[item.storeId].items.push(item);
      batches[item.storeId].subtotal += item.price * item.qty;
      subtotal += item.price * item.qty;
    }
    for (const [storeId, batch] of Object.entries(batches)) {
      const store = stores[storeId];
      if (!store || store.approved !== true || store.suspended === true || store.isOpen === false) {
        showToast(`"${store?.name || 'Store'}" is not currently open.`, 'danger');
        return;
      }
      for (const item of batch.items) {
        const product = allMenus[storeId]?.[item.itemId];
        const stock = product ? getProductStockInfo(product) : null;
        if (!product || product.available === false || product.adminApproved !== true ||
            (enforceStockLimits && stock?.isOutOfStock) ||
            (enforceStockLimits && stock?.count !== null && stock?.count !== undefined && item.qty > stock.count)) {
          showToast(`"${item.name}" is no longer available in the requested quantity.`, 'danger');
          return;
        }
      }
    }

    let storeDiscount = 0;
    for (const [storeId, batch] of Object.entries(batches)) {
      const store = stores[storeId];
      const pct = Number(store?.storeDiscountPercent || 0);
      const min = Number(store?.storeDiscountMinOrder || 0);
      if (pct > 0 && batch.subtotal >= min) storeDiscount += Math.round(batch.subtotal * pct / 100);
    }
    const freeDelivery = subtotal >= freeDeliveryMinOrder;
    const deliveryFee = freeDelivery ? 0 : Math.max(0, baseDeliveryCharge);
    const handling = Math.max(0, handlingFee);
    const tip = allowRiderTip ? Math.max(0, Math.min(500, Math.round(Number(payload.riderTip || 0)))) : 0;
    const couponCode = (cmsCouponCode || 'GOSSAIGAON20').trim().toUpperCase();
    const couponDiscount = allowCoupons &&
      Number(payload.appliedDiscount || 0) > 0 &&
      (payload.appliedCouponCode || '').trim().toUpperCase() === couponCode &&
      subtotal >= (cmsCouponMinOrder || 100)
        ? Math.max(0, cmsCouponDiscount || 20) : 0;
    const expectedTotal = Math.max(1, subtotal + deliveryFee + handling + tip - storeDiscount - couponDiscount);
    const expectedPaise = Math.round(expectedTotal * 100);

    if (minOrderAmount > 0 && subtotal < minOrderAmount) {
      showToast(`Minimum order ₹${minOrderAmount} hai!`, 'danger');
      return;
    }
    const disabled =
      (payload.paymentMode === 'COD' && !allowCod) ||
      (payload.paymentMode === 'UPI' && !allowUpi) ||
      (payload.paymentMode === 'WALLET' && !allowWalletPayment);
    if (disabled) {
      showToast(`${payload.paymentMode} payment is disabled by Admin.`, 'danger');
      return;
    }
    if (payload.paymentMode === 'WALLET' && Number(customerProfile?.walletBalance || 0) < expectedTotal) {
      showToast(`Insufficient Wallet balance (Need ₹${expectedTotal.toFixed(2)}).`, 'danger');
      return;
    }
    const fraud = evaluateOrderFraudShield({
      orders: cachedOrders,
      totalAmount: expectedTotal,
      paymentMode: payload.paymentMode,
      customerBlocked: customerProfile?.blocked === true,
      spamScore: customerProfile?.spamScore,
      strictAntiScamShield,
      codMaxOrderAmount,
      maxActiveOrdersPerUser,
      blockCodForFlaggedUsers,
      spamAutoBlockThreshold,
    });
    if (fraud.block && fraud.reason) {
      showToast(fraud.reason, 'danger');
      return;
    }
    const spam = evaluateSpamRisk(cachedOrders, expectedTotal, payload.paymentMode);
    if (spam.block && spam.reason) {
      showToast(spam.reason, 'danger');
      return;
    }

    setIsPlacingOrder(true);
    if (!checkoutIdempotencyRef.current) checkoutIdempotencyRef.current = crypto.randomUUID();
    try {
      const result = await createCustomerOrder({
        idempotency_key: checkoutIdempotencyRef.current,
        payment_method: payload.paymentMode,
        expected_total_paise: expectedPaise,
        address,
        phone,
        delivery_latitude: detectedLat ?? customerProfile?.lat ?? null,
        delivery_longitude: detectedLng ?? customerProfile?.lng ?? null,
        location_link: detectedLocationLink || customerProfile?.locationLink || '',
        delivery_slot: allowScheduledDelivery ? payload.deliverySlot || 'EXPRESS_15' : 'EXPRESS_15',
        rider_tip: tip,
        coupon_code: couponDiscount > 0 ? couponCode : '',
        utr: payload.paymentMode === 'UPI' ? utr : '',
        items: safeCart.map(item => ({
          store_id: item.storeId,
          product_id: item.itemId,
          quantity: item.qty,
        })),
      });

      checkoutIdempotencyRef.current = '';
      setCartItems([]);
      setIsCheckoutOpen(false);
      setMenuStoreId(null);
      switchNav('orders');
      triggerHaptic('success');

      try {
        const wallet = await getCustomerWallet();
        setCustomerProfile(prev => ({ ...(prev || {}), walletBalance: Number(wallet.balance_paise || 0) / 100 }));
      } catch { /* order success must not be reversed by a wallet refresh error */ }

      try {
        const refreshed = await getCustomerOrders();
        const mine: Record<string, Omit<OrderRecord, 'orderId'>> = {};
        for (const raw of refreshed.orders || []) {
          const orderId = String(raw.id || '');
          if (!orderId) continue;
          const storeId = String(raw.store_id || '');
          const storeName = String(raw.store_name || stores[storeId]?.name || 'Grocery Store');
          const createdAt = raw.created_at ? Date.parse(String(raw.created_at)) : Date.now();
          const items = Array.isArray(raw.items) ? raw.items.map((item: Record<string, unknown>) => ({
            itemId: String(item.product_id || ''),
            name: String(item.product_name || 'Grocery Item'),
            price: Number(item.unit_price_paise || 0) / 100,
            qty: Number(item.quantity || 0),
            imageUrl: String(item.image_key || ''),
            storeId,
            storeName,
          })) : [];
          mine[orderId] = {
            customerUid: activeUid,
            restaurantId: storeId,
            batchGroupId: String(raw.batch_group_id || raw.checkout_request_id || orderId),
            deliveryOtp: String(result.delivery_otp || ''),
            deliveryUid: raw.rider_id ? String(raw.rider_id) : null,
            items,
            subtotalAmount: Number(raw.subtotal_paise || 0) / 100,
            deliveryCharge: Number(raw.delivery_fee_paise || 0) / 100,
            totalAmount: Number(raw.total_paise || 0) / 100,
            address: String(raw.customer_address || address),
            phone: String(raw.customer_phone || phone),
            customerLat: raw.delivery_latitude == null ? null : Number(raw.delivery_latitude),
            customerLng: raw.delivery_longitude == null ? null : Number(raw.delivery_longitude),
            locationLink: detectedLocationLink || '',
            status: String(raw.status || 'pending').toUpperCase(),
            paymentMode: String(raw.payment_method || payload.paymentMode).toUpperCase(),
            paymentStatus: String(raw.payment_status || 'pending').toUpperCase(),
            transactionId: String(raw.transaction_id || raw.payment_reference || ''),
            placedAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
            createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
            updatedAt: raw.updated_at ? Date.parse(String(raw.updated_at)) : Date.now(),
          };
        }
        setCachedOrders(mine);
      } catch (refreshError) {
        console.error('Order placed but order history refresh failed:', refreshError);
      }

      if (payload.paymentMode === 'UPI') recordUsedUtr(utr);
      const orderCount = result.orders?.length || Object.keys(batches).length;
      showToast(
        result.payment_status === 'pending_verification'
          ? `Order created for ₹${(Number(result.total_paise || expectedPaise) / 100).toFixed(2)}. UPI payment is pending Admin verification.`
          : `Order placed successfully for ₹${(Number(result.total_paise || expectedPaise) / 100).toFixed(2)} (${orderCount} store order${orderCount === 1 ? '' : 's'}).`,
        'success'
      );
      if (Number(result.cashback_paise || 0) > 0) {
        showToast(`₹${(Number(result.cashback_paise) / 100).toFixed(2)} wallet cashback credited.`, 'success');
      }
      if (payload.screenshotData && payload.paymentMode === 'UPI') {
        showToast('Payment screenshot is not uploaded yet; Admin will verify using your UTR.', 'info');
      }
      pushNotification({
        id: `placed_${result.checkout_id}`,
        title: '🛍️ Chutki order placed',
        body: `${orderCount} store order${orderCount === 1 ? '' : 's'} created. Payment: ${String(result.payment_status || '').toUpperCase()}.`,
        tag: `chutki-order-${result.checkout_id}`,
        type: 'ORDER',
        targetTab: 'orders',
        createdAt: Date.now(),
        read: false,
      }, true);
    } catch (error) {
      triggerHaptic('error');
      showToast(error instanceof Error ? error.message : 'Order failed. Please retry.', 'danger');
      // Keep the idempotency key after a network failure so retry cannot duplicate an order.
    } finally {
      setIsPlacingOrder(false);
    }
  };

  // Wallet Deposit / Withdraw
  const handleWalletDepositSubmit = async (
    amt: number,
    utrRaw: string,
    screenshotData: string
  ) => {
    if (isSubmittingAction) return;
    if (strictAntiScamShield) {
      const rateCheck = evaluateActionRateLimit(
        actionRateHistoryRef.current,
        'DEPOSIT',
        actionCooldownMs,
        5
      );
      if (!rateCheck.allowed) {
        showToast(rateCheck.reason || 'Please wait before another deposit.', 'danger');
        return;
      }
    }
    const cleanAmt = Number(amt);
    if (!Number.isFinite(cleanAmt) || cleanAmt < minCustomerDeposit || cleanAmt > maxCustomerDeposit) {
      showToast(
        `Deposit limit: ₹${minCustomerDeposit} to ₹${maxCustomerDeposit}!`,
        'danger'
      );
      return;
    }
    const cleanUtr = utrRaw.replace(/\D/g, '').slice(0, 12);
    const knownUtrs = collectKnownUtrs(cachedOrders, localUsedUtrs);
    const utrCheck = validateUpiUtr(cleanUtr, knownUtrs);
    if (!utrCheck.valid) {
      showToast(utrCheck.reason || 'Enter valid 12-digit UTR number!', 'danger');
      return;
    }
    if (screenshotData) {
      const shotCheck = validateScreenshotPayload(screenshotData);
      if (!shotCheck.valid) {
        showToast(shotCheck.reason || 'Invalid payment screenshot.', 'danger');
        return;
      }
    }
    if (!activeUid) return;

    setIsSubmittingAction(true);
    try {
      await createWalletRequest({
        type: 'DEPOSIT',
        amount_paise: Math.round(cleanAmt * 100),
        utr: cleanUtr,
      });
      const wallet = await getCustomerWallet();
      setCustomerProfile((prev) => ({ ...(prev || {}), walletBalance: Number(wallet.balance_paise || 0) / 100 }));
      recordRateLimitedAction(actionRateHistoryRef.current, 'DEPOSIT');
      recordUsedUtr(cleanUtr);
      setIsDepositOpen(false);
      showToast(
        screenshotData
          ? 'Deposit request sent with UTR. Screenshot attachment is not yet supported; Admin will verify the UTR.'
          : 'Deposit request sent to Admin for UTR verification!',
        'success'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Failed to submit deposit request.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleWalletWithdrawSubmit = async (amt: number, upiIdRaw: string) => {
    if (isSubmittingAction) return;
    const bal = Number(customerProfile?.walletBalance || 0);
    const upiId = sanitizeInputBounded(upiIdRaw, 80);
    const safety = evaluateWalletWithdrawalSafety({
      amount: Number(amt),
      balance: bal,
      minWithdraw: minCustomerWithdraw,
      maxWithdraw: maxCustomerWithdraw,
      upiId,
      lastWithdrawAt: lastWithdrawAtRef.current,
    });
    if (!safety.allowed) {
      showToast(safety.reason || 'Invalid withdrawal request!', 'danger');
      return;
    }
    if (!activeUid) return;

    setIsSubmittingAction(true);
    try {
      await createWalletRequest({
        type: 'WITHDRAWAL',
        amount_paise: Math.round(Number(amt) * 100),
        payout_upi_id: upiId,
      });
      const wallet = await getCustomerWallet();
      setCustomerProfile((prev) => ({ ...(prev || {}), walletBalance: Number(wallet.balance_paise || 0) / 100 }));
      lastWithdrawAtRef.current = Date.now();
      setIsWithdrawOpen(false);
      showToast('Withdrawal request submitted. Amount stays reserved until Admin review.', 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Failed to submit withdrawal request.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleTipRiderOnOrder = async (
    group: ReturnType<typeof groupCustomerOrders>[number],
    tipAmount: number,
    payVia: 'WALLET' | 'DOORSTEP'
  ) => {
    if (!activeUid || isSubmittingAction) return;
    if (!allowRiderTip) {
      showToast('Rider tipping is currently disabled by Admin.', 'info');
      return;
    }
    const cleanTip = Math.round(Number(tipAmount || 0));
    if (!Number.isFinite(cleanTip) || cleanTip < 5 || cleanTip > 500) {
      triggerHaptic('error');
      showToast('Enter a valid rider tip between ₹5 and ₹500!', 'danger');
      return;
    }
    const primaryOrder = group.orders[0];
    if (!primaryOrder) return;

    if (payVia === 'WALLET') {
      const curBal = Number(customerProfile?.walletBalance || 0);
      if (curBal < cleanTip) {
        triggerHaptic('error');
        showToast(
          `Insufficient Wallet balance (Need ₹${cleanTip})!`,
          'danger'
        );
        return;
      }
    }

    setIsSubmittingAction(true);
    try {
      if (payVia === 'WALLET') {
        const txRes = await runTransaction(
          ref(db, `customers/${activeUid}/walletBalance`),
          (bal) => {
            const cur = Number(bal || 0);
            if (cur < cleanTip) return;
            return Number((cur - cleanTip).toFixed(2));
          }
        );
        if (!txRes.committed) {
          triggerHaptic('error');
          showToast('Insufficient Wallet balance!', 'danger');
          return;
        }
        await push(ref(db, `walletTransactions/${activeUid}`), {
          type: 'DEBIT',
          amount: cleanTip,
          note: `🛵 Rider tip for order #${group.groupKey.slice(-6)}`,
          createdAt: Date.now(),
        });
      }

      await update(ref(db, `orders/${primaryOrder.orderId}`), {
        riderTip: Number(primaryOrder.riderTip || 0) + cleanTip,
        totalAmount: Number((Number(primaryOrder.totalAmount || 0) + cleanTip).toFixed(2)),
        updatedAt: Date.now(),
      });
      setTipRiderGroupKey(null);
      triggerHaptic('success');
      showToast(`❤️ ₹${cleanTip} tip added for your delivery partner!`, 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not add rider tip.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleSubmitRefundRequest = async (
    order: OrderRecord,
    reason: string,
    method: 'WALLET' | 'ORIGINAL',
    note: string
  ) => {
    if (!activeUid || isSubmittingAction) return;
    if (!allowRefundRequests) {
      showToast('Refund requests are currently disabled by Admin.', 'info');
      return;
    }
    if (order.customerUid && order.customerUid !== activeUid) {
      showToast('🛡️ Unauthorized refund request blocked.', 'danger');
      return;
    }
    if (normalizeOrderStatus(order.status) !== 'DELIVERED') {
      showToast('🛡️ Refunds are only allowed for delivered orders.', 'danger');
      return;
    }
    if (order.refundStatus && order.refundStatus !== 'NONE') {
      setRefundOrderTarget(null);
      showToast('Refund request already submitted for this order.', 'info');
      return;
    }
    if (strictAntiScamShield) {
      const rateCheck = evaluateActionRateLimit(
        actionRateHistoryRef.current,
        'REFUND',
        actionCooldownMs,
        4
      );
      if (!rateCheck.allowed) {
        showToast(rateCheck.reason || 'Please wait before another refund request.', 'danger');
        return;
      }
    }
    const cleanReason = sanitizeInputBounded(reason, 120);
    const cleanNote = sanitizeInputBounded(note, 300);
    if (strictAntiScamShield) {
      const reasonSpam = detectSpamContent(`${cleanReason} ${cleanNote}`);
      if (!reasonSpam.safe) {
        showToast(reasonSpam.reason || 'Invalid content blocked.', 'danger');
        return;
      }
    }
    const requestedAt = Date.now();

    setIsSubmittingAction(true);
    try {
      await update(ref(db, `orders/${order.orderId}`), {
        refundStatus: 'REQUESTED',
        refundReason: cleanReason,
        refundMethod: method,
        refundRequestedAt: requestedAt,
        updatedAt: requestedAt,
      });
      await push(ref(db, 'refundRequests'), {
        orderId: order.orderId,
        customerUid: activeUid,
        customerName: customerProfile?.name || 'Customer',
        customerPhone: customerProfile?.phone || '',
        restaurantId: order.restaurantId,
        amount: Number(order.totalAmount || 0),
        reason: cleanReason,
        method,
        note: cleanNote,
        status: 'REQUESTED',
        createdAt: requestedAt,
      });
      recordRateLimitedAction(actionRateHistoryRef.current, 'REFUND');
      setRefundOrderTarget(null);
      triggerHaptic('success');
      showToast('💸 Refund request submitted! Team will review shortly.', 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not submit refund request.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  // Feedback & Cancel
  const handleFeedbackSubmit = async (
    subject: string,
    message: string
  ) => {
    if (!activeUid || isSubmittingAction) return;
    if (strictAntiScamShield) {
      const rateCheck = evaluateActionRateLimit(
        actionRateHistoryRef.current,
        'FEEDBACK',
        actionCooldownMs,
        4
      );
      if (!rateCheck.allowed) {
        showToast(rateCheck.reason || 'Please wait before sending more feedback.', 'danger');
        return;
      }
    }
    const cleanSubject = sanitizeInputBounded(subject, 120);
    const cleanMessage = sanitizeInputBounded(message, 600);
    if (cleanSubject.length < 3) {
      showToast('Please enter a brief subject.', 'danger');
      return;
    }
    if (cleanMessage.length < 5) {
      showToast('Please enter a message (at least 5 characters).', 'danger');
      return;
    }
    if (strictAntiScamShield) {
      const contentCheck = detectSpamContent(`${cleanSubject} ${cleanMessage}`);
      if (!contentCheck.safe) {
        showToast(contentCheck.reason || 'Suspicious link or spam blocked.', 'danger');
        return;
      }
    }
    const item: FeedbackItem = {
      role: 'CUSTOMER',
      uid: activeUid,
      name: customerProfile?.name || 'Customer',
      phone: customerProfile?.phone || '',
      subject: cleanSubject,
      message: cleanMessage,
      status: 'OPEN',
      createdAt: Date.now(),
    };
    setIsSubmittingAction(true);
    try {
      const saved = await submitCustomerFeedback(cleanSubject, cleanMessage);
      setMyFeedbacks((prev) => ({
        ...prev,
        [saved.feedbackId]: { ...item, id: saved.feedbackId },
      }));
      recordRateLimitedAction(actionRateHistoryRef.current, 'FEEDBACK');
      setIsFeedbackOpen(false);
      showToast('💬 Feedback sent to Admin Helpline!', 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not send feedback. Try again.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleConfirmCancelOrder = async (groupKey: string, reason: string) => {
    if (isSubmittingAction) return;
    const targetGroup = groupedOrders.find((g) => g.groupKey === groupKey);
    if (!targetGroup) return;
    const derived = deriveGroupOrderStatus(targetGroup);
    const curStatus = normalizeOrderStatus(derived.status);
    if (!['PLACED', 'ACCEPTED'].includes(curStatus)) {
      setCancelGroupKey(null);
      showToast('Order is already being prepared or out for delivery and cannot be cancelled.', 'danger');
      return;
    }
    const cleanReason = sanitizeInputBounded(reason, 120) || 'Ordered by mistake';
    const nowTs = Date.now();

    setIsSubmittingAction(true);
    try {
      await Promise.all(
        targetGroup.orders.map((o) =>
          update(ref(db, `orders/${o.orderId}`), {
            status: 'CANCELLED',
            cancelledBy: 'CUSTOMER',
            cancelReason: cleanReason,
            cancelledAt: nowTs,
            'statusTimestamps/CANCELLED': nowTs,
            updatedAt: nowTs,
          })
        )
      );
      setCancelGroupKey(null);
      triggerHaptic('warning');
      showToast('Order Cancelled', 'info');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not cancel order. Try again.',
        'danger'
      );
    } finally {
      setIsSubmittingAction(false);
    }
  };

  const handleLogout = () => {
    setCartItems([]);
    try { localStorage.removeItem(CART_STORAGE_KEY); } catch { /* Ignore */ }
    setCustomerProfile(null);
    setCachedOrders({});
    setWalletTransactions({});
    setMyFeedbacks({});
    customerLogout();
    setCurrentUser(null);
    triggerHaptic('tap');
    showToast('Signed out successfully.', 'info');
  };

  // 30-Day Auto-deletion compliance check
  useEffect(() => {
    if (!customerProfile) return;
    const status = checkAccount30DayAutoDeleteStatus(customerProfile);
    if (!status.isScheduled || !status.isExpired) return;
    let cancelled = false;
    void (async () => {
      if (activeUid) {
        try {
          await set(ref(db, `customers/${activeUid}`), null);
        } catch {
          // Proceed with local cleanup and logout even if remote node was already removed
        }
      }
      if (cancelled) return;
      handleLogout();
      showToast(
        '⚠️ Your account and personal data were automatically deleted after 30 days as requested.',
        'info'
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [customerProfile, activeUid, showToast]);

  const handleScheduleAccountDelete = useCallback(async () => {
    if (!activeUid) return;
    try {
      const result = await scheduleCustomerAccountDeletion();
      setCustomerProfile((prev) => ({ ...(prev || {}), deleteScheduledAt: Date.now(), deleteAutoPurgeDays: 30 }));

      triggerHaptic('warning');
      showToast(
        '⏳ Account scheduled for auto-deletion in 30 days. You can cancel anytime before then.',
        'info'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not schedule deletion',
        'danger'
      );
    }
  }, [activeUid, showToast]);

  const handleCancelAccountDelete = useCallback(async () => {
    if (!activeUid) return;
    try {
      await cancelCustomerAccountDeletion();
      setCustomerProfile((prev) => ({ ...(prev || {}), deleteScheduledAt: null, deleteAutoPurgeDays: null }));

      triggerHaptic('success');
      showToast(
        '✅ Account deletion request cancelled. Your account remains active.',
        'success'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not cancel deletion',
        'danger'
      );
    }
  }, [activeUid, showToast]);

  const handleRun30DayCleanup = useCallback(() => {
    const { retainedOrders, purgedCount: ordersPurged } =
      prune30DayExpiredOrders(cachedOrders);
    setCachedOrders(retainedOrders);
    triggerHaptic('success');
    showToast(
      ordersPurged > 0
        ? `🧹 30-Day auto-cleanup complete: ${ordersPurged} expired record(s) purged.`
        : '🛡️ All activity records are within the 30-day retention window.',
      'success'
    );
  }, [cachedOrders, showToast]);

  const handleEnablePush = async () => {
    const res = await enablePushNotifications();
    showToast(res.message, res.granted ? 'success' : 'info');
  };

  const handleSendTestPush = async () => {
    const res = await sendTestPush();
    showToast(res.message, res.granted ? 'success' : 'info');
  };

  const handleSendPasswordReset = async () => {
    showToast('Email password reset is temporarily unavailable until Chutki configures a verified sending domain.', 'info');
  };

  const favCount = Object.keys(customerProfile?.favorites || {}).length;
  const totalCartCount = cartItems.reduce((acc, curr) => acc + curr.qty, 0);
  const totalCartSubtotal = cartItems.reduce(
    (acc, curr) => acc + curr.price * curr.qty,
    0
  );
  const referralCode =
    customerProfile?.referralCode ||
    (activeUid ? 'GB' + activeUid.slice(0, 6).toUpperCase() : 'GBUSER');

  const activeTipRiderGroup = tipRiderGroupKey
    ? groupedOrders.find((g) => g.groupKey === tipRiderGroupKey) || null
    : null;

  return (
    <>
      <LivePushBanner
        notification={activeBanner}
        onDismiss={dismissBanner}
        onOpen={(notif) => {
          dismissBanner();
          markNotificationRead(notif.id);
          if (notif.targetTab) {
            switchNav(notif.targetTab);
          }
        }}
      />

      <div id="toast-container">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.type}`}>
            <span>{t.msg}</span>
          </div>
        ))}
      </div>

      {customerProfile?.blocked === true && (
        <div id="banned-screen">
          <i
            className="fa-solid fa-ban"
            style={{
              fontSize: '3.5rem',
              color: 'var(--danger)',
              marginBottom: '1rem',
            }}
          />
          <h2 style={{ fontWeight: 900, marginBottom: '0.5rem' }}>
            Account Suspended
          </h2>
          <p
            style={{
              color: '#94a3b8',
              fontSize: '0.85rem',
              marginBottom: '1.5rem',
            }}
          >
            Your account is suspended due to invalid or spam activities. Contact
            support.
          </p>
          <button
            type="button"
            className="btn btn-outline"
            style={{ color: '#fff', borderColor: '#fff' }}
            onClick={handleLogout}
          >
            Sign Out
          </button>
        </div>
      )}

      <div className="app-viewport">
        {gmpQuotaExceeded && (
          <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
            <span>
              Google Maps Platform quota reached. If you are the app owner, visit{' '}
              <a
                href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
                target="_blank"
                rel="noopener noreferrer"
                className="underline font-semibold text-amber-950 hover:text-amber-800"
              >
                maps developer site
              </a>{' '}
              for instructions to update your account.
            </span>
          </div>
        )}

        <OfflineIndicator />

        {settings.announcementActive && settings.announcementText && (
          <div id="announcement-ticker">{settings.announcementText}</div>
        )}

        {maintenanceMode && (
          <div id="maintenance-banner">🚧 {maintenanceMessage}</div>
        )}

        {authReady && !isLoggedIn && (
          <AuthScreen
            brandName={settings.appBrandName || 'Chutki'}
            allowReferrals={allowReferrals}
            referrerBonus={referrerBonus}
            refereeBonus={refereeBonus}
            showToast={showToast}
            onDetectedGps={(lat, lng, link) => {
              setDetectedLat(lat);
              setDetectedLng(lng);
              setDetectedLocationLink(link);
            }}
            detectedLat={detectedLat}
            detectedLng={detectedLng}
            detectedLocationLink={detectedLocationLink}
            onAuthenticated={(user: CustomerUser) => {
              setCurrentUser({
                uid: user.id,
                email: user.email,
                emailVerified: true,
              } as User);
            }}
          />
        )}

        {/* HEADER */}
        <header className="app-header">
          <div className="header-top-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
              <button
                type="button"
                aria-label={`${appBrandName} Home`}
                onClick={() => {
                  triggerHaptic('tap');
                  setCurrentCategoryFilter('ALL');
                  switchNav('home');
                }}
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '11px',
                  overflow: 'hidden',
                  border: 'none',
                  padding: 0,
                  flexShrink: 0,
                  cursor: 'pointer',
                  background: '#029b02',
                  boxShadow: '0 2px 8px rgba(12, 131, 31, 0.22)',
                }}
                title={appBrandName}
              >
                <img
                  src="/assets/aistudio/IMG-20261115-WA0008_6f19703a.jpg"
                  alt={`${appBrandName} Logo`}
                  data-testid="app-header-logo"
                  style={{
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    transform: 'scale(1.05)',
                    display: 'block',
                  }}
                />
              </button>
              <div style={{ minWidth: 0 }}>
                <div className="express-delivery-badge">
                  <span id="header-eta-text">
                    {settings.expressEtaText || '⚡ 15 MINS EXPRESS'}
                  </span>
                  <span className="express-pill" id="header-local-badge">
                    {settings.expressLocalBadge || 'LOCAL'}
                  </span>
                </div>
                <button
                  type="button"
                  className="delivery-location-pill"
                  onClick={() => switchNav('profile')}
                >
                  <strong id="header-address-text">
                    {customerProfile?.address
                      ? customerProfile.address.split(',')[0].slice(0, 24)
                      : 'Gossaigaon Town'}
                  </strong>
                  <i
                    className="fa-solid fa-chevron-down"
                    style={{ fontSize: '0.75rem', color: '#64748b' }}
                  />
                </button>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
              <button
                type="button"
                className="header-icon-btn"
                aria-label="My Favorites"
                onClick={() => {
                  triggerHaptic('tap');
                  setCurrentCategoryFilter('FAVORITES');
                  switchNav('home');
                }}
                title="My Favorites"
              >
                <i
                  className="fa-solid fa-heart"
                  style={{ color: 'var(--danger)' }}
                />
                {favCount > 0 && (
                  <span className="fav-dot-count" id="header-fav-count">
                    {favCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="header-icon-btn"
                aria-label="Push Notifications"
                onClick={() => {
                  triggerHaptic('tap');
                  setIsInboxOpen(true);
                  window.history.pushState({ modal: 'inbox' }, '');
                }}
                title="Notifications"
              >
                <i
                  className="fa-solid fa-bell"
                  style={{
                    color:
                      pushPermission === 'granted'
                        ? 'var(--brand-green)'
                        : '#475569',
                  }}
                />
                {unreadCount > 0 && (
                  <span className="fav-dot-count">{unreadCount}</span>
                )}
              </button>
              <button
                type="button"
                className="header-icon-btn"
                aria-label="My Wallet"
                onClick={() => switchNav('wallet', true, true)}
                title="My Wallet"
              >
                <i
                  className="fa-solid fa-wallet"
                  style={{ color: 'var(--brand-green)' }}
                />
              </button>
              <button
                type="button"
                className="header-icon-btn"
                aria-label="My Profile"
                onClick={() => switchNav('profile', true, true)}
                title="My Profile"
              >
                <i className="fa-solid fa-user" />
              </button>
            </div>
          </div>

          <div className="quick-search-wrap">
            <i className="fa-solid fa-magnifying-glass" />
            <input
              type="text"
              id="store-search-input"
              className="quick-search-input"
              aria-label="Search groceries and stores"
              placeholder={
                settings.searchPlaceholder ||
                'Search vegetables, atta, milk, oil across stores...'
              }
              value={searchQuery}
              onChange={(e) => {
                const nextQuery = e.target.value;
                setSearchQuery(nextQuery);
                if (nextQuery.trim() && activeTab !== 'home') {
                  switchNav('home');
                }
              }}
            />
            {allowVoiceSearch && (
              <button
                type="button"
                className={`voice-mic-btn ${isVoiceListening ? 'listening' : ''}`}
                id="voice-btn"
                aria-label="Voice Search"
                onClick={startVoiceSearch}
                title="Voice Search"
              >
                <i className="fa-solid fa-microphone" />
              </button>
            )}
          </div>
        </header>

        {/* DYNAMIC CATEGORY STRIP */}
        <div className="categories-circular-strip" id="categories-strip">
          {categories.map((cat) => {
            const isActive = currentCategoryFilter === cat.id;
            return (
              <button
                type="button"
                key={cat.id}
                className={`cat-item ${isActive ? 'active' : ''}`}
                onClick={() => {
                  if (!isActive) triggerHaptic('tap');
                  setCurrentCategoryFilter(cat.id);
                }}
              >
                <div className="cat-icon-circle">{cat.icon || '🛒'}</div>
                <span className="cat-label">{cat.name}</span>
              </button>
            );
          })}
        </div>

        {/* ACTIVE TAB CONTENT */}
        {activeTab === 'home' && (
          <HomeTab
            settings={settings}
            freeDeliveryMinOrder={freeDeliveryMinOrder}
            currentCategoryFilter={currentCategoryFilter}
            categories={categories}
            filteredProducts={filteredProducts}
            approvedStores={approvedStores}
            allMenus={allMenus}
            favorites={customerProfile?.favorites}
            favoriteStores={customerProfile?.favoriteStores}
            allowFavoriteStores={allowFavoriteStores}
            allowStoreQuickAdd={allowStoreQuickAdd}
            showStockBadges={showStockBadges}
            enforceStockLimits={enforceStockLimits}
            customerLat={activeCustomerLat}
            customerLng={activeCustomerLng}
            nearbyRadiusKm={nearbyRadiusKm}
            prioritizeNearbyStores={prioritizeNearbyStores}
            searchQuery={searchQuery}
            isDetectingGps={isDetectingHomeGps}
            isLiveGpsTracking={isLiveGpsTracking}
            onDetectLiveGps={handleHomeGpsDetect}
            getItemQuantityInCart={getItemQuantityInCart}
            onFilterCategory={setCurrentCategoryFilter}
            onToggleFavorite={toggleFavoriteItem}
            onToggleFavoriteStore={toggleFavoriteStore}
            onOpenProductDetail={(sId, iId) => {
              setDetailItemRef({ storeId: sId, itemId: iId });
              window.history.pushState({ modal: 'productDetail' }, '');
            }}
            onUpdateCart={updateCartQtySafe}
            onQuickAddStorePopular={handleQuickAddStorePopular}
            onOpenStoreModal={(sId) => {
              setMenuStoreId(sId);
              window.history.pushState({ modal: 'menu' }, '');
            }}
            pushPermission={pushPermission}
            pushPromptDismissed={promptDismissed}
            onEnablePush={() => void handleEnablePush()}
            onDismissPushPrompt={dismissPrompt}
          />
        )}

        {activeTab === 'orders' && (
          <OrdersTab
            groupedOrders={groupedOrders}
            cachedOrders={cachedOrders}
            stores={stores}
            deliveryPartners={deliveryPartners}
            timelineTimestamps={observedStatusTimestamps}
            gmpQuotaExceeded={gmpQuotaExceeded}
            brandName={appBrandName}
            allowRiderTip={allowRiderTip}
            allowRefundRequests={allowRefundRequests}
            allowDeliveryQr={allowDeliveryQr}
            onOpenTipRider={(groupKey) => {
              setTipRiderGroupKey(groupKey);
              window.history.pushState({ modal: 'tipRider' }, '');
            }}
            onOpenRefundOrder={(order) => {
              setRefundOrderTarget(order);
              window.history.pushState({ modal: 'refundOrder' }, '');
            }}
            onOpenCancelOrder={(groupKey) => {
              setCancelGroupKey(groupKey);
              window.history.pushState({ modal: 'cancel' }, '');
            }}
            onReorderOrder={handleReorderPastOrder}
          />
        )}

        {activeTab === 'wallet' && (
          <WalletTab
            walletBalance={Number(customerProfile?.walletBalance || 0)}
            totalCashbackEarned={Number(customerProfile?.totalCashbackEarned || 0)}
            cashbackPercent={cashbackPercent}
            allowCashback={allowCashback}
            minDeposit={minCustomerDeposit}
            maxDeposit={maxCustomerDeposit}
            minWithdraw={minCustomerWithdraw}
            maxWithdraw={maxCustomerWithdraw}
            allowReferrals={allowReferrals}
            referrerBonus={referrerBonus}
            refereeBonus={refereeBonus}
            referralCode={referralCode}
            transactions={walletTransactions}
            onOpenDeposit={() => {
              setIsDepositOpen(true);
              window.history.pushState({ modal: 'walletDep' }, '');
            }}
            onOpenWithdraw={() => {
              setIsWithdrawOpen(true);
              window.history.pushState({ modal: 'walletWd' }, '');
            }}
            onCopyReferral={() => {
              const copyFallback = () => {
                try {
                  const ta = document.createElement('textarea');
                  ta.value = referralCode;
                  ta.style.position = 'fixed';
                  ta.style.opacity = '0';
                  document.body.appendChild(ta);
                  ta.select();
                  document.execCommand('copy');
                  document.body.removeChild(ta);
                  showToast(`Referral code ${referralCode} copied!`, 'success');
                } catch {
                  showToast(`Referral code: ${referralCode}`, 'info');
                }
              };
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard
                  .writeText(referralCode)
                  .then(() =>
                    showToast(`Referral code ${referralCode} copied!`, 'success')
                  )
                  .catch(copyFallback);
              } else {
                copyFallback();
              }
            }}
          />
        )}

        {activeTab === 'profile' && (
          <ProfileTab
            profile={customerProfile || {}}
            userEmail={currentUser?.email || customerProfile?.email || ''}
            referralCode={referralCode}
            hasGpsPinned={Boolean(detectedLat && detectedLng)}
            isDetectingGps={isDetectingProfileGps}
            settings={settings}
            myFeedbacks={myFeedbacks}
            pushPermission={pushPermission}
            unreadNotifications={unreadCount}
            isPlusActive={isPlusActive}
            isActivatingPlus={isActivatingPlus}
            allowChutkiPlus={allowChutkiPlus}
            plusPlanPrice={plusPlanPrice}
            plusValidityDays={plusValidityDays}
            onActivatePlus={() => void handleActivateChutkiPlus()}
            onDetectGps={handleProfileGps}
            onSaveProfile={handleSaveProfile}
            onOpenFeedback={() => {
              setIsFeedbackOpen(true);
              window.history.pushState({ modal: 'feedback' }, '');
            }}
            onEnablePush={() => void handleEnablePush()}
            onSendTestPush={() => void handleSendTestPush()}
            onOpenNotificationInbox={() => {
              setIsInboxOpen(true);
              window.history.pushState({ modal: 'inbox' }, '');
            }}
            onSendPasswordReset={() => void handleSendPasswordReset()}
            onLogout={handleLogout}
            onScheduleAccountDelete={() => void handleScheduleAccountDelete()}
            onCancelAccountDelete={() => void handleCancelAccountDelete()}
            onRun30DayCleanup={handleRun30DayCleanup}
          />
        )}

        {/* FLOATING CART BAR */}
        {totalCartCount > 0 && (
          <button
            type="button"
            id="cart-floating-bar"
            onClick={() => {
              triggerHaptic('tap');
              setIsCheckoutOpen(true);
              window.history.pushState({ modal: 'checkout' }, '');
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '1.3rem' }}>🛍️</span>
              <div>
                <span
                  id="floating-cart-count"
                  style={{ display: 'block', fontSize: '0.84rem', fontWeight: 900 }}
                >
                  {totalCartCount} ITEM{totalCartCount > 1 ? 'S' : ''}
                </span>
                <span
                  id="floating-cart-total"
                  style={{ fontSize: '1rem', fontWeight: 900 }}
                >
                  ₹{totalCartSubtotal.toFixed(0)}
                </span>
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '0.92rem',
                fontWeight: 900,
              }}
            >
              <span>View Basket</span>
              <i
                className="fa-solid fa-chevron-right"
                style={{ fontSize: '0.8rem' }}
              />
            </div>
          </button>
        )}

        {/* BOTTOM NAVIGATION */}
        <nav className="bottom-nav" aria-label="Main navigation">
          <button
            type="button"
            className={`nav-btn ${activeTab === 'home' ? 'active' : ''}`}
            onClick={() => switchNav('home', true, true)}
          >
            <i className="fa-solid fa-bag-shopping" />
            <span>Bazar</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${activeTab === 'orders' ? 'active' : ''}`}
            onClick={() => switchNav('orders', true, true)}
          >
            <i className="fa-solid fa-receipt" />
            <span>Orders</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${activeTab === 'wallet' ? 'active' : ''}`}
            onClick={() => switchNav('wallet', true, true)}
          >
            <i className="fa-solid fa-wallet" />
            <span>Wallet</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${activeTab === 'profile' ? 'active' : ''}`}
            onClick={() => switchNav('profile', true, true)}
          >
            <i className="fa-solid fa-user" />
            <span>Profile</span>
          </button>
        </nav>

        {/* MODALS */}
        <StoreMenuModal
          storeId={menuStoreId}
          stores={stores}
          allMenus={allMenus}
          favorites={customerProfile?.favorites}
          favoriteStores={customerProfile?.favoriteStores}
          showStockBadges={showStockBadges}
          enforceStockLimits={enforceStockLimits}
          allowFavoriteStores={allowFavoriteStores}
          getItemQuantityInCart={getItemQuantityInCart}
          onClose={() => setMenuStoreId(null)}
          onToggleFavorite={toggleFavoriteItem}
          onToggleFavoriteStore={toggleFavoriteStore}
          onOpenProductDetail={(sId, iId) => {
            setDetailItemRef({ storeId: sId, itemId: iId });
            window.history.pushState({ modal: 'productDetail' }, '');
          }}
          onUpdateCart={updateCartQtySafe}
        />

        <ProductDetailModal
          detailRef={detailItemRef}
          stores={stores}
          allMenus={allMenus}
          favorites={customerProfile?.favorites}
          showStockBadges={showStockBadges}
          enforceStockLimits={enforceStockLimits}
          getItemQuantityInCart={getItemQuantityInCart}
          onClose={() => setDetailItemRef(null)}
          onToggleFavorite={toggleFavoriteItem}
          onOpenProductDetail={(sId, iId) =>
            setDetailItemRef({ storeId: sId, itemId: iId })
          }
          onUpdateCart={updateCartQtySafe}
        />

        <CheckoutModal
          isOpen={isCheckoutOpen}
          cartItems={cartItems}
          stores={stores}
          walletBalance={Number(customerProfile?.walletBalance || 0)}
          adminUpiId={adminUpiId}
          usedUtrs={Array.from(collectKnownUtrs(cachedOrders, localUsedUtrs))}
          baseDeliveryCharge={baseDeliveryCharge}
          freeDeliveryMinOrder={freeDeliveryMinOrder}
          handlingFee={handlingFee}
          isPlusActive={false}
          allowChutkiPlus={false}
          plusPlanPrice={plusPlanPrice}
          allowCashback={allowCashback}
          cashbackPercent={cashbackPercent}
          allowRiderTip={allowRiderTip}
          riderTipOptions={riderTipOptions}
          allowScheduledDelivery={allowScheduledDelivery}
          customDeliverySlots={customDeliverySlots}
          allowCod={allowCod}
          allowUpi={allowUpi}
          allowWalletPayment={allowWalletPayment}
          allowCoupons={allowCoupons}
          cmsCouponCode={cmsCouponCode}
          cmsCouponDiscount={cmsCouponDiscount}
          cmsCouponMinOrder={cmsCouponMinOrder}
          minOrderAmount={minOrderAmount}
          initialAddress={customerProfile?.address || ''}
          initialPhone={customerProfile?.phone || ''}
          hasGpsAttached={Boolean(detectedLat && detectedLng)}
          isFetchingGps={isFetchingCheckoutGps}
          isPlacingOrder={isPlacingOrder}
          isActivatingPlus={isActivatingPlus}
          onClose={() => setIsCheckoutOpen(false)}
          onUpdateCart={(itemId, storeId, change) =>
            updateCartQtySafe(itemId, storeId, change)
          }
          onFetchGps={handleCheckoutGps}
          onActivatePlus={() => void handleActivateChutkiPlus()}
          onPlaceOrder={(p) => void handlePlaceOrder(p)}
          showToast={showToast}
        />

        <WalletDepositModal
          isOpen={isDepositOpen}
          adminUpiId={adminUpiId}
          usedUtrs={Array.from(collectKnownUtrs(cachedOrders, localUsedUtrs))}
          minDeposit={minCustomerDeposit}
          maxDeposit={maxCustomerDeposit}
          isSubmitting={isSubmittingAction}
          onClose={() => setIsDepositOpen(false)}
          onSubmit={(amt, utr, ss) =>
            void handleWalletDepositSubmit(amt, utr, ss)
          }
          showToast={showToast}
        />

        <WalletWithdrawModal
          isOpen={isWithdrawOpen}
          minWithdraw={minCustomerWithdraw}
          maxWithdraw={maxCustomerWithdraw}
          isSubmitting={isSubmittingAction}
          onClose={() => setIsWithdrawOpen(false)}
          onSubmit={(amt, upi) => void handleWalletWithdrawSubmit(amt, upi)}
        />

        <TipRiderModal
          group={activeTipRiderGroup}
          riderName={
            activeTipRiderGroup?.deliveryUid
              ? deliveryPartners[activeTipRiderGroup.deliveryUid]?.name ||
                'Delivery Partner'
              : 'Delivery Partner'
          }
          walletBalance={Number(customerProfile?.walletBalance || 0)}
          tipOptions={riderTipOptions}
          isSubmitting={isSubmittingAction}
          onClose={() => setTipRiderGroupKey(null)}
          onSubmitTip={(g, amt, via) =>
            void handleTipRiderOnOrder(g, amt, via)
          }
        />

        <RefundRequestModal
          order={refundOrderTarget}
          storeName={
            refundOrderTarget?.restaurantId
              ? stores[refundOrderTarget.restaurantId]?.name || 'Gossaigaon Store'
              : 'Gossaigaon Store'
          }
          isSubmitting={isSubmittingAction}
          onClose={() => setRefundOrderTarget(null)}
          onSubmitRefund={(ord, reason, method, note) =>
            void handleSubmitRefundRequest(ord, reason, method, note)
          }
        />

        <FeedbackModal
          isOpen={isFeedbackOpen}
          isSubmitting={isSubmittingAction}
          onClose={() => setIsFeedbackOpen(false)}
          onSubmit={(sub, msg) => void handleFeedbackSubmit(sub, msg)}
        />

        <CancelOrderModal
          groupKey={cancelGroupKey}
          isSubmitting={isSubmittingAction}
          onClose={() => setCancelGroupKey(null)}
          onConfirmCancel={(gk, reason) =>
            void handleConfirmCancelOrder(gk, reason)
          }
        />

        <NotificationInboxModal
          isOpen={isInboxOpen}
          notifications={notifications}
          permission={pushPermission}
          onClose={() => setIsInboxOpen(false)}
          onEnablePush={() => void handleEnablePush()}
          onSendTestPush={() => void handleSendTestPush()}
          onMarkRead={markNotificationRead}
          onMarkAllRead={markAllRead}
          onClearAll={clearInbox}
          onSelectTargetTab={(tab) => switchNav(tab)}
        />
      </div>
    </>
  );
}
