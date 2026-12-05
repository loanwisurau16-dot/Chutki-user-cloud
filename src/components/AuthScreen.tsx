import React, { useEffect, useState } from 'react';
import {
  CloudflareApiError,
  customerLogin,
  customerRegister,
  resendCustomerVerification,
  requestCustomerPasswordReset,
  resetCustomerPassword,
  verifyCustomerEmail,
  type CloudflareUser,
} from '../services/cloudflareApi';
import { isValidIndianMobile } from '../utils/bazarLogic';
import {
  evaluatePasswordStrength,
  getAuthLockoutRemainingSec,
  mapAuthErrorSafe,
  recordAuthAttemptState,
  sanitizeInputBounded,
  type AuthAttemptState,
} from '../utils/security';
import { triggerHaptic } from '../utils/haptics';
import { PWAInstallButton } from './PWAControls';

const GOOGLE_WEB_CLIENT_ID =
  '396740286096-qpdnc5g4ja1jv7p7i04dns4or9dvpc3n.apps.googleusercontent.com';

const AUTH_GUARD_KEY = 'gb_auth_guard';

function loadAuthGuard(): AuthAttemptState {
  try {
    const raw = localStorage.getItem(AUTH_GUARD_KEY);
    if (!raw) return { failedCount: 0, lockedUntil: 0, lockoutTier: 0 };
    const parsed = JSON.parse(raw) as Partial<AuthAttemptState>;
    return {
      failedCount: Math.max(0, Number(parsed.failedCount || 0)),
      lockedUntil: Math.max(0, Number(parsed.lockedUntil || 0)),
      lockoutTier: Math.max(0, Number(parsed.lockoutTier || 0)),
    };
  } catch {
    return { failedCount: 0, lockedUntil: 0, lockoutTier: 0 };
  }
}

function saveAuthGuard(state: AuthAttemptState): void {
  try {
    localStorage.setItem(AUTH_GUARD_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

interface AuthScreenProps {
  brandName: string;
  allowReferrals: boolean;
  referrerBonus: number;
  refereeBonus: number;
  showToast: (msg: string, type?: 'success' | 'danger' | 'info') => void;
  onDetectedGps: (lat: number, lng: number, link: string) => void;
  detectedLat: number | null;
  detectedLng: number | null;
  detectedLocationLink: string;
  onAuthSuccess: (user: CloudflareUser) => void;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  brandName,
  allowReferrals,
  referrerBonus,
  refereeBonus,
  showToast,
  onDetectedGps,
  detectedLat,
  detectedLng,
  detectedLocationLink,
  onAuthSuccess,
}) => {
  const [authTab, setAuthTab] = useState<'login' | 'signup'>('login');
  const [authError, setAuthError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [authFlow, setAuthFlow] = useState<'form' | 'verify-email' | 'reset-password'>('form');
  const [pendingEmail, setPendingEmail] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');

  // Login fields
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPwd, setShowLoginPwd] = useState(false);
  const [authGuard, setAuthGuard] = useState<AuthAttemptState>(loadAuthGuard);
  const [lockoutSec, setLockoutSec] = useState<number>(() =>
    getAuthLockoutRemainingSec(loadAuthGuard())
  );

  // Signup fields
  const [signupName, setSignupName] = useState('');
  const [signupEmail, setSignupEmail] = useState('');
  const [signupPhone, setSignupPhone] = useState('');
  const [signupAddress, setSignupAddress] = useState('');
  const [signupReferral, setSignupReferral] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [showSignupPwd, setShowSignupPwd] = useState(false);

  useEffect(() => {
    const rem = getAuthLockoutRemainingSec(authGuard);
    setLockoutSec(rem);
    if (rem <= 0) return;
    const timer = setInterval(() => {
      const nextRem = getAuthLockoutRemainingSec(authGuard);
      setLockoutSec(nextRem);
      if (nextRem <= 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [authGuard]);

  const handleToggleAuthTab = (type: 'login' | 'signup') => {
    setAuthError('');
    setAuthFlow('form');
    setAuthTab(type);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const remaining = getAuthLockoutRemainingSec(authGuard);
    if (remaining > 0) {
      setAuthError(`Too many failed attempts. Try again in ${remaining}s.`);
      return;
    }

    const email = sanitizeInputBounded(loginEmail, 120);
    if (!email || !loginPassword) {
      setAuthError('Enter your email and password.');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await customerLogin(email, loginPassword);
      onAuthSuccess(result.user);
      const reset = recordAuthAttemptState(authGuard, true);
      setAuthGuard(reset);
      saveAuthGuard(reset);
    } catch (err) {
      if (err instanceof CloudflareApiError && err.code === 'EMAIL_VERIFICATION_REQUIRED') {
        setPendingEmail(email);
        setVerificationCode('');
        setAuthFlow('verify-email');
        try {
          await resendCustomerVerification(email);
          showToast('Verification code requested. Check your inbox and spam folder.', 'info');
        } catch (resendErr) {
          setAuthError(mapAuthErrorSafe(resendErr, 'login'));
        }
        return;
      }
      const nextGuard = recordAuthAttemptState(authGuard, false);
      setAuthGuard(nextGuard);
      saveAuthGuard(nextGuard);
      const nextLock = getAuthLockoutRemainingSec(nextGuard);
      if (nextLock > 0) {
        setAuthError(
          `Account login temporarily locked for ${nextLock}s after repeated failed attempts.`
        );
      } else {
        setAuthError(mapAuthErrorSafe(err, 'login'));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleForgotPassword = async () => {
    setAuthError('');
    const email = sanitizeInputBounded(loginEmail, 120).toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setAuthError('Enter your registered email address first, then tap Forgot Password.');
      return;
    }
    setIsSubmitting(true);
    try {
      await requestCustomerPasswordReset(email);
      setPendingEmail(email);
      setResetCode('');
      setResetNewPassword('');
      setAuthFlow('reset-password');
      showToast('If an eligible Customer account exists, the system will try to send a reset code. Check inbox and spam; resend limits apply.', 'info');
    } catch (err) {
      triggerHaptic('error');
      setAuthError(mapAuthErrorSafe(err, 'login'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const email = sanitizeInputBounded(pendingEmail, 120).toLowerCase();
    const code = verificationCode.replace(/\D/g, '').slice(0, 6);
    if (!email || !/^\d{6}$/.test(code)) {
      setAuthError('Enter the 6-digit code sent to your email.');
      return;
    }
    setIsSubmitting(true);
    try {
      const user = await verifyCustomerEmail(email, code);
      triggerHaptic('success');
      showToast('Email verified. Welcome to Chutki!', 'success');
      onAuthSuccess(user);
    } catch (err) {
      triggerHaptic('error');
      setAuthError(mapAuthErrorSafe(err, 'login'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResendVerification = async () => {
    const email = sanitizeInputBounded(pendingEmail, 120).toLowerCase();
    if (!email) return;
    setAuthError('');
    setIsSubmitting(true);
    try {
      await resendCustomerVerification(email);
      showToast('Resend request received. The server applies a 1-minute cooldown and hourly limit; check inbox and spam.', 'info');
    } catch (err) {
      setAuthError(mapAuthErrorSafe(err, 'login'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const email = sanitizeInputBounded(pendingEmail, 120).toLowerCase();
    const code = resetCode.replace(/\D/g, '').slice(0, 6);
    if (!email || !/^\d{6}$/.test(code)) {
      setAuthError('Enter the 6-digit password reset code.');
      return;
    }
    if (resetNewPassword.length < 10 || resetNewPassword.length > 128) {
      setAuthError('New password must be at least 10 characters.');
      return;
    }
    setIsSubmitting(true);
    try {
      await resetCustomerPassword(email, code, resetNewPassword);
      setLoginEmail(email);
      setLoginPassword('');
      setAuthFlow('form');
      setAuthTab('login');
      setResetCode('');
      setResetNewPassword('');
      showToast('Password reset successfully. Sign in with your new password.', 'success');
    } catch (err) {
      setAuthError(mapAuthErrorSafe(err, 'login'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDetectSignupGPS = () => {
    if (!navigator.geolocation) {
      showToast('GPS unavailable.', 'danger');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        const link = `https://www.google.com/maps?q=${lat},${lng}`;
        onDetectedGps(lat, lng, link);
        try {
          const resp = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`
          );
          const data = (await resp.json()) as { display_name?: string };
          setSignupAddress(
            data?.display_name
              ? sanitizeInputBounded(
                  data.display_name.split(',').slice(0, 3).join(', '),
                  180
                )
              : 'Gossaigaon Town'
          );
        } catch {
          setSignupAddress('Gossaigaon Town');
        }
        showToast('📍 GPS Attached!', 'success');
      },
      (err) => showToast('GPS Error: ' + err.message, 'danger'),
      { enableHighAccuracy: true, timeout: 12000 }
    );
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const name = sanitizeInputBounded(signupName, 80);
    const email = sanitizeInputBounded(signupEmail, 120);
    const phone = signupPhone.replace(/\D/g, '').slice(0, 10);
    const address = sanitizeInputBounded(signupAddress, 200);
    const refCodeInput = sanitizeInputBounded(signupReferral.toUpperCase(), 16);

    if (name.length < 2) {
      setAuthError('Enter your full name.');
      return;
    }
    if (!isValidIndianMobile(phone)) {
      setAuthError('Enter valid 10-digit mobile number!');
      return;
    }
    if (address.length < 5) {
      setAuthError('Enter complete delivery address!');
      return;
    }
    if (refCodeInput && !/^GB[A-Z0-9]{4,10}$/.test(refCodeInput)) {
      setAuthError('Invalid referral code format (e.g. GB123456).');
      return;
    }
    const pwdCheck = evaluatePasswordStrength(signupPassword);
    if (!pwdCheck.valid) {
      setAuthError(pwdCheck.reason || 'Choose a stronger password.');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await customerRegister({
        name, email, password: signupPassword, phone, address,
        lat: detectedLat, lng: detectedLng, locationLink: detectedLocationLink,
        referralCode: refCodeInput,
      });
      if (result.user && result.token) {
        onAuthSuccess(result.user);
        triggerHaptic('success');
        showToast('Account created successfully!', 'success');
      } else {
        setPendingEmail(result.email || email);
        setVerificationCode('');
        setAuthFlow('verify-email');
        if (result.verificationEmailSent) {
          showToast('6-digit verification code sent. Check your inbox and spam folder.', 'success');
        } else {
          setAuthError(result.message || 'Account created. Email delivery could not be confirmed; use Resend Code.');
        }
      }
    } catch (err) {
      setAuthError(mapAuthErrorSafe(err, 'signup'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setAuthError('Google sign-in is temporarily unavailable during Cloudflare account migration. Please use email and password.');
  };

  const pwdStrength = evaluatePasswordStrength(signupPassword);

  return (
    <div id="auth-screen">
      <div className="auth-screen-inner">
        <div style={{ textAlign: 'center', marginBottom: '1.25rem' }}>
          <div
            style={{
              width: '88px',
              height: '88px',
              borderRadius: '22px',
              overflow: 'hidden',
              margin: '0 auto 0.75rem',
              boxShadow: '0 8px 20px rgba(12, 131, 31, 0.22)',
              background: '#029b02',
            }}
          >
            <img
              src="/assets/aistudio/IMG-20261115-WA0008_6f19703a.jpg"
              alt={`${brandName} Logo`}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                transform: 'scale(1.04)',
                display: 'block',
              }}
            />
          </div>
          <h1
            style={{ fontSize: '1.75rem', fontWeight: 900, letterSpacing: '-0.5px' }}
            id="auth-brand-title"
          >
            {brandName}
          </h1>
          <p style={{ fontSize: '0.84rem', color: 'var(--text-muted)', fontWeight: 600 }}>
            Ek chutki mein ghar tak • 15-Mins Express
          </p>
        </div>

        {authFlow === 'form' && (
        <div className="auth-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={authTab === 'login'}
            className={`auth-tab ${authTab === 'login' ? 'active' : ''}`}
            id="tab-login-btn"
            onClick={() => handleToggleAuthTab('login')}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={authTab === 'signup'}
            className={`auth-tab ${authTab === 'signup' ? 'active' : ''}`}
            id="tab-signup-btn"
            onClick={() => handleToggleAuthTab('signup')}
          >
            Create Account
          </button>
        </div>
        )}

        {authFlow === 'verify-email' ? (
          <form id="verify-email-code-form" onSubmit={handleVerifyEmail}>
            <div className="form-group">
              <label htmlFor="verify-email-address">Verification Email</label>
              <input id="verify-email-address" className="form-input" value={pendingEmail} readOnly />
            </div>
            <div className="form-group">
              <label htmlFor="verify-email-code">6-Digit Verification Code</label>
              <input
                id="verify-email-code"
                className="form-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="000000"
                maxLength={6}
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
              />
            </div>
            <button type="submit" disabled={isSubmitting || verificationCode.length !== 6} className="btn btn-primary">
              {isSubmitting ? 'Verifying...' : 'Verify Email & Continue'}
            </button>
            <button type="button" disabled={isSubmitting} className="btn btn-outline" style={{ marginTop: '8px', width: '100%' }} onClick={() => void handleResendVerification()}>
              Resend Code
            </button>
            <button type="button" disabled={isSubmitting} className="btn btn-outline" style={{ marginTop: '8px', width: '100%' }} onClick={() => { setAuthFlow('form'); setAuthTab('login'); setAuthError(''); }}>
              Back to Sign In
            </button>
          </form>
        ) : authFlow === 'reset-password' ? (
          <form id="reset-password-code-form" onSubmit={handleResetPassword}>
            <div className="form-group">
              <label htmlFor="reset-password-email">Account Email</label>
              <input id="reset-password-email" className="form-input" value={pendingEmail} readOnly />
            </div>
            <div className="form-group">
              <label htmlFor="reset-password-code">6-Digit Reset Code</label>
              <input
                id="reset-password-code"
                className="form-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="000000"
                maxLength={6}
                value={resetCode}
                onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="reset-new-password">New Password (10+ characters)</label>
              <input
                id="reset-new-password"
                className="form-input"
                type="password"
                autoComplete="new-password"
                minLength={10}
                maxLength={128}
                value={resetNewPassword}
                onChange={(e) => setResetNewPassword(e.target.value)}
                required
              />
            </div>
            <button type="submit" disabled={isSubmitting || resetCode.length !== 6 || resetNewPassword.length < 10} className="btn btn-primary">
              {isSubmitting ? 'Resetting Password...' : 'Reset Password'}
            </button>
            <button type="button" disabled={isSubmitting} className="btn btn-outline" style={{ marginTop: '8px', width: '100%' }} onClick={() => { setAuthFlow('form'); setAuthTab('login'); setAuthError(''); }}>
              Back to Sign In
            </button>
          </form>
        ) : authTab === 'login' ? (
          <form id="login-form" onSubmit={handleLogin}>
            {lockoutSec > 0 && (
              <div className="security-alert-banner" role="status">
                <i className="fa-solid fa-shield-halved" aria-hidden="true" />
                <span>
                  Too many wrong password attempts. Login locked for {lockoutSec}s.
                </span>
              </div>
            )}
            <div className="form-group">
              <label htmlFor="login-email">Email Address</label>
              <input
                type="email"
                id="login-email"
                className="form-input"
                placeholder="user@gmail.com"
                autoComplete="email"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="login-password">Password</label>
              <div className="password-input-wrap">
                <input
                  type={showLoginPwd ? 'text' : 'password'}
                  id="login-password"
                  className="form-input"
                  placeholder="••••••••"
                  autoComplete="current-password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="password-eye-btn"
                  aria-label={showLoginPwd ? 'Hide password' : 'Show password'}
                  onClick={() => setShowLoginPwd((v) => !v)}
                >
                  <i
                    className={showLoginPwd ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye'}
                    aria-hidden="true"
                  />
                </button>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '6px' }}>
                <button
                  type="button"
                  id="btn-forgot-password"
                  disabled={isSubmitting}
                  onClick={() => void handleForgotPassword()}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: 'var(--brand-green)',
                    fontSize: '0.76rem',
                    fontWeight: 800,
                    cursor: 'pointer',
                  }}
                >
                  Forgot Password?
                </button>
              </div>
            </div>
            <button
              type="submit"
              disabled={isSubmitting || lockoutSec > 0}
              className="btn btn-primary"
              style={{ marginTop: '0.5rem' }}
            >
              {lockoutSec > 0
                ? `Locked (${lockoutSec}s)`
                : isSubmitting
                  ? 'Signing In...'
                  : 'Continue to App'}
            </button>
          </form>
        ) : (
          <form id="signup-form" onSubmit={handleSignup}>
            <div className="form-group">
              <label htmlFor="signup-name">Full Name</label>
              <input
                type="text"
                id="signup-name"
                className="form-input"
                placeholder="Rahul Roy"
                value={signupName}
                onChange={(e) => setSignupName(e.target.value)}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="signup-email">Email Address</label>
              <input
                type="email"
                id="signup-email"
                className="form-input"
                placeholder="name@email.com"
                autoComplete="email"
                value={signupEmail}
                onChange={(e) => setSignupEmail(e.target.value)}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="signup-phone">10-Digit Mobile Number</label>
              <input
                type="tel"
                id="signup-phone"
                className="form-input"
                placeholder="9876543210"
                maxLength={10}
                value={signupPhone}
                onChange={(e) => setSignupPhone(e.target.value.replace(/\D/g, ''))}
                required
              />
            </div>
            <div className="form-group">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '4px',
                }}
              >
                <label htmlFor="signup-address" style={{ margin: 0 }}>
                  Delivery Address in Gossaigaon
                </label>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={handleDetectSignupGPS}
                >
                  <i className="fa-solid fa-location-crosshairs" /> GPS
                </button>
              </div>
              <input
                type="text"
                id="signup-address"
                className="form-input"
                placeholder="Station Road, Gossaigaon"
                value={signupAddress}
                onChange={(e) => setSignupAddress(e.target.value)}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="signup-referral">Referral Code (Optional)</label>
              <input
                type="text"
                id="signup-referral"
                className="form-input"
                style={{ textTransform: 'uppercase' }}
                placeholder="e.g. GB123456"
                value={signupReferral}
                onChange={(e) => setSignupReferral(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="signup-password">Create Password (10+ chars, letters & numbers)</label>
              <div className="password-input-wrap">
                <input
                  type={showSignupPwd ? 'text' : 'password'}
                  id="signup-password"
                  className="form-input"
                  placeholder="••••••••"
                  autoComplete="new-password"
                  minLength={10}
                  maxLength={128}
                  value={signupPassword}
                  onChange={(e) => setSignupPassword(e.target.value)}
                  required
                />
                <button
                  type="button"
                  className="password-eye-btn"
                  aria-label={showSignupPwd ? 'Hide password' : 'Show password'}
                  onClick={() => setShowSignupPwd((v) => !v)}
                >
                  <i
                    className={showSignupPwd ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye'}
                    aria-hidden="true"
                  />
                </button>
              </div>
              {signupPassword.length > 0 && (
                <div
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: 800,
                    marginTop: '4px',
                    color:
                      pwdStrength.score === 3
                        ? 'var(--brand-green)'
                        : pwdStrength.score === 2
                          ? '#b45309'
                          : 'var(--danger)',
                  }}
                >
                  Strength: {pwdStrength.label}
                  {pwdStrength.reason ? ` — ${pwdStrength.reason}` : ''}
                </div>
              )}
            </div>
            <button
              type="submit"
              disabled={isSubmitting}
              className="btn btn-primary"
              style={{ marginTop: '0.5rem' }}
            >
              {isSubmitting ? 'Creating Account...' : 'Create Verified Account'}
            </button>
          </form>
        )}

        {authError && (
          <div
            id="auth-error"
            role="alert"
            style={{
              color: 'var(--danger)',
              fontSize: '0.82rem',
              textAlign: 'center',
              marginTop: '10px',
              fontWeight: 700,
            }}
          >
            {authError}
          </div>
        )}

        {authFlow === 'form' && (
        <>
        <div className="auth-divider" aria-hidden="true">
          <span>OR</span>
        </div>

        <button
          type="button"
          id="btn-google-signin"
          data-testid="google-signin-btn"
          className="auth-google-btn"
          disabled={true}
          onClick={() => void handleGoogleSignIn()}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            <path
              fill="#4285F4"
              d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
            />
            <path
              fill="#34A853"
              d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.22 1.18-3.24 0-5.99-2.19-6.97-5.14H1.03v3.14C3.04 21.17 7.19 24 12 24Z"
            />
            <path
              fill="#FBBC05"
              d="M5.03 14.03A7.22 7.22 0 0 1 4.65 12c0-.71.13-1.4.38-2.03V6.83H1.03A11.98 11.98 0 0 0 0 12c0 1.94.46 3.77 1.03 5.17l4-3.14Z"
            />
            <path
              fill="#EA4335"
              d="M12 4.83c1.8 0 3.41.62 4.68 1.83l3.51-3.51C18.07 1.19 15.3 0 12 0 7.19 0 3.04 2.83 1.03 6.83l4 3.14c.98-2.95 3.73-5.14 6.97-5.14Z"
            />
          </svg>
          <span>Google sign-in temporarily unavailable</span>
        </button>
        </>
        )}

        <PWAInstallButton />
      </div>
    </div>
  );
};

interface EmailVerificationScreenProps {
  brandName: string;
  userEmail: string;
  isChecking: boolean;
  isResending: boolean;
  resendCooldownSec: number;
  statusMessage: string;
  statusError: string;
  onCheckVerified: () => void;
  onResendVerification: () => void;
  onLogout: () => void;
}

export const EmailVerificationScreen: React.FC<EmailVerificationScreenProps> = ({
  brandName,
  userEmail,
  isChecking,
  isResending,
  resendCooldownSec,
  statusMessage,
  statusError,
  onCheckVerified,
  onResendVerification,
  onLogout,
}) => {
  return (
    <div
      id="email-verify-screen"
      data-testid="email-verify-screen"
      role="dialog"
      aria-modal="true"
      aria-labelledby="email-verify-title"
    >
      <div className="verify-email-card">
        <div
          style={{
            width: '64px',
            height: '64px',
            borderRadius: '16px',
            overflow: 'hidden',
            margin: '0 auto 0.75rem',
            boxShadow: '0 6px 16px rgba(12, 131, 31, 0.2)',
            background: '#029b02',
          }}
        >
          <img
            src="/assets/aistudio/IMG-20261115-WA0008_6f19703a.jpg"
            alt={`${brandName} Logo`}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              transform: 'scale(1.04)',
              display: 'block',
            }}
          />
        </div>

        <span className="verify-email-badge">{brandName}</span>

        <h1 id="email-verify-title" className="verify-email-title">
          Verify Your Email Address
        </h1>

        <p className="verify-email-desc">
          We sent a verification link to{' '}
          <strong className="verify-email-address">{userEmail || 'your email'}</strong>.
          Open your inbox (or spam folder), click the link, then tap continue below.
        </p>

        {statusMessage && (
          <div className="verify-email-status success" role="status">
            <i className="fa-solid fa-circle-check" aria-hidden="true" />
            <span>{statusMessage}</span>
          </div>
        )}

        {statusError && (
          <div className="verify-email-status error" role="alert">
            <i className="fa-solid fa-triangle-exclamation" aria-hidden="true" />
            <span>{statusError}</span>
          </div>
        )}

        <div className="verify-email-actions">
          <button
            type="button"
            id="btn-check-email-verified"
            data-testid="check-email-verified-btn"
            className="btn btn-primary"
            disabled={isChecking}
            onClick={onCheckVerified}
          >
            {isChecking ? (
              <>
                <i className="fa-solid fa-spinner fa-spin" aria-hidden="true" /> Checking
                Status...
              </>
            ) : (
              <>
                <i className="fa-solid fa-shield-check" aria-hidden="true" /> I&apos;ve
                Verified, Continue
              </>
            )}
          </button>

          <button
            type="button"
            id="btn-resend-verification-email"
            data-testid="resend-verification-btn"
            className="btn btn-outline"
            disabled={isResending || resendCooldownSec > 0}
            onClick={onResendVerification}
          >
            {isResending ? (
              'Sending Email...'
            ) : resendCooldownSec > 0 ? (
              `Resend Link in ${resendCooldownSec}s`
            ) : (
              <>
                <i className="fa-solid fa-paper-plane" aria-hidden="true" /> Resend
                Verification Email
              </>
            )}
          </button>

          <button
            type="button"
            id="btn-verify-signout"
            className="btn btn-outline"
            style={{ color: 'var(--danger)', borderColor: '#fecaca' }}
            onClick={onLogout}
          >
            <i className="fa-solid fa-arrow-right-from-bracket" aria-hidden="true" />{' '}
            Use Different Account
          </button>
        </div>
      </div>
    </div>
  );
};
