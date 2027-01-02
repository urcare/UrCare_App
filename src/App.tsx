import React, { useState, useEffect, useCallback, Suspense, lazy } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { UserHealthProfile, UserAccount } from './types';
import { AuthScreen } from './components/AuthScreen';
import { Dashboard } from './components/Dashboard';
import { ThemeProvider } from './context/ThemeContext';
import { LanguageProvider } from './context/LanguageContext';
import { AIConsentGate } from './components/AIConsentGate';
import { AttachmentViewer } from './components/AttachmentViewer';
import { SplashIntro } from './components/SplashIntro';
import { AiUseConfirmHost } from './components/AiUseConfirm';

/** The post-onboarding organs / body-map screen — off for now, kept for later. */
const ENABLE_BODY_MAP_AFTER_ONBOARDING = false;
import { loadAccountState } from './utils/accountState';
import { getCurrentSession, onAuthStateChange, fetchProfileBundle, upsertProfile, verifySessionUser, signOutUser, completeNativeOAuthSignIn, getAccessStatus, AccessStatus, captureReferralFromUrl, claimStoredReferral, captureAddFromUrl } from './utils/supabase';
import { lazyComponent, PageLoader } from './utils/lazyComponent';
import { initAnalytics } from './utils/analytics';
import { captureQrFromUrl, claimQrVisit, getWaitingForm, WaitingForm } from './utils/intake';
import { IntakeWelcome } from './components/IntakeWelcome';

// Loaded only when first opened (smaller, faster app start).
const OnboardingFlow = lazyComponent<typeof import('./components/OnboardingFlow')['OnboardingFlow']>(() => import('./components/OnboardingFlow'), 'OnboardingFlow', <PageLoader />);
const WowCelebration = lazyComponent<typeof import('./components/WowCelebration')['WowCelebration']>(() => import('./components/WowCelebration'), 'WowCelebration');
const AccessFlow = lazyComponent<typeof import('./components/AccessFlow')['AccessFlow']>(() => import('./components/AccessFlow'), 'AccessFlow', <PageLoader />);

// A referral link (?ref=CODE) and a scanned profile QR (?add=@name) are
// remembered as soon as the app opens.
captureReferralFromUrl();
captureAddFromUrl();
captureQrFromUrl();

// The 3D body map pulls in three.js + react-three-fiber/drei — a sizeable
// chunk that only the post-onboarding screen needs, so it's loaded lazily
// instead of bloating every other screen's initial bundle.
const BodyMapScreen = lazy(() => import('./components/BodyMapScreen').then((m) => ({ default: m.BodyMapScreen })));

function MainApp() {
  const [profile, setProfile] = useState<UserHealthProfile | null>(null);
  const [account, setAccount] = useState<UserAccount | null>(null);
  const [showWowCelebration, setShowWowCelebration] = useState(false);
  const [showBodyMap, setShowBodyMap] = useState(false);
  const [isInitialized, setIsInitialized] = useState(false);
  // Surfaced on AuthScreen if the native Google sign-in flow (see below)
  // completes but fails — so a failure is visible instead of just silently
  // landing back here with no explanation.
  const [nativeAuthError, setNativeAuthError] = useState<string | null>(null);

  // Usage analytics for the admin panel (page views + clicks, device/IP/
  // location) — the admin panel itself is a completely separate bundle
  // (admin-main.tsx) and is never tracked by this.
  useEffect(() => { initAnalytics(); }, []);

  const loadFromSession = useCallback(async (userId: string, email: string) => {
    // Per-account saved state (language, cart, onboarding draft, …) first,
    // so screens that read it on mount already see this account's values.
    await loadAccountState().catch(() => {});
    const bundle = await fetchProfileBundle(userId, email);
    setAccount(bundle.account);
    setProfile(bundle.profile);
  }, []);

  // Restore the real Supabase session on load, and react to sign-in/out anywhere
  // in the app (including the redirect back from Google OAuth).
  useEffect(() => {
    let active = true;

    (async () => {
      const session = await getCurrentSession();
      if (active && session?.user) {
        // The cached local session can still look valid even after the
        // account was deleted straight from Supabase — verify against the
        // server before trusting it, so a deleted user's stale session is
        // signed out to the auth screen instead of falling through to
        // onboarding (which is what "authenticated, but no profile found"
        // otherwise looks identical to).
        const verifiedUser = await verifySessionUser();
        if (!active) return;
        if (verifiedUser) {
          await loadFromSession(verifiedUser.id, verifiedUser.email);
        } else {
          await signOutUser();
          if (active) {
            setAccount(null);
            setProfile(null);
          }
        }
      }
      if (active) setIsInitialized(true);
    })();

    const subscription = onAuthStateChange((session) => {
      if (!active) return;
      if (session?.user) {
        loadFromSession(session.user.id, session.user.email || '');
      } else {
        setAccount(null);
        setProfile(null);
      }
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [loadFromSession]);

  // Native-only: Google sign-in runs in a real browser tab, not this WebView
  // (see signInWithGoogle in utils/supabase.ts) — this is what catches it
  // coming back via the app's custom URL scheme and completes the session.
  // The onAuthStateChange subscription above then picks it up exactly like
  // any other sign-in, so nothing else needs a native-specific code path.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const finishSignIn = async (url: string) => {
      if (!url.startsWith('org.urcare.app://auth-callback')) return;
      const { error } = await completeNativeOAuthSignIn(url);
      // A failure here is otherwise invisible — the app just falls back to
      // AuthScreen with no explanation, which reads as "it sent me back to
      // signup for no reason." Surface the real reason instead.
      if (error) setNativeAuthError(error);
    };

    // Android can (and often does) kill this app's process in the
    // background while the separate browser tab handles the Google login —
    // when that happens, the OAuth redirect arrives as this app's COLD
    // START launch URL rather than a live appUrlOpen event, so both paths
    // are checked.
    CapacitorApp.getLaunchUrl().then((result) => {
      if (result?.url) finishSignIn(result.url);
    });

    let listenerHandle: { remove: () => void } | undefined;
    CapacitorApp.addListener('appUrlOpen', ({ url }) => { finishSignIn(url); }).then((handle) => { listenerHandle = handle; });
    return () => { listenerHandle?.remove(); };
  }, []);

  // Paywall (new accounts): checked once a profile exists, re-checked on demand.
  const [access, setAccess] = useState<AccessStatus | null>(null);
  const refreshAccess = useCallback(() => { getAccessStatus().then(setAccess); }, []);
  // Credit whoever's link brought this (new) account here.
  useEffect(() => { if (account?.uid) { claimStoredReferral(); claimQrVisit(); } }, [account?.uid]);
  // The treatment form from urcare.org, if this person filled it: undefined while
  // checking, null when there is none.
  const [waitingForm, setWaitingForm] = useState<WaitingForm | null | undefined>(undefined);
  useEffect(() => {
    setWaitingForm(undefined);
    if (!account?.uid) return;
    let live = true;
    getWaitingForm().then((f) => { if (live) setWaitingForm(f); });
    return () => { live = false; };
  }, [account?.uid]);
  useEffect(() => {
    if (account && profile) refreshAccess();
    else setAccess(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.uid, !!profile]);

  const handleOnboardingComplete = async (completedProfile: UserHealthProfile, registeredAccount: UserAccount) => {
    await upsertProfile(registeredAccount.uid, completedProfile);
    setProfile(completedProfile);
    setAccount(registeredAccount);
    // The organs / body-map screen (BodyMapScreen) is switched off for now —
    // onboarding goes straight to the celebration/plan-ready screen. To bring
    // it back, set ENABLE_BODY_MAP_AFTER_ONBOARDING to true.
    if (ENABLE_BODY_MAP_AFTER_ONBOARDING) setShowBodyMap(true);
    else setShowWowCelebration(true);
  };

  const handleUpdateProfile = async (updatedProfile: UserHealthProfile) => {
    setProfile(updatedProfile);
    if (!account) return;
    const { error } = await upsertProfile(account.uid, updatedProfile);
    // Never let a failed save look like it worked — the change would be gone
    // on the next refresh.
    if (error) {
      console.error('Could not save profile:', error);
      window.alert('Your changes could not be saved. Please check your internet connection and try again.');
      return;
    }
    // Every saved change (Edit Profile, Detailed Health Assessment, settings,
    // targets…) can change the plan — its conditions or its timings — so any
    // open Plan / Home screen refetches it now that the save has landed.
    window.dispatchEvent(new Event('urcare:daily-plan-changed'));
  };

  const handleUpdateAccount = (updatedAccount: UserAccount) => {
    setAccount(updatedAccount);
  };

  const handleResetOnboarding = () => {
    setProfile(null);
    setAccount(null);
    setShowWowCelebration(false);
    setShowBodyMap(false);
  };

  if (!isInitialized) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] text-emerald-600 flex items-center justify-center">
        <div className="w-9 h-9 rounded-full border-3 border-emerald-600 border-t-transparent animate-spin" />
      </div>
    );
  }

  // 2. Auth Flow: If user is not authenticated yet, show Login & Sign Up Screen at the start!
  if (!account) {
    return (
      <AuthScreen
        externalError={nativeAuthError}
      />
    );
  }

  // 2b. Already filled the treatment form on urcare.org -> offer those answers.
  // New accounts wait for this check, so onboarding never opens and then jumps.
  if (waitingForm) {
    return (
      <IntakeWelcome
        form={waitingForm}
        hasProfile={!!profile}
        onUsed={async () => { await loadFromSession(account.uid, account.email); setWaitingForm(null); }}
        onSkip={() => setWaitingForm(null)}
      />
    );
  }
  if (!profile && waitingForm === undefined) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] text-emerald-600 flex items-center justify-center">
        <div className="w-9 h-9 rounded-full border-3 border-emerald-600 border-t-transparent animate-spin" />
      </div>
    );
  }

  // 3. Personalized 3D Body Map — its own screen, right after onboarding,
  //    before the celebration/plan-ready screen.
  if (profile && account && showBodyMap) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen bg-[#F8FAFC] text-emerald-600 flex items-center justify-center">
            <div className="w-9 h-9 rounded-full border-3 border-emerald-600 border-t-transparent animate-spin" />
          </div>
        }
      >
        <BodyMapScreen
          profile={profile}
          onNext={() => {
            setShowBodyMap(false);
            setShowWowCelebration(true);
          }}
        />
      </Suspense>
    );
  }

  // 4. Wow Celebration Screen post-onboarding
  if (profile && account && showWowCelebration) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] text-zinc-950">
        <WowCelebration
          profile={profile}
          onEnterDashboard={() => setShowWowCelebration(false)}
        />
      </div>
    );
  }

  // 5. New account that hasn't unlocked the app yet -> report + paywall
  if (profile && account && !access) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] text-emerald-600 flex items-center justify-center">
        <div className="w-9 h-9 rounded-full border-3 border-emerald-600 border-t-transparent animate-spin" />
      </div>
    );
  }
  if (profile && account && access && access.required && !access.hasAccess) {
    return (
      <AccessFlow
        profile={profile}
        account={account}
        status={access}
        onRefresh={refreshAccess}
        onSignOut={async () => { await signOutUser(); setProfile(null); setAccount(null); }}
      />
    );
  }

  // 6. User Authenticated with Active Health Profile -> Dashboard
  if (profile && account) {
    return (
      <Dashboard
        profile={profile}
        account={account}
        onUpdateProfile={handleUpdateProfile}
        onUpdateAccount={handleUpdateAccount}
        onResetOnboarding={handleResetOnboarding}
      />
    );
  }

  // 6. User Authenticated without Profile -> Onboarding Flow
  return (
    <OnboardingFlow
      initialAccount={account}
      onComplete={handleOnboardingComplete}
    />
  );
}

export default function App() {
  return (
    <LanguageProvider>
      <ThemeProvider>
        <MainApp />
        <AIConsentGate />
        <AttachmentViewer />
        <SplashIntro />
      {/* "Once a week" popup before any UrCare AI feature (works on every screen) */}
      <AiUseConfirmHost />
      </ThemeProvider>
    </LanguageProvider>
  );
}
