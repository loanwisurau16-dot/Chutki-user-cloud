import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cloudflareRequest, cloudflareSession, customerAction, getCustomerBootstrap, requestCustomerPasswordReset, resetCustomerPassword, type CloudflareUser, type CustomerBootstrap } from './services/cloudflareApi';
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
  reconcileCartWithCatalog,
  recordRateLimitedAction,
  sanitizeInputBounded,
  sanitizeStoredCartItems,
  stripForbiddenKeysDeep,
  validatePaymentCard,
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
} from './utils/dataRetention';
import { AuthScreen } from './components/AuthScreen';
import { HomeTab } from './components/HomeTab';
const OrdersTab = React.lazy(() => import('./components/OrdersTab').then((module) => ({ default: module.OrdersTab })));
const WalletTab = React.lazy(() => import('./components/WalletTab').then((module) => ({ default: module.WalletTab })));
const ProfileTab = React.lazy(() => import('./components/ProfileTab').then((module) => ({ default: module.ProfileTab })));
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

type PaytmCheckoutInit = {
  groupId: string;
  gatewayOrderId: string;
  txnToken: string;
  tokenType: 'TXN_TOKEN';
  amount: string;
  mid: string;
  pgDomain: string;
};

type FamGatewayCheckoutInit = {
  groupId: string;
  gatewayOrderId: string;
  checkoutUrl: string;
  qrUrl: string;
  upiIntent: string;
  payableAmount: string;
  amountPaise: number;
  expiresAt?: string;
  expiresAtMs?: number;
  status?: string;
};

type PaytmCheckoutConfig = {
  root: string;
  flow: 'DEFAULT';
  data: { orderId: string; token: string; tokenType: 'TXN_TOKEN'; amount: string };
  merchant: { redirect: boolean };
  handler: {
    notifyMerchant: (eventName: string, data?: unknown) => void;
    transactionStatus: (data: Record<string, unknown>) => void;
  };
};

declare global {
  interface Window {
    Paytm?: {
      CheckoutJS: {
        init: (config: PaytmCheckoutConfig) => Promise<void>;
        invoke: () => void;
        close: () => void;
      };
    };
  }
}

let paytmCheckoutScriptPromise: Promise<void> | null = null;

function loadPaytmCheckoutScript(pgDomain: string, mid: string): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('Paytm checkout requires a browser.'));
  if (window.Paytm?.CheckoutJS) return Promise.resolve();
  if (paytmCheckoutScriptPromise) return paytmCheckoutScriptPromise;

  paytmCheckoutScriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.async = true;
    script.type = 'application/javascript';
    script.src = `${pgDomain.replace(/\/+$/, '')}/merchantpgpui/checkoutjs/merchants/${encodeURIComponent(mid)}.js`;
    script.onload = () => {
      if (window.Paytm?.CheckoutJS) resolve();
      else {
        paytmCheckoutScriptPromise = null;
        reject(new Error('Paytm CheckoutJS did not initialise.'));
      }
    };
    script.onerror = () => {
      paytmCheckoutScriptPromise = null;
      reject(new Error('Could not load Paytm CheckoutJS. Check network and try again.'));
    };
    // Do not set crossOrigin; Paytm's merchant CDN may not return CORS headers.
    document.head.appendChild(script);
  });
  return paytmCheckoutScriptPromise;
}

const CART_STORAGE_KEY = 'gb_ultra_cart';
const USED_UTRS_STORAGE_KEY = 'gb_used_utrs';
const TIMELINE_TS_STORAGE_KEY = 'gb_order_timeline_ts_v1';
const CHECKOUT_ATTEMPT_STORAGE_KEY = 'gb_checkout_attempt_v1';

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
  const [currentUser, setCurrentUser] = useState<(CloudflareUser & { displayName?: string; emailVerified?: boolean }) | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const activeUserSnapshot = currentUser;

  const activeUid = currentUser?.uid || null;
  const isLoggedIn = Boolean(currentUser);

  // Customer state loaded from Cloudflare D1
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
  const [checkingPaytmOrderId, setCheckingPaytmOrderId] = useState<string | null>(null);
  const [checkingFamGatewayOrderId, setCheckingFamGatewayOrderId] = useState<string | null>(null);
  const [famGatewayCheckout, setFamGatewayCheckout] = useState<FamGatewayCheckoutInit | null>(null);
  const [isActivatingPlus, setIsActivatingPlus] = useState(false);
  const [isSubmittingAction, setIsSubmittingAction] = useState(false);

  // Toasts & Maps Quota Guard
  const [gmpQuotaExceeded, setGmpQuotaExceeded] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastCounter = useRef(0);
  const orderSnapshotRef = useRef<Record<string, OrderSnapshotState> | null>(null);
  const ordersHydratedRef = useRef(false);
  const prevUidForSnapshotRef = useRef<string | null>(null);
  const lastBackPressRef = useRef(0);
  const lastWithdrawAtRef = useRef(0);
  const lastCatalogSyncErrorRef = useRef('');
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
  const allowPaytmGateway = settings.allowPaytmGateway === true;
  const allowFamGateway = settings.allowFamGateway === true;
  // Card checkout has no supported payment processor in the Worker; ignore stale Admin flags.
  const allowCardPayment = false;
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
  const maintenanceAccessGranted = settings.maintenanceAccessGranted === true;
  const maintenanceLocked = maintenanceMode && isLoggedIn && !maintenanceAccessGranted;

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

  // Restore the Cloudflare JWT session; all customer state is read from the shared D1 API.
  useEffect(() => {
    const saved = cloudflareSession.getUser();
    if (saved?.role === 'customer') setCurrentUser({ ...saved, displayName: saved.name, emailVerified: true });
    setAuthReady(true);
  }, []);

  // A server-confirmed revoked/expired Customer session clears the UI immediately.
  // Network outages do not emit this event and therefore do not sign the Customer out.
  useEffect(() => {
    const handleSessionExpired = () => {
      setCurrentUser(null);
      setCustomerProfile(null);
      setCachedOrders({});
      setWalletTransactions({});
      setMyFeedbacks({});
      setDeliveryPartners({});
      setCartItems([]);
      ordersHydratedRef.current = false;
      try { localStorage.removeItem(CART_STORAGE_KEY); } catch { /* storage may be unavailable */ }
      showToast('Your session is no longer valid. Please sign in again.', 'info');
    };
    window.addEventListener('chutki-customer-session-expired', handleSessionExpired);
    return () => window.removeEventListener('chutki-customer-session-expired', handleSessionExpired);
  }, [showToast]);

  useEffect(() => {
    if (!currentUser?.uid) return;
    let cancelled = false;
    let inFlight = false;
    const syncCustomer = async () => {
      // Avoid full D1 bootstrap reads while the app is backgrounded or offline.
      // The visibility/online listeners below trigger an immediate refresh on return.
      if (inFlight || cancelled || document.visibilityState !== 'visible' || !navigator.onLine) return;
      inFlight = true;
      try {
        const snapshot = await getCustomerBootstrap();
        if (cancelled) return;
        const profile = snapshot.profile as CustomerProfile;
        setCustomerProfile(profile);
        setStores(snapshot.stores as Record<string, Store>);
        setAllMenus(snapshot.menus as Record<string, Record<string, Omit<MenuItem, 'itemId' | 'storeId'>>>);
        setCachedOrders(snapshot.orders as Record<string, Omit<OrderRecord, 'orderId'>>);
        setWalletTransactions(snapshot.walletTransactions as unknown as Record<string, WalletTransaction>);
        setSettings((prev) => ({ ...DEFAULT_ADMIN_SETTINGS, ...prev, ...(snapshot.settings as Partial<AdminSettings>) }));
        const extra = snapshot as CustomerBootstrap & {
          deliveryPartners?: Record<string, DeliveryPartner>;
          feedbacks?: Record<string, FeedbackItem>;
        };
        setDeliveryPartners(extra.deliveryPartners || {});
        setMyFeedbacks(extra.feedbacks || {});
        ordersHydratedRef.current = true;
      } catch (error) {
        if (!cancelled && error instanceof Error && /401|403|session/i.test(error.message)) {
          cloudflareSession.clear();
          setCurrentUser(null);
        } else if (!cancelled) {
          const message = error instanceof Error ? error.message : 'Unknown catalog sync error';
          if (message !== lastCatalogSyncErrorRef.current) {
            lastCatalogSyncErrorRef.current = message;
            showToast(`Catalog sync failed: ${message}`, 'danger');
          }
        }
      } finally {
        inFlight = false;
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void syncCustomer();
    };
    const onOnline = () => void syncCustomer();
    void syncCustomer();
    const timer = window.setInterval(() => void syncCustomer(), 15000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      ordersHydratedRef.current = false;
    };
  }, [currentUser?.uid]);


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
        store.suspended !== true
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
    (storeId: string, itemId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (!activeUid) return;
      const key = `${storeId}___${itemId}`;
      const currentlyFav = Boolean(customerProfile?.favorites?.[key]);
      triggerHaptic(currentlyFav ? 'tap' : 'favorite');

      void customerAction('favorite_item', { key, enabled: !currentlyFav })
        .then(() => {
          showToast(
            currentlyFav ? 'Removed from Favorites' : '❤️ Added to Favorites!',
            'info'
          );
        })
        .catch(() => {
          showToast('Could not update favorites. Try again.', 'danger');
        });
    },
    [activeUid, customerProfile?.favorites, showToast]
  );

  const toggleFavoriteStore = useCallback(
    (storeId: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      if (!activeUid || !storeId) return;
      const currentlyFav = Boolean(customerProfile?.favoriteStores?.[storeId]);
      const storeName = stores[storeId]?.name || 'Store';
      triggerHaptic(currentlyFav ? 'tap' : 'favorite');

      void customerAction('favorite_store', { storeId, enabled: !currentlyFav })
        .then(() => {
          showToast(
            currentlyFav
              ? `Removed ${storeName} from Saved Stores`
              : `❤️ ${storeName} saved to Favourite Stores!`,
            'info'
          );
        })
        .catch(() => {
          showToast('Could not update saved stores. Try again.', 'danger');
        });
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
      await customerAction('activate_plus', { amount: plusPlanPrice, days: plusValidityDays });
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
            await customerAction('profile_patch', { lat, lng, locationLink: link, address: newAddress });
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
  const handleSaveProfile = (nameRaw: string, phoneRaw: string, addressRaw: string) => {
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
    const updates: Partial<CustomerProfile> = {
      name,
      phone,
      address,
      updatedAt: Date.now(),
    };
    if (detectedLat && detectedLng) {
      updates.lat = detectedLat;
      updates.lng = detectedLng;
      updates.locationLink = detectedLocationLink;
    }

    if (currentUser) {
      void customerAction('profile_patch', updates as Record<string, unknown>)
        .then(() => showToast('Profile saved!', 'success'))
        .catch(() => showToast('Could not save profile. Please retry.', 'danger'));
    }
  };

  // Place Order
  const checkFamGatewayPaymentStatus = async (gatewayOrderId: string) => {
    if (!gatewayOrderId || checkingFamGatewayOrderId) return;
    setCheckingFamGatewayOrderId(gatewayOrderId);
    try {
      const result = await customerAction('famgateway_verify', { gatewayOrderId });
      const status = String(result.status || 'PENDING').toUpperCase();
      if (status === 'TXN_SUCCESS') {
        showToast('✅ FamGateway payment verified by Chutki server.', 'success');
        setFamGatewayCheckout((prev) => prev && prev.gatewayOrderId === gatewayOrderId ? { ...prev, status: 'verified' } : prev);
      } else if (status === 'AMOUNT_MISMATCH' || status === 'UTR_CONFLICT') {
        showToast('FamGateway reference or amount mismatch. Order is not marked paid; contact support.', 'danger');
      } else if (status === 'EXPIRED' || status === 'TXN_FAILURE') {
        showToast('FamGateway payment session expired or failed. Order is not marked paid.', 'danger');
      } else {
        showToast('FamGateway payment is still pending server confirmation. Do not pay twice.', 'info');
      }
      const refreshed = await getCustomerBootstrap();
      setCustomerProfile(refreshed.profile as CustomerProfile);
      setStores(refreshed.stores as Record<string, Store>);
      setAllMenus(refreshed.menus as Record<string, Record<string, Omit<MenuItem, 'itemId' | 'storeId'>>>);
      setCachedOrders(refreshed.orders as Record<string, Omit<OrderRecord, 'orderId'>>);
      setWalletTransactions(refreshed.walletTransactions as unknown as Record<string, WalletTransaction>);
      setSettings((prev) => ({ ...DEFAULT_ADMIN_SETTINGS, ...prev, ...(refreshed.settings as Partial<AdminSettings>) }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not verify FamGateway payment status.', 'danger');
    } finally {
      setCheckingFamGatewayOrderId(null);
    }
  };

  const handlePlaceOrder = async (payload: {
    address: string;
    phone: string;
    paymentMode: 'COD' | 'UPI' | 'CARD' | 'WALLET' | 'PAYTM' | 'FAMGATEWAY';
    utr: string;
    screenshotData: string;
    appliedDiscount: number;
    appliedCouponCode: string;
    riderTip: number;
    deliverySlot: string;
    cardHolderName?: string;
    cardNumber?: string;
    cardExpiry?: string;
    cardCvv?: string;
  }) => {
    if (isPlacingOrder || !activeUid) return;
    if (maintenanceMode && !maintenanceAccessGranted) {
      triggerHaptic('error');
      showToast(`🚧 ${maintenanceMessage}`, 'danger');
      return;
    }
    if (cartItems.length === 0) {
      triggerHaptic('error');
      setIsCheckoutOpen(false);
      showToast('Cart is empty!', 'danger');
      return;
    }

    // Reconcile client cart against live catalog prices to block price tampering
    const {
      safeCart: verifiedCartItems,
      tamperedCount,
      removedCount,
    } = reconcileCartWithCatalog(cartItems, stores, allMenus);
    if (tamperedCount > 0 || removedCount > 0) {
      triggerHaptic('error');
      setCartItems(verifiedCartItems);
      showToast(
        '🛡️ Item availability or prices changed—your basket has been synced. Please review and place order again.',
        'danger'
      );
      return;
    }

    for (const item of verifiedCartItems) {
      const st = stores[item.storeId];
      if (!st || st.approved !== true || st.suspended === true || st.isOpen === false) {
        triggerHaptic('error');
        showToast(
          `🔴 "${item.storeName}" abhi closed hai! Checkout se closed store ke items hatayein.`,
          'danger'
        );
        return;
      }
      const menuProd = allMenus[item.storeId]?.[item.itemId];
      if (!menuProd || menuProd.available === false || menuProd.adminApproved !== true) {
        triggerHaptic('error');
        showToast(`⚠️ "${item.name}" abhi available nahi hai.`, 'danger');
        return;
      }
      const stockInfo = getProductStockInfo(menuProd);
      if (enforceStockLimits && stockInfo.isOutOfStock) {
        triggerHaptic('error');
        showToast(`⚠️ "${item.name}" is Out of Stock! Remove it to continue.`, 'danger');
        return;
      }
      if (enforceStockLimits && stockInfo.count !== null && item.qty > stockInfo.count) {
        triggerHaptic('error');
        showToast(
          `⚠️ Only ${stockInfo.count} unit${stockInfo.count > 1 ? 's' : ''} of "${item.name}" available in stock.`,
          'danger'
        );
        return;
      }
    }

    const subtotalCheck = verifiedCartItems.reduce(
      (acc, curr) => acc + curr.price * curr.qty,
      0
    );
    if (minOrderAmount > 0 && subtotalCheck < minOrderAmount) {
      triggerHaptic('error');
      showToast(`Minimum order ₹${minOrderAmount} hai!`, 'danger');
      return;
    }

    const paymentDisabled =
      (payload.paymentMode === 'COD' && !allowCod) ||
      (payload.paymentMode === 'UPI' && !allowUpi) ||
      (payload.paymentMode === 'PAYTM' && !allowPaytmGateway) ||
      (payload.paymentMode === 'FAMGATEWAY' && !allowFamGateway) ||
      (payload.paymentMode === 'CARD' && !allowCardPayment) ||
      (payload.paymentMode === 'WALLET' && !allowWalletPayment);
    if (paymentDisabled) {
      triggerHaptic('error');
      showToast(
        `${payload.paymentMode} payment is currently disabled by Admin. Please choose another method.`,
        'danger'
      );
      return;
    }

    const address = sanitizeInputBounded(payload.address, 220);
    const phone = payload.phone.replace(/\D/g, '').slice(0, 10);
    const utr = payload.utr.replace(/\D/g, '').slice(0, 12);

    if (address.length < 6) {
      triggerHaptic('error');
      showToast('Poora delivery address enter karein!', 'danger');
      return;
    }
    if (!isValidIndianMobile(phone)) {
      triggerHaptic('error');
      showToast('Valid 10-digit mobile number enter karein!', 'danger');
      return;
    }
    if (payload.paymentMode === 'UPI') {
      const knownUtrs = collectKnownUtrs(cachedOrders, localUsedUtrs);
      const utrCheck = validateUpiUtr(utr, knownUtrs);
      if (!utrCheck.valid) {
        triggerHaptic('error');
        showToast(
          utrCheck.reason || 'Enter a valid 12-digit UPI UTR number!',
          'danger'
        );
        return;
      }
      if (payload.screenshotData) {
        const shotCheck = validateScreenshotPayload(payload.screenshotData);
        if (!shotCheck.valid) {
          triggerHaptic('error');
          showToast(shotCheck.reason || 'Invalid payment screenshot format.', 'danger');
          return;
        }
      }
    }

    let cardLast4 = '';
    if (payload.paymentMode === 'CARD') {
      const cardCheck = validatePaymentCard({
        holderName: payload.cardHolderName || '',
        cardNumber: payload.cardNumber || '',
        expiry: payload.cardExpiry || '',
        cvv: payload.cardCvv || '',
      });
      if (!cardCheck.valid) {
        triggerHaptic('error');
        showToast(cardCheck.reason || 'Enter valid card details!', 'danger');
        return;
      }
      cardLast4 = cardCheck.last4 || '';
    }

    // Group & calculate net payable using catalog-verified prices
    const storeBatches: Record<
      string,
      { storeName: string; items: CartItem[]; subtotal: number }
    > = {};
    let totalItemsSubtotal = 0;
    verifiedCartItems.forEach((item) => {
      const sId = item.storeId || 'general';
      if (!storeBatches[sId]) {
        storeBatches[sId] = {
          storeName: item.storeName || 'Store',
          items: [],
          subtotal: 0,
        };
      }
      storeBatches[sId].items.push(item);
      storeBatches[sId].subtotal += item.price * item.qty;
      totalItemsSubtotal += item.price * item.qty;
    });

    let totalStoreDiscount = 0;
    Object.entries(storeBatches).forEach(([sId, batch]) => {
      const st = stores[sId];
      if (!st) return;
      const pct = Number(st.storeDiscountPercent || 0);
      const minOrd = Number(st.storeDiscountMinOrder || 0);
      if (pct > 0 && batch.subtotal >= minOrd) {
        totalStoreDiscount += Math.round((batch.subtotal * pct) / 100);
      }
    });

    const isFreeDelivery =
      (allowChutkiPlus && isPlusActive) || totalItemsSubtotal >= freeDeliveryMinOrder;
    const delCharge = isFreeDelivery ? 0 : baseDeliveryCharge;
    const activeHandling = handlingFee > 0 ? handlingFee : 0;
    const cleanTip = allowRiderTip
      ? Math.max(0, Math.min(500, Math.round(Number(payload.riderTip || 0))))
      : 0;
    const deliverySlot = allowScheduledDelivery
      ? sanitizeInputBounded(payload.deliverySlot || 'EXPRESS_15', 60)
      : 'EXPRESS_15';
    const targetCouponCode = (cmsCouponCode || 'GOSSAIGAON20').trim().toUpperCase();
    const targetCouponDiscount = cmsCouponDiscount > 0 ? cmsCouponDiscount : 20;
    const targetCouponMinOrder = cmsCouponMinOrder > 0 ? cmsCouponMinOrder : 100;
    const submittedCouponCode = (payload.appliedCouponCode || '').trim().toUpperCase();
    const isCouponValid =
      allowCoupons &&
      Number(payload.appliedDiscount || 0) > 0 &&
      submittedCouponCode === targetCouponCode &&
      totalItemsSubtotal >= targetCouponMinOrder;
    const effectiveCouponDiscount = isCouponValid ? targetCouponDiscount : 0;
    const effectiveCouponCode = isCouponValid ? submittedCouponCode : '';
    const netPayableTotal = Math.max(
      1,
      totalItemsSubtotal +
        delCharge +
        activeHandling +
        cleanTip -
        totalStoreDiscount -
        effectiveCouponDiscount
    );

    const cashbackEligibleAmount = Math.max(
      0,
      totalItemsSubtotal - totalStoreDiscount - effectiveCouponDiscount
    );
    const cashbackEarned = allowCashback
      ? calculateOrderCashback(
          cashbackEligibleAmount,
          payload.paymentMode,
          cashbackPercent
        )
      : 0;

    if (payload.paymentMode === 'WALLET') {
      const curBal = Number(customerProfile?.walletBalance || 0);
      if (curBal < netPayableTotal) {
        triggerHaptic('error');
        showToast(
          `Insufficient Wallet balance (Need ₹${netPayableTotal.toFixed(0)})!`,
          'danger'
        );
        return;
      }
    }

    const fraudCheck = evaluateOrderFraudShield({
      orders: cachedOrders,
      totalAmount: netPayableTotal,
      paymentMode: payload.paymentMode,
      customerBlocked: customerProfile?.blocked === true,
      spamScore: customerProfile?.spamScore,
      strictAntiScamShield,
      codMaxOrderAmount,
      maxActiveOrdersPerUser,
      blockCodForFlaggedUsers,
      spamAutoBlockThreshold,
    });
    if (fraudCheck.block && fraudCheck.reason) {
      triggerHaptic('error');
      showToast(fraudCheck.reason, 'danger');
      return;
    }

    const spamCheck = evaluateSpamRisk(
      cachedOrders,
      netPayableTotal,
      payload.paymentMode
    );
    if (spamCheck.block && spamCheck.reason) {
      triggerHaptic('error');
      showToast(spamCheck.reason, 'danger');
      return;
    }

    const checkoutFingerprint = JSON.stringify({
      items: verifiedCartItems.map((item) => ({ storeId: item.storeId, itemId: item.itemId, qty: item.qty })),
      address, phone, paymentMode: payload.paymentMode, utr,
      lat: detectedLat, lng: detectedLng, locationLink: detectedLocationLink,
      deliverySlot, riderTip: cleanTip, couponCode: effectiveCouponCode,
      expectedTotalPaise: Math.round(netPayableTotal * 100),
    });
    let checkoutAttempt: { fingerprint: string; key: string } | null = null;
    try {
      const rawAttempt = localStorage.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
      if (rawAttempt) checkoutAttempt = JSON.parse(rawAttempt) as { fingerprint: string; key: string };
    } catch { /* Ignore invalid local checkout state */ }
    if (!checkoutAttempt || checkoutAttempt.fingerprint !== checkoutFingerprint || !checkoutAttempt.key) {
      const key = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `checkout_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      checkoutAttempt = { fingerprint: checkoutFingerprint, key };
      try { localStorage.setItem(CHECKOUT_ATTEMPT_STORAGE_KEY, JSON.stringify(checkoutAttempt)); } catch {}
    }

    setIsPlacingOrder(true);

    try {
      if (payload.paymentMode === 'CARD') {
        throw new Error('Card gateway checkout is not yet available on the Cloudflare backend. Please choose UPI, COD or Wallet.');
      }
      const checkout = await customerAction('checkout', {
        items: verifiedCartItems.map((item) => ({
          storeId: item.storeId,
          itemId: item.itemId,
          qty: item.qty,
        })),
        address,
        phone,
        paymentMode: payload.paymentMode,
        utr,
        idempotencyKey: checkoutAttempt.key,
        lat: detectedLat,
        lng: detectedLng,
        locationLink: detectedLocationLink,
        deliverySlot,
        riderTip: cleanTip,
        couponCode: effectiveCouponCode,
        expectedTotalPaise: Math.round(netPayableTotal * 100),
      });

      if (payload.paymentMode === 'PAYTM') {
        // Orders are created as pending first; Paytm status must be verified by
        // the Worker before any order is marked paid.
        try {
          const payment = await customerAction('paytm_init', {
            groupId: String(checkout.groupId || ''),
          }) as unknown as PaytmCheckoutInit;
          if (!payment.gatewayOrderId || !payment.txnToken || !payment.mid || !payment.pgDomain) {
            throw new Error('Paytm did not return a complete checkout session.');
          }
          await loadPaytmCheckoutScript(payment.pgDomain, payment.mid);
          const paytmCheckout = window.Paytm?.CheckoutJS;
          if (!paytmCheckout) throw new Error('Paytm CheckoutJS is unavailable.');

          let verificationInFlight = false;
          const verifyPaytmOnServer = () => {
            if (verificationInFlight) return;
            verificationInFlight = true;
            void customerAction('paytm_verify', { gatewayOrderId: payment.gatewayOrderId })
              .then(async (result) => {
                const status = String(result.status || 'PENDING').toUpperCase();
                if (status === 'TXN_SUCCESS') {
                  showToast('✅ Paytm payment verified by Chutki server.', 'success');
                } else if (status === 'TXN_FAILURE') {
                  showToast('Paytm payment failed. Order is not marked paid.', 'danger');
                } else if (status === 'AMOUNT_MISMATCH') {
                  showToast('Payment amount mismatch. Contact Chutki support; do not retry payment.', 'danger');
                } else {
                  showToast('Paytm payment is pending server confirmation. Do not pay again yet.', 'info');
                }
                const refreshed = await getCustomerBootstrap();
                setCustomerProfile(refreshed.profile as CustomerProfile);
                setStores(refreshed.stores as Record<string, Store>);
                setAllMenus(refreshed.menus as Record<string, Record<string, Omit<MenuItem, 'itemId' | 'storeId'>>>);
                setCachedOrders(refreshed.orders as Record<string, Omit<OrderRecord, 'orderId'>>);
                setWalletTransactions(refreshed.walletTransactions as unknown as Record<string, WalletTransaction>);
                setSettings((prev) => ({ ...DEFAULT_ADMIN_SETTINGS, ...prev, ...(refreshed.settings as Partial<AdminSettings>) }));
              })
              .catch((error: unknown) => {
                showToast(
                  error instanceof Error ? `Payment status check failed: ${error.message}` : 'Payment status is still pending.',
                  'info'
                );
              })
              .finally(() => { verificationInFlight = false; });
          };

          const config: PaytmCheckoutConfig = {
            root: '',
            flow: 'DEFAULT',
            data: {
              orderId: payment.gatewayOrderId,
              token: payment.txnToken,
              tokenType: 'TXN_TOKEN',
              amount: payment.amount,
            },
            merchant: { redirect: true },
            handler: {
              notifyMerchant: (eventName) => {
                if (eventName === 'APP_CLOSED' || eventName === 'SESSION_EXPIRED' || eventName === 'CHECK_ORDER_STATUS') {
                  verifyPaytmOnServer();
                }
              },
              transactionStatus: () => {
                try { window.Paytm?.CheckoutJS.close(); } catch { /* checkout may already be closed */ }
                verifyPaytmOnServer();
              },
            },
          };
          await paytmCheckout.init(config);
          paytmCheckout.invoke();
        } catch (paymentError) {
          // The order batch already exists and remains pending. Avoid creating a
          // second order or showing a false paid/success message.
          const message = paymentError instanceof Error ? paymentError.message : 'Paytm checkout could not open.';
          showToast(`Order created but Paytm did not start: ${message}. Check Orders before retrying.`, 'danger');
        }
      }
      if (payload.paymentMode === 'FAMGATEWAY') {
        // Payment is created after the order exists. Only Worker-side verification
        // can change payment_status to verified.
        try {
          const payment = await customerAction('famgateway_init', {
            groupId: String(checkout.groupId || ''),
          }) as unknown as FamGatewayCheckoutInit;
          const safeCheckoutUrl = new URL(String(payment.checkoutUrl || ''));
          const safeQrUrl = new URL(String(payment.qrUrl || ''));
          if (!payment.gatewayOrderId ||
              safeCheckoutUrl.protocol !== 'https:' ||
              !['famgateway.in', 'www.famgateway.in'].includes(safeCheckoutUrl.hostname) ||
              safeCheckoutUrl.pathname !== '/pay.php' ||
              safeQrUrl.protocol !== 'https:' ||
              !['famgateway.in', 'www.famgateway.in'].includes(safeQrUrl.hostname) ||
              safeQrUrl.pathname !== '/api/qr-image.php') {
            throw new Error('FamGateway did not return a valid secure checkout session.');
          }
          setFamGatewayCheckout(payment);
        } catch (paymentError) {
          const message = paymentError instanceof Error ? paymentError.message : 'FamGateway checkout could not start.';
          showToast(`Order created but FamGateway did not start: ${message}. Check Orders before retrying.`, 'danger');
        }
      }

      if (payload.paymentMode === 'UPI') recordUsedUtr(utr);
      try { localStorage.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY); } catch {}
      setCartItems([]);
      setIsCheckoutOpen(false);
      setMenuStoreId(null);
      switchNav('orders');
      triggerHaptic('success');
      const serverCashback = payload.paymentMode === 'PAYTM' || payload.paymentMode === 'FAMGATEWAY' ? 0 : Number(checkout.cashbackPaise || 0) / 100;
      if (payload.paymentMode === 'PAYTM') {
        showToast('Paytm checkout started. Chutki will confirm payment from Paytm server; order stays pending until verified.', 'info');
      } else if (payload.paymentMode === 'FAMGATEWAY') {
        showToast('FamGateway payment session created. Complete the UPI payment in the secure checkout window below; order stays pending until verified.', 'info');
      } else if (serverCashback > 0) {
        showToast(`🎉 Order placed! ₹${serverCashback} cashback credited to Wallet.`, 'success');
      } else {
        showToast('Order placed successfully. Order details are syncing from Cloudflare.', 'success');
      }
      pushNotification(
        {
          id: `placed_${String(checkout.groupId || Date.now())}`,
          title: '🛍️ Order Placed!',
          body: `Your order from ${Object.keys(storeBatches).length} store(s) is scheduled. Delivery PIN: ${String(checkout.deliveryOtp || 'shown in order details')}.`,
          tag: `gb-order-${String(checkout.groupId || Date.now())}`,
          type: 'ORDER',
          targetTab: 'orders',
          createdAt: Date.now(),
          read: false,
        },
        true
      );
    } catch (err) {
      triggerHaptic('error');
      showToast(
        'Error: ' + (err instanceof Error ? err.message : 'Order failed'),
        'danger'
      );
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
      await customerAction('deposit_request', { amount: cleanAmt, utr: cleanUtr, screenshot: screenshotData || '' });
      recordRateLimitedAction(actionRateHistoryRef.current, 'DEPOSIT');
      recordUsedUtr(cleanUtr);
      setIsDepositOpen(false);
      showToast('✅ Deposit request sent to Admin for verification!', 'success');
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
      await customerAction('withdraw_request', { amount: amt, upiId });
      lastWithdrawAtRef.current = Date.now();
      setIsWithdrawOpen(false);
      showToast('✅ Withdrawal request submitted to Admin!', 'success');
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
      await customerAction('tip_order', { orderId: primaryOrder.orderId, amount: cleanTip, payVia });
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
      await customerAction('refund_request', { orderId: order.orderId, reason: cleanReason, method, note: cleanNote });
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
      await customerAction('feedback', { subject: cleanSubject, message: cleanMessage });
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
      await Promise.all(targetGroup.orders.map((o) =>
        customerAction('cancel_order', { orderId: o.orderId, reason: cleanReason })
      ));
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
    try {
      localStorage.removeItem(CART_STORAGE_KEY);
    } catch {
      // Ignore
    }
    setCustomerProfile(null);
    setCachedOrders({});
    setWalletTransactions({});
    setMyFeedbacks({});
    if (currentUser) {
      cloudflareSession.clear();
      setCurrentUser(null);
    }
    triggerHaptic('tap');
    showToast('👋 Signed out successfully.', 'info');
  };

  // 30-Day Auto-deletion compliance check
  useEffect(() => {
    if (!customerProfile) return;
    const status = checkAccount30DayAutoDeleteStatus(customerProfile);
    if (!status.isScheduled || !status.isExpired) return;
    let cancelled = false;
    void (async () => {
      // D1 account erasure is intentionally not performed by the client; retain financial audit records.
      if (cancelled) return;
      handleLogout();
      showToast('Your scheduled deletion period elapsed. Contact support to complete verified account erasure.', 'info');
    })();
    return () => {
      cancelled = true;
    };
  }, [customerProfile, activeUid, showToast]);

  const handleScheduleAccountDelete = useCallback(async () => {
    if (!activeUid) return;
    const nowTs = Date.now();
    try {
      await customerAction('schedule_delete');
      triggerHaptic('warning');
      showToast(
        '⏳ Account deletion request recorded. Contact support to complete erasure; automatic data purge is not active yet.',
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
    const nowTs = Date.now();
    try {
      await customerAction('cancel_delete');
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

  const handleEnablePush = async () => {
    const res = await enablePushNotifications();
    showToast(res.message, res.granted ? 'success' : 'info');
  };

  const handleSendTestPush = async () => {
    const res = await sendTestPush();
    showToast(res.message, res.granted ? 'success' : 'info');
  };

  const handleSendPasswordReset = async () => {
    const email = String(currentUser?.email || '').trim().toLowerCase();
    if (!email) throw new Error('Your account email is not available. Sign in again and retry.');
    await requestCustomerPasswordReset(email);
    showToast('Password reset code requested. Check your email inbox and Spam folder; the code expires in 10 minutes.', 'info');
  };

  const handleConfirmPasswordReset = async (code: string, newPassword: string) => {
    const email = String(currentUser?.email || '').trim().toLowerCase();
    if (!email) throw new Error('Your account email is not available. Sign in again and retry.');
    await resetCustomerPassword(email, code, newPassword);
    showToast('Password changed successfully. Please sign in again with your new password.', 'success');
    handleLogout();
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

        {maintenanceMode && !maintenanceAccessGranted && (
          <div id="maintenance-banner">🚧 {maintenanceMessage}</div>
        )}

        {authReady && !isLoggedIn && (
          <AuthScreen
            brandName={settings.appBrandName || 'Chutki'}
            allowReferrals={allowReferrals}
            referrerBonus={referrerBonus}
            refereeBonus={refereeBonus}
            showToast={showToast}
            onAuthSuccess={(user) => setCurrentUser({ ...user, displayName: user.name, emailVerified: true })}
            onDetectedGps={(lat, lng, link) => {
              setDetectedLat(lat);
              setDetectedLng(lng);
              setDetectedLocationLink(link);
            }}
            detectedLat={detectedLat}
            detectedLng={detectedLng}
            detectedLocationLink={detectedLocationLink}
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
          <React.Suspense fallback={<div role="status" aria-live="polite" className="tab-loading">Loading your orders…</div>}>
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
            isCheckingPaytmStatus={checkingPaytmOrderId !== null}
            onCheckPaytmStatus={(gatewayOrderId) => {
              if (checkingPaytmOrderId) return;
              setCheckingPaytmOrderId(gatewayOrderId);
              void customerAction('paytm_verify', { gatewayOrderId })
                .then(async (result) => {
                  const status = String(result.status || 'PENDING').toUpperCase();
                  if (status === 'TXN_SUCCESS') showToast('✅ Paytm payment verified by server.', 'success');
                  else if (status === 'TXN_FAILURE') showToast('Paytm payment failed. Order is not marked paid.', 'danger');
                  else if (status === 'AMOUNT_MISMATCH') showToast('Paytm amount mismatch. Contact support; do not retry.', 'danger');
                  else showToast('Paytm still reports pending. Check again later; do not pay twice.', 'info');
                  const refreshed = await getCustomerBootstrap();
                  setCustomerProfile(refreshed.profile as CustomerProfile);
                  setCachedOrders(refreshed.orders as Record<string, Omit<OrderRecord, 'orderId'>>);
                  setWalletTransactions(refreshed.walletTransactions as unknown as Record<string, WalletTransaction>);
                })
                .catch((error: unknown) => showToast(
                  error instanceof Error ? error.message : 'Could not check Paytm payment status.',
                  'danger'
                ))
                .finally(() => setCheckingPaytmOrderId(null));
            }}
            isCheckingFamGatewayStatus={checkingFamGatewayOrderId !== null}
            onCheckFamGatewayStatus={(gatewayOrderId) => void checkFamGatewayPaymentStatus(gatewayOrderId)}
          />
          </React.Suspense>
        )}

        {activeTab === 'wallet' && (
          <React.Suspense fallback={<div role="status" aria-live="polite" className="tab-loading">Loading your wallet…</div>}>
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
          </React.Suspense>
        )}

        {activeTab === 'profile' && (
          <React.Suspense fallback={<div role="status" aria-live="polite" className="tab-loading">Loading your profile…</div>}>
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
            onSendPasswordReset={handleSendPasswordReset}
            onConfirmPasswordReset={handleConfirmPasswordReset}
            onLogout={handleLogout}
            onScheduleAccountDelete={() => void handleScheduleAccountDelete()}
            onCancelAccountDelete={() => void handleCancelAccountDelete()}
          />
          </React.Suspense>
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
          isPlusActive={isPlusActive}
          allowChutkiPlus={allowChutkiPlus}
          plusPlanPrice={plusPlanPrice}
          allowCashback={allowCashback}
          cashbackPercent={cashbackPercent}
          allowRiderTip={allowRiderTip}
          riderTipOptions={riderTipOptions}
          allowScheduledDelivery={allowScheduledDelivery}
          customDeliverySlots={customDeliverySlots}
          allowCod={allowCod}
          allowUpi={allowUpi}
          allowPaytmGateway={allowPaytmGateway}
          allowFamGateway={allowFamGateway}
          allowCardPayment={allowCardPayment}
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

        {famGatewayCheckout && (
          <div
            role="presentation"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 2200,
              background: 'rgba(15,23,42,0.72)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '16px',
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="famgateway-checkout-title"
              style={{
                width: '100%',
                maxWidth: '420px',
                maxHeight: '90vh',
                overflowY: 'auto',
                background: '#fff',
                color: '#0f172a',
                borderRadius: '18px',
                padding: '20px',
                boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
                textAlign: 'center',
              }}
            >
              <h3 id="famgateway-checkout-title" style={{ margin: '0 0 6px', fontWeight: 900 }}>
                Complete FamPay UPI Payment
              </h3>
              <p style={{ fontSize: '0.82rem', color: '#64748b', margin: '0 0 12px' }}>
                Pay the exact amount shown. Do not close this Chutki screen until you have returned from checkout.
              </p>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#15803d', marginBottom: '12px' }}>
                ₹{Number(famGatewayCheckout.payableAmount || 0).toFixed(2)}
              </div>
              {famGatewayCheckout.qrUrl && (
                <img
                  src={famGatewayCheckout.qrUrl}
                  alt="FamGateway dynamic UPI QR code"
                  style={{ width: 'min(72vw, 240px)', height: 'auto', borderRadius: '12px', border: '1px solid #e2e8f0', padding: '8px' }}
                />
              )}
              {famGatewayCheckout.expiresAt && (
                <p style={{ fontSize: '0.72rem', color: '#64748b', margin: '8px 0' }}>
                  QR session expires: {famGatewayCheckout.expiresAt}
                </p>
              )}
              <a
                href={famGatewayCheckout.checkoutUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-primary"
                style={{ display: 'block', width: '100%', marginTop: '12px' }}
              >
                Open Secure FamGateway Checkout
              </a>
              <a
                href={famGatewayCheckout.upiIntent}
                className="btn btn-outline"
                style={{ display: 'block', width: '100%', marginTop: '8px' }}
              >
                Open UPI App
              </a>
              <button
                type="button"
                className="btn btn-outline"
                style={{ width: '100%', marginTop: '12px' }}
                disabled={checkingFamGatewayOrderId !== null}
                onClick={() => void checkFamGatewayPaymentStatus(famGatewayCheckout.gatewayOrderId)}
              >
                {checkingFamGatewayOrderId === famGatewayCheckout.gatewayOrderId ? 'Verifying with server…' : 'Check Payment Status'}
              </button>
              <p style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '9px' }}>
                Chutki confirms payment directly with FamGateway. A pending payment is never shown as paid.
              </p>
              <button
                type="button"
                className="btn btn-outline"
                style={{ width: '100%', marginTop: '4px' }}
                onClick={() => setFamGatewayCheckout(null)}
              >
                Close
              </button>
            </div>
          </div>
        )}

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

      {maintenanceLocked && (
        <div
          id="maintenance-access-gate"
          role="dialog"
          aria-modal="true"
          aria-labelledby="maintenance-access-title"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 100000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
            background: 'rgba(3, 7, 18, 0.98)',
            color: '#f8fafc',
            textAlign: 'center',
          }}
        >
          <div style={{ width: '100%', maxWidth: '420px' }}>
            <div style={{ fontSize: '3rem', marginBottom: '12px' }}>🚧</div>
            <h2 id="maintenance-access-title" style={{ fontSize: '1.35rem', fontWeight: 900, marginBottom: '10px' }}>
              Chutki is under maintenance
            </h2>
            <p style={{ color: '#cbd5e1', fontSize: '0.9rem', lineHeight: 1.6, marginBottom: '22px' }}>
              {maintenanceMessage}
            </p>
            <p style={{ color: '#94a3b8', fontSize: '0.78rem', marginBottom: '18px' }}>
              Only customers approved by Admin can use the app while maintenance is active.
            </p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
                Check Access Again
              </button>
              <button type="button" className="btn btn-outline" style={{ color: '#fff', borderColor: '#64748b' }} onClick={handleLogout}>
                Sign Out
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
