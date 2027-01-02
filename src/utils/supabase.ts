import { createClient, SupabaseClient, Session } from '@supabase/supabase-js';
import { Capacitor } from '@capacitor/core';
import { ensureAIConsent, AI_CONSENT_DECLINED_MESSAGE } from './aiConsent';
import { flushAccountStateNow, clearAccountStateCache, getCachedAccountState, saveAccountState } from './accountState';
import { Browser } from '@capacitor/browser';
import { Preferences } from '@capacitor/preferences';
import {
  UserHealthProfile, UserAccount, DailyLog, MealItem,
  FeedbackSubmission, Order, Prescription, DoctorContact,
  MedicalReportAnalysis, Product, UserReview, CalculatedPlan,
  GoalType, GenderType, ActivityLevel, GoalPace, AppNotification, ActivityLogEntry, CustomPlanStep,
  AdminUserFile, UserPersonalizedPlan, FamilyMember, ChatThread, ChatMessage, QueueEntry, CareTeamStatus,
} from '../types';
import { calculateNutritionPlan } from './calculator';

const env = typeof import.meta !== 'undefined' ? (import.meta as any).env || {} : {};
const supabaseUrl = env.VITE_SUPABASE_URL || '';
const supabaseAnonKey = env.VITE_SUPABASE_ANON_KEY || '';

let supabaseClient: SupabaseClient | null = null;

// Android's WebView localStorage is NOT reliable across the round trip a
// native Google sign-in takes (WebView → real browser tab → back) — the OS
// is free to reclaim the app's process while that browser tab is open, and
// on return the PKCE "code verifier" gotrue-js stashed in localStorage can
// simply be gone, surfacing as "invalid flow state, no valid flow state
// found" even though every URL/redirect in the flow was correct. Real
// documented Capacitor+Supabase issue — the fix is to back auth storage
// with @capacitor/preferences (native SharedPreferences/UserDefaults)
// instead, which survives exactly that. On web it's a drop-in no-op: its
// web implementation is just localStorage under the hood.
const capacitorPreferencesStorage = {
  getItem: async (key: string) => (await Preferences.get({ key })).value,
  setItem: async (key: string, value: string) => { await Preferences.set({ key, value }); },
  removeItem: async (key: string) => { await Preferences.remove({ key }); },
};

export function getSupabaseClient(): SupabaseClient | null {
  if (!supabaseClient && supabaseUrl && supabaseAnonKey) {
    try {
      supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          flowType: 'pkce',
          storage: capacitorPreferencesStorage,
          // On native, the OAuth redirect never actually lands back in this
          // WebView (Google forces the flow into a real system browser tab —
          // see signInWithGoogle below) — it comes back in via a custom URL
          // scheme deep link instead, handled explicitly by
          // completeNativeOAuthSignIn (called from App.tsx's appUrlOpen
          // listener). Auto-detecting a session from window.location would
          // just be inert there, so it's only enabled on web.
          detectSessionInUrl: !Capacitor.isNativePlatform(),
        },
      });
    } catch (e) {
      console.warn('Supabase initialization failed:', e);
    }
  }
  return supabaseClient;
}

export function isSupabaseConfigured(): boolean {
  return !!(supabaseUrl && supabaseAnonKey);
}

// ============================================================================
// AUTH — real Supabase Auth (Google OAuth + email/password). No mock accounts,
// no Firebase. The session Supabase keeps in the browser is just an auth
// token, not application data — every real record lives in Postgres.
// ============================================================================

export async function signInWithGoogle(): Promise<{ error?: string }> {
  return signInWithOAuthProvider('google');
}

/** Sign in with Apple — offered on iOS, where App Review Guideline 4.8
 *  expects it alongside Google sign-in. Same native/browser flow as Google;
 *  needs the Apple provider enabled in Supabase (Authentication → Providers). */
export async function signInWithApple(): Promise<{ error?: string }> {
  return signInWithOAuthProvider('apple');
}

/** Whether this sign-in provider is switched on in the Supabase project
 *  (Authentication → Providers). If it's off, Supabase answers the OAuth
 *  request with a bare JSON error — in the native app that shows up as a
 *  blank/garbled browser tab — so it's checked first and reported clearly.
 *  Unknown (network failure) counts as enabled, so a flaky check never
 *  blocks a working sign-in. */
export async function isAuthProviderEnabled(provider: 'google' | 'apple', unknownMeans = true): Promise<boolean> {
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/settings`, { headers: { apikey: supabaseAnonKey } });
    if (!res.ok) return unknownMeans;
    const data = await res.json();
    return data?.external?.[provider] !== false;
  } catch {
    return unknownMeans;
  }
}

async function signInWithOAuthProvider(provider: 'google' | 'apple'): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };

  if (!(await isAuthProviderEnabled(provider))) {
    const name = provider === 'google' ? 'Google' : 'Apple';
    return { error: `${name} sign-in isn't available right now. Please sign up or sign in with your email and password.` };
  }

  if (Capacitor.isNativePlatform()) {
    // Google refuses to complete sign-in from inside an embedded WebView
    // (it detects the WebView user agent and blocks it outright), so this
    // has to run in a real browser. skipBrowserRedirect stops the SDK from
    // trying to navigate the WebView itself — instead it hands back the
    // OAuth URL, which we open in an actual browser tab; the custom
    // "org.urcare.app://auth-callback" redirect is what brings the result
    // back into the app (see AndroidManifest's intent-filter + the
    // appUrlOpen listener in App.tsx, which calls completeNativeOAuthSignIn
    // below).
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: 'org.urcare.app://auth-callback',
        skipBrowserRedirect: true,
        // Always show Google's account picker, so a different Gmail can be chosen.
        queryParams: provider === 'google' ? { prompt: 'select_account' } : undefined,
      },
    });
    if (error) return { error: error.message };
    if (data?.url) await Browser.open({ url: data.url });
    return {};
  }

  const { error } = await supabase.auth.signInWithOAuth({
    provider,
    options: {
      redirectTo: window.location.origin,
      queryParams: provider === 'google' ? { prompt: 'select_account' } : undefined,
    },
  });
  return { error: error?.message };
}

/** Finishes the native Google sign-in flow once the OAuth redirect comes
 *  back as a deep link (org.urcare.app://auth-callback?code=...&sb_flow_id=...)
 *  — exchanges that PKCE code for a real session, which fires the same
 *  onAuthStateChange the rest of the app already listens to (see App.tsx),
 *  so nothing else needs to know this happened via a deep link rather than
 *  a normal page load.
 *
 *  exchangeCodeForSession() takes the bare `code` (and, to look up the
 *  right stored PKCE verifier, an explicit `flowId` option) — NOT a whole
 *  URL. Passed a URL, it can't find the flow id there and falls back to
 *  sniffing one out of `window.location.href`, which never actually
 *  becomes this callback URL on native (Android hands the deep link to the
 *  app as an Intent, without ever navigating the WebView to it) — so that
 *  lookup silently comes up empty, surfacing as gotrue's "invalid flow
 *  state, no valid flow state found". Parsing the code/flow id out here
 *  ourselves and passing them explicitly is exactly the pattern
 *  Supabase's own docs show for a server-side callback handler — a native
 *  deep link handler is the same shape of problem. */
export async function completeNativeOAuthSignIn(callbackUrl: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  try {
    // A custom scheme ("org.urcare.app://...") isn't a URL the WHATWG URL
    // parser accepts as-is on every platform — swap in a throwaway https
    // origin just so its query string can be read reliably.
    const parsed = new URL(callbackUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, 'https://placeholder.invalid/'));
    const code = parsed.searchParams.get('code');
    const flowId = parsed.searchParams.get('sb_flow_id') || undefined;
    if (!code) return { error: 'No authorization code found in the sign-in redirect.' };
    const { error } = await supabase.auth.exchangeCodeForSession(code, flowId ? { flowId } : undefined);
    return { error: error?.message };
  } finally {
    // Close the browser tab the OAuth flow ran in, whether it succeeded or not.
    Browser.close().catch(() => {});
  }
}

export async function signInWithEmail(email: string, password: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  return { error: error?.message };
}

export async function signUpWithEmail(email: string, password: string, fullName: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { full_name: fullName } },
  });
  return { error: error?.message };
}

export async function sendPasswordReset(email: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.auth.resetPasswordForEmail(email);
  return { error: error?.message };
}

export async function signOutUser(): Promise<void> {
  const supabase = getSupabaseClient();
  // Save any just-changed cart/onboarding/etc. before the session goes away.
  await flushAccountStateNow().catch(() => {});
  if (supabase) {
    const { error } = await supabase.auth.signOut();
    // A just-deleted account's session can't be revoked on the server —
    // make sure it's at least cleared from this device.
    if (error) await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
  }
  clearAccountStateCache();
}

export async function getCurrentSession(): Promise<Session | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session;
}

/** Network-verifies the session's user still actually exists — unlike
 *  getSession() above, which only reads the locally cached token and has no
 *  way to notice the account was deleted server-side (e.g. removed directly
 *  from the Supabase dashboard) since that cached token can go on looking
 *  valid until it naturally expires. Used once on app load so a stale
 *  session for a deleted account gets signed out to the auth screen instead
 *  of silently falling through to "Begin Onboarding" (no profile found for
 *  that id looks identical to a genuinely new signup otherwise). */
export async function verifySessionUser(): Promise<{ id: string; email: string } | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return null;
  return { id: data.user.id, email: data.user.email || '' };
}

export function onAuthStateChange(callback: (session: Session | null) => void) {
  const supabase = getSupabaseClient();
  if (!supabase) return { unsubscribe: () => {} };
  const { data } = supabase.auth.onAuthStateChange((_event, session) => callback(session));
  return data.subscription;
}

/** Bearer token to attach to server API calls so the backend can verify who's calling. */
export async function getAuthToken(): Promise<string | null> {
  const session = await getCurrentSession();
  return session?.access_token || null;
}

/** fetch() with the caller's real Supabase access token attached — use this for any
 *  /api/* call that needs to know who's calling (requireUser on the server). */
export async function authedFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const token = await getAuthToken();
  return fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
}

// ============================================================================
// PROFILE — maps the real `profiles` + `health_profiles` tables onto the
// app's UserAccount / UserHealthProfile shapes. calculatedPlan is never
// stored — it's derived fresh every time from the canonical stored fields.
// ============================================================================

interface ProfileBundle {
  account: UserAccount;
  profile: UserHealthProfile | null;
}

export async function fetchProfileBundle(userId: string, email: string): Promise<ProfileBundle> {
  const supabase = getSupabaseClient();
  const account: UserAccount = {
    uid: userId,
    email,
    displayName: email.split('@')[0],
    authProvider: 'google',
    supabaseSynced: true,
  };
  if (!supabase) return { account, profile: null };

  const { data: p } = await supabase.from('profiles').select('*').eq('user_id', userId).maybeSingle();
  const { data: hp } = await supabase.from('health_profiles').select('*').eq('user_id', userId).maybeSingle();

  if (p) {
    account.displayName = p.full_name || account.displayName;
    account.email = p.email || account.email;
    account.avatarUrl = p.avatar_url || undefined;
    account.role = p.role === 'admin' ? 'admin' : 'user';
  }

  if (!p || !p.onboarding_completed || !hp) {
    return { account, profile: null };
  }

  const gender = (hp.gender || p.gender || 'other') as GenderType;
  const age = hp.age || p.age || 25;
  const heightCm = hp.height || p.height || 170;
  const currentWeightKg = hp.weight || p.weight || 70;
  const targetWeightKg = hp.target_weight_kg || currentWeightKg;
  const goal = (hp.goal || hp.primary_goals?.[0] || 'improve_health') as GoalType;
  const activityLevel = (hp.activity_level || p.activity_level || 'moderately_active') as ActivityLevel;
  const pace = (hp.pace || 'steady') as GoalPace;

  const calculatedPlan: CalculatedPlan = calculateNutritionPlan(
    gender, age, heightCm, currentWeightKg, targetWeightKg, goal, activityLevel, pace,
  );

  const extra = hp.extra_data || {};

  const profile: UserHealthProfile = {
    id: userId,
    name: p.full_name || '',
    email: p.email || email,
    phone: p.phone || extra.phone || undefined,
    gender,
    age,
    heightCm,
    currentWeightKg,
    targetWeightKg,
    goal,
    activityLevel,
    pace,
    obstacles: extra.obstacles || [],
    dietaryPreference: hp.diet_preference || '',
    medicalConditions: hp.existing_concerns || [],
    calculatedPlan,
    preferences: extra.preferences,
    assessmentData: extra.assessmentData,
    healthDeepDive: extra.healthDeepDive,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };

  return { account, profile };
}

/** Saves a profile photo (already resized/compressed client-side to a data URL). */
export async function updateAvatar(userId: string, dataUrl: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('profiles').update({ avatar_url: dataUrl, updated_at: new Date().toISOString() }).eq('user_id', userId);
  return { error: error?.message };
}

export async function upsertProfile(userId: string, profile: UserHealthProfile): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };

  const { error: pErr } = await supabase.from('profiles').update({
    full_name: profile.name,
    email: profile.email,
    age: profile.age,
    gender: profile.gender,
    height: profile.heightCm,
    weight: profile.currentWeightKg,
    activity_level: profile.activityLevel,
    onboarding_completed: true,
    updated_at: new Date().toISOString(),
  }).eq('user_id', userId);
  if (pErr) return { error: pErr.message };

  const extra_data = {
    // The profiles table has no phone column, so the number lives here
    // (read back below, and by the admin chat's call button).
    phone: profile.phone,
    obstacles: profile.obstacles,
    preferences: profile.preferences,
    assessmentData: profile.assessmentData,
    healthDeepDive: profile.healthDeepDive,
  };

  const { error: hpErr } = await supabase.from('health_profiles').upsert({
    user_id: userId,
    age: profile.age,
    gender: profile.gender,
    height: profile.heightCm,
    weight: profile.currentWeightKg,
    target_weight_kg: profile.targetWeightKg,
    activity_level: profile.activityLevel,
    goal: profile.goal,
    pace: profile.pace,
    diet_preference: profile.dietaryPreference,
    existing_concerns: profile.medicalConditions,
    daily_routine_type: 'standard',
    sitting_hours_per_day: 8,
    exercise_frequency_per_week: 3,
    meals_per_day: 3,
    daily_water_intake_liters: profile.calculatedPlan?.waterLiters || 2.5,
    average_sleep_hours: 7,
    sleep_quality: 'average',
    bedtime: '23:00',
    wake_time: '07:00',
    stress_level: 'moderate',
    energy_level: 'moderate',
    primary_goals: [profile.goal],
    smoking_status: 'never',
    alcohol_consumption: 'none',
    extra_data,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' });
  if (hpErr) return { error: hpErr.message };

  return {};
}

// ============================================================================
// DAILY LOG — what the user actually ate/did (meals, water, task checkboxes)
// ============================================================================

export async function getDailyLog(userId: string, date: string): Promise<DailyLog | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  const { data } = await supabase.from('daily_logs').select('*').eq('user_id', userId).eq('date', date).maybeSingle();
  if (!data) return null;
  return {
    date: data.date,
    meals: data.meals || [],
    waterMl: data.water_ml || 0,
    burnedActivities: data.burned_activities || [],
    medications: data.medications || [],
    notes: data.notes || undefined,
  };
}

export async function getTaskCompletion(userId: string, date: string): Promise<Record<string, boolean>> {
  const supabase = getSupabaseClient();
  if (!supabase) return {};
  const { data } = await supabase.from('daily_logs').select('task_completion').eq('user_id', userId).eq('date', date).maybeSingle();
  return (data?.task_completion as Record<string, boolean>) || {};
}

export async function toggleDailyTask(userId: string, date: string, taskId: string): Promise<Record<string, boolean>> {
  const current = await getTaskCompletion(userId, date);
  const next = { ...current, [taskId]: !current[taskId] };
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      task_completion: next,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  // Lets anything else on screen (e.g. the streak widget, which has no
  // other way to know a task changed) refresh itself immediately instead
  // of only picking up the change on its next mount.
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
  return next;
}

/** Adds (or subtracts, for a correction) to today's real logged water
 *  intake — the actual editable log, not just the static target display.
 *  Returns the new real total so the caller can update its UI without a
 *  round-trip re-fetch. */
export async function addWaterIntake(userId: string, date: string, deltaMl: number): Promise<number> {
  const existing = await getDailyLog(userId, date);
  const nextMl = Math.max(0, (existing?.waterMl || 0) + deltaMl);
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      water_ml: nextMl,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
  return nextMl;
}

/** Clears today's logged water back to 0 — unlike the macros, every ml
 *  logged for water comes through this same UI (there's no separate
 *  "scanned" source to protect), so a plain reset to zero is safe here. */
export async function resetWaterIntake(userId: string, date: string): Promise<void> {
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      water_ml: 0,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
}

export async function addMealToLog(userId: string, date: string, meal: MealItem): Promise<void> {
  const existing = await getDailyLog(userId, date);
  const meals = [...(existing?.meals || []), meal];
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      meals,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
}

/** A quick manual macro log ("+10g protein") for when there's no meal photo
 *  to scan, just a number to add. Implemented as a lightweight meal entry
 *  (calories derived at 4 kcal/g protein & carbs, 9 kcal/g fat) so it sums
 *  into the same real daily total the food scanner's own meals do, rather
 *  than a separate parallel tally. */
export async function addQuickMacroLog(userId: string, date: string, macro: 'protein' | 'carbs' | 'fats', grams: number): Promise<void> {
  const kcalPerGram = macro === 'fats' ? 9 : 4;
  const meal: MealItem = {
    id: `quick_${macro}_${Date.now()}`,
    name: macro === 'protein' ? 'Quick log — Protein' : macro === 'carbs' ? 'Quick log — Carbs' : 'Quick log — Fats',
    calories: grams * kcalPerGram,
    protein: macro === 'protein' ? grams : 0,
    carbs: macro === 'carbs' ? grams : 0,
    fats: macro === 'fats' ? grams : 0,
    category: 'snack',
    timestamp: new Date().toISOString(),
    aiSuggested: false,
  };
  await addMealToLog(userId, date, meal);
}

/** Clears today's manually-logged amount for one macro — removes only the
 *  quick-log entries this screen itself created (id prefix `quick_<macro>_`),
 *  never a real scanned meal, so "reset" can't accidentally erase an actual
 *  food-scan entry just because it happened to contain protein/carbs/fat. */
export async function resetQuickMacroLog(userId: string, date: string, macro: 'protein' | 'carbs' | 'fats'): Promise<void> {
  const existing = await getDailyLog(userId, date);
  const meals = (existing?.meals || []).filter((m) => !m.id.startsWith(`quick_${macro}_`));
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      meals,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
}

/** A quick manual calorie log ("+100 kcal") — same idea as
 *  addQuickMacroLog, but with no macro breakdown attached (a scanned meal
 *  already carries its own real macros; this is only for a number typed in
 *  directly), so it doesn't skew the Protein/Carbs/Fats totals. */
export async function addQuickCalorieLog(userId: string, date: string, kcal: number): Promise<void> {
  const meal: MealItem = {
    id: `quick_calories_${Date.now()}`,
    name: 'Quick log — Calories',
    calories: kcal,
    protein: 0,
    carbs: 0,
    fats: 0,
    category: 'snack',
    timestamp: new Date().toISOString(),
    aiSuggested: false,
  };
  await addMealToLog(userId, date, meal);
}

/** Clears today's manually-logged calories only (never a real scanned
 *  meal), same guard as resetQuickMacroLog. */
export async function resetQuickCalorieLog(userId: string, date: string): Promise<void> {
  const existing = await getDailyLog(userId, date);
  const meals = (existing?.meals || []).filter((m) => !m.id.startsWith('quick_calories_'));
  const supabase = getSupabaseClient();
  if (supabase) {
    await supabase.from('daily_logs').upsert({
      user_id: userId,
      date,
      meals,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,date' });
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('urcare:daily-log-changed', { detail: { userId, date } }));
  }
}

/** All dates (in the last ~120 days) that have any logged activity — used to mark the calendar. */
export async function getActiveDates(userId: string): Promise<Set<string>> {
  const supabase = getSupabaseClient();
  const set = new Set<string>();
  if (!supabase) return set;
  const { data } = await supabase
    .from('daily_logs')
    .select('date, meals, task_completion')
    .eq('user_id', userId)
    .order('date', { ascending: false })
    .limit(120);
  (data || []).forEach((row: any) => {
    const hasMeals = Array.isArray(row.meals) && row.meals.length > 0;
    const hasTask = row.task_completion && Object.values(row.task_completion).some(Boolean);
    if (hasMeals || hasTask) set.add(row.date);
  });
  return set;
}

// ============================================================================
// REVERSAL DAILY PLAN — NOT AI-generated. The server deterministically
// assembles it from the static reversal_plan_sections table, filtered to
// this user's own selected conditions and program day. `date` only steers
// which program day to show (so the calendar can look at a past day) — the
// content itself is always the same for a given user + program day.
// ============================================================================

/** The user's own uploaded daily plan — kept separate from the built-in
 *  UrCare plan (see /api/daily-plan), editable and deletable. */
export interface UploadedPlan {
  uploadedAt: string;
  expiresAt: string;
  sections: { id: string; timeLabel: string | null; title: string; body: string }[];
}

/** `plan` is always the built-in UrCare plan; `customPlan` is the user's own
 *  uploaded plan, when they have one. */
export async function getDailyPlan(date: string, dependentId?: string | null): Promise<{ plan?: any; customPlan?: UploadedPlan | null; error?: string }> {
  const res = await authedFetch('/api/daily-plan', {
    method: 'POST',
    body: JSON.stringify({ date, dependentId: dependentId || undefined }),
  });
  const data = await res.json();
  if (!res.ok) return { error: data.error || 'Could not load the plan for this day.' };
  return { plan: data.plan, customPlan: data.customPlan || null };
}

/** Which plan this person is following: their uploaded plan if they have one
 *  (unless they switched back to the UrCare plan in the Plan tab), otherwise
 *  the UrCare plan. */
export function getPlanChoice(personUserId: string, hasUploadedPlan: boolean): 'urcare' | 'mine' {
  if (!hasUploadedPlan) return 'urcare';
  return getCachedAccountState().planChoice?.[personUserId] === 'urcare' ? 'urcare' : 'mine';
}

export function savePlanChoice(personUserId: string, choice: 'urcare' | 'mine'): void {
  saveAccountState({ planChoice: { ...(getCachedAccountState().planChoice || {}), [personUserId]: choice } });
}

/** The steps of whichever plan this person is following today. */
export function activePlanSections(result: { plan?: any; customPlan?: UploadedPlan | null }, personUserId: string): any[] {
  return getPlanChoice(personUserId, !!result.customPlan) === 'mine'
    ? result.customPlan!.sections
    : result.plan?.sections || [];
}

/** Saves edits to the uploaded plan's steps (its upload date/expiry stay). */
export async function updateUploadedPlan(sections: { timeLabel: string; title: string; body: string }[], dependentId?: string | null): Promise<{ customPlan?: UploadedPlan; error?: string }> {
  try {
    const res = await authedFetch('/api/custom-daily-plan', {
      method: 'PUT',
      body: JSON.stringify({ sections, dependentId: dependentId || undefined }),
    });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not save your changes.' };
    return { customPlan: data.customPlan };
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

/** UrCare AI uses left this week (3 per rolling 7 days, shared by plans,
 *  reports, food scans and alternatives). */
export async function getAiPlanStatus(): Promise<{ used: boolean; available: boolean; remaining: number; limit: number; nextAt: string | null }> {
  try {
    const res = await authedFetch('/api/custom-plan/ai-status');
    const data = await res.json();
    return { used: !!data.used, available: data.available !== false, remaining: Number(data.remaining ?? 3), limit: Number(data.limit ?? 3), nextAt: data.nextAt || null };
  } catch {
    return { used: false, available: false, remaining: 0, limit: 3, nextAt: null };
  }
}

/** Creates the user's own plan — typed by hand, or built once by UrCare AI
 *  from their data. Saved as their "My plan" (replaces any earlier one). */
export async function createOwnPlan(
  input: { mode: 'manual'; sections: { timeLabel: string; title: string; body: string }[] } | { mode: 'ai'; wishes?: string; language?: string },
  dependentId?: string | null,
): Promise<{ customPlan?: UploadedPlan; error?: string; used?: boolean }> {
  try {
    const res = await authedFetch('/api/custom-plan/create', { method: 'POST', body: JSON.stringify({ ...input, dependentId: dependentId || undefined }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data.error || 'Could not create your plan.', used: data.used };
    return { customPlan: data.customPlan };
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

/** Deletes the uploaded plan — only the built-in UrCare plan remains. */
export async function deleteUploadedPlan(dependentId?: string | null): Promise<{ error?: string }> {
  try {
    const query = dependentId ? `?dependentId=${encodeURIComponent(dependentId)}` : '';
    const res = await authedFetch(`/api/custom-daily-plan${query}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data.error || 'Could not delete your plan.' };
    return {};
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

/** Today's real, AI-generated motivational line (same for every user,
 *  regenerated once per calendar day server-side — see /api/daily-quote).
 *  Not personalized, so a plain fetch — no auth token needed. Falls back to
 *  the same static line the server itself falls back to if anything fails,
 *  so the quote card is never blank. */
export async function getDailyQuote(): Promise<{ en: string; hi: string }> {
  try {
    const res = await fetch('/api/daily-quote');
    const data = await res.json();
    if (data?.en && data?.hi) return data;
  } catch {}
  return { en: 'Discipline today, freedom tomorrow.', hi: 'आज अनुशासन, कल आज़ादी।' };
}

// Upload-your-own daily plan — a photo/PDF of a schedule the user already
// has, extracted by the AI and swapped in for the built-in reversal plan for
// the next 35 days. See /api/analyze-daily-plan in server.ts.
export interface CustomDailyPlanResult {
  isValidPlan: boolean;
  rejectionReason?: string;
  analysisFailed?: boolean;
  /** Set only when a whole-PDF upload reached a Groq-only backend (no Claude
   *  key configured) — Groq can't read PDF bytes at all. The caller should
   *  fall back to rendering the PDF to one image per page instead of
   *  treating this as a real rejection. */
  pdfNotSupported?: boolean;
  /** The real underlying error (e.g. from Groq) when analysisFailed is true
   *  — rejectionReason alone is a generic "check your connection" message
   *  that gives no way to tell a rate limit apart from a real outage. */
  debugReason?: string;
  sections?: { id: string; timeLabel: string | null; title: string; body: string }[];
  uploadedAt?: string;
  expiresAt?: string;
}

/** `persist: false` extracts sections without saving them — used once per
 *  rendered page when the source is a multi-page PDF (see
 *  UploadDailyPlanModal + pdfToImages.ts), so nothing is written to the
 *  user's plan until every page has been read and merged. Defaults to
 *  true, which is the original save-immediately behavior for a single
 *  photo upload. */
export async function uploadCustomDailyPlan(fileBase64: string, mimeType: string, persist: boolean = true, dependentId?: string | null): Promise<CustomDailyPlanResult> {
  if (!(await ensureAIConsent())) return { isValidPlan: false, rejectionReason: AI_CONSENT_DECLINED_MESSAGE.en };
  try {
    const res = await authedFetch('/api/analyze-daily-plan', {
      method: 'POST',
      body: JSON.stringify({ imageBase64: fileBase64, mimeType, persist, dependentId: dependentId || undefined }),
    });
    const data = await res.json();
    if (res.status === 401) return { isValidPlan: false, rejectionReason: 'Please sign in again.' };
    if (!res.ok) return { isValidPlan: false, analysisFailed: true, rejectionReason: data.rejectionReason || data.error || 'Could not read this plan right now.' };
    return data;
  } catch (e) {
    return { isValidPlan: false, analysisFailed: true, rejectionReason: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export interface DailyPlanSectionInput {
  timeLabel: string | null;
  title: string;
  body: string;
}

/** Finalizes a multi-page PDF upload — saves the sections merged client-side
 *  from every page's own (unsaved) extraction as the one active custom
 *  plan. See /api/save-daily-plan in server.ts, which re-sorts them into
 *  real chronological order before saving. */
export async function saveMergedDailyPlan(sections: DailyPlanSectionInput[], dependentId?: string | null): Promise<CustomDailyPlanResult> {
  try {
    const res = await authedFetch('/api/save-daily-plan', {
      method: 'POST',
      body: JSON.stringify({ sections, sourceImageUrl: null, dependentId: dependentId || undefined }),
    });
    const data = await res.json();
    if (res.status === 401) return { isValidPlan: false, rejectionReason: 'Please sign in again.' };
    if (!res.ok) return { isValidPlan: false, analysisFailed: true, rejectionReason: data.error || 'Could not save this plan right now.' };
    return { isValidPlan: true, ...data };
  } catch (e) {
    return { isValidPlan: false, analysisFailed: true, rejectionReason: 'Could not reach the server. Please check your connection and try again.' };
  }
}

// A user's own addition to their Daily Plan timeline (Plan tab → Edit →
// Add) — see /api/custom-plan-steps in server.ts for the real safety review
// that stamps the 'yellow'/'red' verdict before this ever gets saved.
// ============================================================================
// FAMILY MEMBERS — dependent profiles the primary account manages (see
// family_members in supabase/patches.sql). All writes go through the server
// since creating one also provisions a shadow auth user.
// ============================================================================

export async function getFamilyMembers(): Promise<FamilyMember[]> {
  try {
    const res = await authedFetch('/api/family-members');
    const data = await res.json();
    if (!res.ok || !Array.isArray(data?.members)) return [];
    return data.members.map((m: any) => ({
      id: m.id,
      dependentUserId: m.dependent_user_id,
      name: m.name,
      relation: m.relation || 'other',
      age: m.age,
      gender: m.gender,
      conditions: m.conditions || [],
      createdAt: m.created_at,
    }));
  } catch {
    return [];
  }
}

export async function addFamilyMember(input: { name: string; relation: string; age?: number | null; gender?: string | null; conditions?: string[] }): Promise<{ member?: FamilyMember; error?: string }> {
  try {
    const res = await authedFetch('/api/family-members', { method: 'POST', body: JSON.stringify(input) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not add this family member right now.' };
    const m = data.member;
    return { member: { id: m.id, dependentUserId: m.dependent_user_id, name: m.name, relation: m.relation || 'other', age: m.age, gender: m.gender, conditions: m.conditions || [], createdAt: m.created_at } };
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function updateFamilyMember(id: string, input: { name?: string; relation?: string; age?: number | null; gender?: string | null; conditions?: string[] }): Promise<{ error?: string }> {
  try {
    const res = await authedFetch(`/api/family-members/${id}`, { method: 'PATCH', body: JSON.stringify(input) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not update this family member right now.' };
    return {};
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function deleteFamilyMember(id: string): Promise<{ error?: string }> {
  try {
    const res = await authedFetch(`/api/family-members/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not remove this family member right now.' };
    return {};
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function addCustomPlanStep(timeLabel: string, title: string, body: string, dependentId?: string | null): Promise<{ step?: CustomPlanStep; error?: string }> {
  if (!(await ensureAIConsent())) return { error: AI_CONSENT_DECLINED_MESSAGE.en };
  try {
    const res = await authedFetch('/api/custom-plan-steps', {
      method: 'POST',
      body: JSON.stringify({ timeLabel, title, body, dependentId: dependentId || undefined }),
    });
    const data = await res.json();
    if (res.status === 401) return { error: 'Please sign in again.' };
    if (!res.ok) return { error: data.error || 'Could not add this step right now.' };
    return { step: data.step };
  } catch (e) {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function getCustomPlanSteps(userId: string): Promise<CustomPlanStep[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('custom_plan_steps').select('*').eq('user_id', userId).order('created_at', { ascending: true });
  return (data || []).map((r: any) => ({
    id: r.id,
    timeLabel: r.time_label,
    title: r.title,
    body: r.body || '',
    verdict: r.verdict,
    verdictReason: r.verdict_reason || '',
    createdAt: r.created_at,
  }));
}

/** Removing a custom step is allowed directly (RLS: own rows only) — unlike
 *  activity_log, this isn't an audit trail, just the user's own editable list. */
export async function deleteCustomPlanStep(id: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('custom_plan_steps').delete().eq('id', id);
  return { error: error?.message };
}

// ============================================================================
// ADMIN-ASSIGNED FILES & PERSONALIZED PLAN — read-only from this user's own
// client, straight via RLS (auth.uid() = user_id), same as custom_plan_steps
// above. Writes only ever happen admin-side, through the server.
// ============================================================================

export async function getMyAdminFiles(userId: string): Promise<AdminUserFile[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('admin_user_files').select('*').eq('user_id', userId).order('created_at', { ascending: false });
  return (data || []).map((r: any) => ({
    id: r.id,
    userId: r.user_id,
    fileType: r.file_type,
    title: r.title,
    fileUrl: r.file_url,
    mimeType: r.mime_type,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at,
  }));
}

export async function getMyPersonalizedPlan(userId: string): Promise<UserPersonalizedPlan | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  const { data } = await supabase.from('user_personalized_plans').select('*').eq('user_id', userId).maybeSingle();
  if (!data) return null;
  return {
    userId: data.user_id,
    diagnosis: data.diagnosis || '',
    treatmentPlan: data.treatment_plan || '',
    foodPlan: data.food_plan || '',
    dailyRoutine: data.daily_routine || '',
    shoppingList: data.shopping_list || '',
    otherInstructions: data.other_instructions || '',
    updatedBy: data.updated_by,
    updatedAt: data.updated_at,
  };
}

// ============================================================================
// PATIENT TRACKER — the manual 7-90 Day Improvement Tracker (see
// TrackerModule.tsx). Direct RLS-scoped client calls, same as
// custom_plan_steps above — the whole TrackerState blob lives in one jsonb
// column, so this file never needs to know its internal shape.
// ============================================================================

export async function getPatientTracker(userId: string): Promise<any | null> {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  const { data } = await supabase.from('patient_trackers').select('state').eq('user_id', userId).maybeSingle();
  return data?.state ?? null;
}

export async function savePatientTracker(userId: string, state: any): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('patient_trackers').upsert(
    { user_id: userId, state, updated_at: new Date().toISOString() },
    { onConflict: 'user_id' }
  );
  return { error: error?.message };
}

// ============================================================================
// CARE TEAM CHAT — a support-style thread with the admin/doctor team. Every
// write goes through the server (see server.ts) so unread flags and the
// real notification it fires stay consistent on both sides.
// ============================================================================

function mapChatThread(t: any): ChatThread {
  return {
    id: t.id,
    userId: t.user_id,
    lastMessageAt: t.last_message_at,
    lastMessagePreview: t.last_message_preview,
    unreadByUser: !!t.unread_by_user,
    unreadByAdmin: !!t.unread_by_admin,
    createdAt: t.created_at,
    userName: t.user_name,
    userEmail: t.user_email,
  };
}

function mapChatMessage(m: any): ChatMessage {
  return {
    id: m.id,
    threadId: m.thread_id,
    userId: m.user_id,
    senderType: m.sender_type,
    senderName: m.sender_name,
    body: m.body,
    fileUrl: m.file_url,
    fileName: m.file_name,
    fileType: m.file_type,
    createdAt: m.created_at,
  };
}

export async function getMyChatThread(): Promise<{ thread: ChatThread; messages: ChatMessage[]; otherTyping: boolean } | null> {
  try {
    const res = await authedFetch('/api/chat/thread');
    const data = await res.json();
    if (!res.ok || !data.thread) return null;
    return { thread: mapChatThread(data.thread), messages: (data.messages || []).map(mapChatMessage), otherTyping: !!data.otherTyping };
  } catch {
    return null;
  }
}

/** Best-effort "I'm typing" ping — fire-and-forget, never worth surfacing
 *  an error for. Throttle calls on the caller's side (no point pinging on
 *  every keystroke). */
export async function pingMyChatTyping(): Promise<void> {
  try { await authedFetch('/api/chat/typing', { method: 'POST', body: JSON.stringify({}) }); } catch {}
}

export async function sendMyChatMessage(input: { body?: string; fileUrl?: string; fileName?: string; fileType?: string }): Promise<{ message?: ChatMessage; error?: string }> {
  try {
    const res = await authedFetch('/api/chat/messages', { method: 'POST', body: JSON.stringify(input) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not send this message.' };
    return { message: mapChatMessage(data.message) };
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function markMyChatRead(): Promise<void> {
  try { await authedFetch('/api/chat/mark-read', { method: 'POST', body: JSON.stringify({}) }); } catch {}
}

// ============================================================================
// CONSULTATION QUEUE — a real clinic-style token queue (see
// consultation_queue in supabase/patches.sql). Writes go through the server
// so the next token number is always assigned race-free.
// ============================================================================

function mapQueueEntry(e: any): QueueEntry {
  return {
    id: e.id,
    userId: e.user_id,
    queueDate: e.queue_date,
    tokenNumber: e.token_number,
    status: e.status,
    reason: e.reason,
    requestedAt: e.requested_at,
    calledAt: e.called_at,
    completedAt: e.completed_at,
    userName: e.user_name,
    userEmail: e.user_email,
  };
}

export async function joinQueue(reason?: string): Promise<{ entry?: QueueEntry; position?: number; error?: string }> {
  try {
    const res = await authedFetch('/api/queue/join', { method: 'POST', body: JSON.stringify({ reason }) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not join the queue right now.' };
    return { entry: mapQueueEntry(data.entry), position: data.position };
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function getMyQueueEntry(): Promise<{ entry: QueueEntry | null; position: number }> {
  try {
    const res = await authedFetch('/api/queue/mine');
    const data = await res.json();
    if (!res.ok || !data.entry) return { entry: null, position: 0 };
    return { entry: mapQueueEntry(data.entry), position: data.position };
  } catch {
    return { entry: null, position: 0 };
  }
}

/** The admin-set UPI payment details (Admin → Products & QR) used by the
 *  store checkout. Public, no auth needed. */
export async function getPaymentQrSettings(): Promise<{ qrImageUrl?: string; upiId?: string; payeeName?: string }> {
  try {
    const res = await fetch('/api/qr-settings');
    const data = await res.json();
    return { qrImageUrl: data?.qr_image_url || undefined, upiId: data?.upi_id || undefined, payeeName: data?.payee_name || undefined };
  } catch {
    return {};
  }
}

/** The admin-set phone number Care Team Chat's call button dials — public,
 *  no auth needed (same endpoint the UPI QR code itself already uses). */
export async function getCareTeamPhone(): Promise<string | null> {
  try {
    const res = await fetch('/api/qr-settings');
    const data = await res.json();
    return data?.care_team_phone || null;
  } catch {
    return null;
  }
}

// CARE TEAM STATUS — WhatsApp-Status-style, admin-posted only (see
// care_team_status in supabase/patches.sql). Read-only for users.
export async function getActiveStatuses(): Promise<CareTeamStatus[]> {
  try {
    const res = await authedFetch('/api/status');
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.statuses) ? data.statuses : [];
  } catch {
    return [];
  }
}

// APP FEEDBACK — "is this app helping you / what's missing" (see
// app_feedback in supabase/patches.sql). Written via the server.
export async function submitAppFeedback(input: {
  rating: number; isHelping: 'yes' | 'somewhat' | 'no'; whatHelps?: string; whatLacking?: string; category?: string;
}): Promise<{ error?: string }> {
  try {
    const res = await authedFetch('/api/feedback', { method: 'POST', body: JSON.stringify(input) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not send your feedback right now.' };
    return {};
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

export async function cancelMyQueueEntry(): Promise<{ error?: string }> {
  try {
    const res = await authedFetch('/api/queue/cancel', { method: 'POST', body: JSON.stringify({}) });
    const data = await res.json();
    if (!res.ok) return { error: data.error || 'Could not cancel your token right now.' };
    return {};
  } catch {
    return { error: 'Could not reach the server. Please check your connection and try again.' };
  }
}

// ============================================================================
// LAB REPORTS / PRESCRIPTIONS
// ============================================================================

export async function getMyReports(userId: string): Promise<MedicalReportAnalysis[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('lab_reports').select('*').eq('user_id', userId).order('uploaded_at', { ascending: false });
  return (data || []).map((r: any) => ({
    id: r.id,
    userId: r.user_id,
    userName: r.user_name,
    reportName: r.report_name,
    uploadedAt: r.uploaded_at,
    imageUrl: r.image_url,
    reportText: r.report_text,
    summary: r.summary,
    biomarkers: r.biomarkers || [],
    identifiedRisks: r.identified_risks || [],
    dietaryRecommendations: r.dietary_recommendations || [],
    macroAdjustments: r.macro_adjustments || { keyNutrientsToBoost: [], foodsToAvoid: [] },
    adminReviewed: r.admin_reviewed,
    adminNotes: r.admin_notes,
    recommendedConditions: r.recommended_conditions || [],
    preExistingConditions: r.pre_existing_conditions || [],
    addedConditions: r.added_conditions || [],
  }));
}

export async function deleteReport(reportId: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('lab_reports').delete().eq('id', reportId);
  return { error: error?.message };
}

/** Lets the user correct the extracted report text themselves — e.g. if the
 *  OCR/AI misread a value — rather than that being permanently stuck wrong
 *  with no way to fix it. */
export async function updateReportText(reportId: string, reportText: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('lab_reports').update({ report_text: reportText }).eq('id', reportId);
  return { error: error?.message };
}

export async function getMyPrescriptions(userId: string): Promise<Prescription[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('prescriptions').select('*').eq('user_id', userId).order('date', { ascending: false });
  return (data || []).map((rx: any) => ({
    id: rx.id,
    userId: rx.user_id,
    userName: rx.user_name,
    reportId: rx.report_id,
    doctorName: rx.doctor_name,
    doctorPhone: rx.doctor_phone,
    date: rx.date,
    diagnosis: rx.diagnosis,
    medicines: rx.medicines || [],
    recommendedSupplements: rx.recommended_supplements || [],
    dietaryAdjustments: rx.dietary_adjustments || [],
    notes: rx.notes,
  }));
}

// ============================================================================
// DOCTORS — admin-managed directory (public read)
// ============================================================================

export async function getDoctors(): Promise<DoctorContact[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('doctors').select('*').eq('active', true).order('created_at');
  return (data || []).map((d: any) => ({
    name: d.name,
    qualification: d.qualification || '',
    specialization: d.specialization || '',
    registrationNumber: d.registration_number || '',
    phone: d.phone || '',
    directDialNumber: d.direct_dial_number || (d.phone ? `tel:${d.phone}` : ''),
    availability: d.availability || '',
    hospitalAffiliation: d.hospital_affiliation || '',
  }));
}

// ============================================================================
// PRODUCTS & REVIEWS — public store catalog
// ============================================================================

export async function getProducts(): Promise<Product[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data: products } = await supabase.from('products').select('*').order('created_at');
  const { data: reviews } = await supabase.from('reviews').select('product_id, rating');
  const byProduct: Record<string, number[]> = {};
  (reviews || []).forEach((r: any) => {
    if (!r.product_id) return;
    (byProduct[r.product_id] ||= []).push(r.rating || 0);
  });
  return (products || []).map((p: any) => {
    const ratings = byProduct[p.id] || [];
    const avg = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : 0;
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      price: p.price,
      discountPrice: p.discount_price,
      rating: Number(avg.toFixed(1)),
      reviewsCount: ratings.length,
      image: p.image,
      description: p.description,
      benefits: p.benefits || [],
      // nutrition_info holds real nutrition facts (when given) and, under
      // `listing`, the store badge + pack options (see /api/admin/products).
      nutritionInfo: p.nutrition_info && p.nutrition_info.calories != null ? p.nutrition_info : undefined,
      badge: p.nutrition_info?.listing?.badge || undefined,
      packOptions: p.nutrition_info?.listing?.packs?.length ? p.nutrition_info.listing.packs : undefined,
      gallery: Array.isArray(p.nutrition_info?.listing?.gallery) ? p.nutrition_info.listing.gallery : undefined,
      inStock: p.in_stock,
      featured: p.featured,
    };
  });
}

export async function getReviews(productId?: string): Promise<UserReview[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  let query = supabase.from('reviews').select('*').order('created_at', { ascending: false });
  if (productId) query = query.eq('product_id', productId);
  const { data } = await query;
  return (data || []).map((r: any) => ({
    id: r.id,
    userId: r.user_id,
    userName: r.user_name,
    rating: r.rating,
    comment: r.comment,
    date: r.created_at,
    productId: r.product_id,
    productName: r.product_name,
    verified: r.verified,
  }));
}

export async function addReview(userId: string, userName: string, productId: string, productName: string, rating: number, comment: string): Promise<{ error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { error: 'Supabase is not configured.' };
  const { error } = await supabase.from('reviews').insert({
    user_id: userId, user_name: userName, product_id: productId, product_name: productName, rating, comment, verified: true,
  });
  return { error: error?.message };
}

// ============================================================================
// ORDERS — real store orders (via server, which also creates order_items)
// ============================================================================

/** Creates a new order. Returns the REAL server-generated order id — the
 *  app's client-side 'ORD-XXXXXX' id is only a display placeholder until then. */
export async function saveOrderAndReceiptToSupabase(order: Order): Promise<{ success: boolean; orderId: string; error?: string }> {
  const res = await authedFetch('/api/orders', {
    method: 'POST',
    body: JSON.stringify({
      items: order.items,
      shippingAddress: order.shippingAddress,
      subtotal: order.subtotal,
      discount: order.discount,
      total: order.total,
      couponCode: order.couponCode,
      usePoints: !!order.pointsUsed,
      // UPI reference/UTR (optional) + the payment screenshot (required —
      // the server rejects an order without one; an admin verifies it).
      transactionId: order.transactionId,
      receiptImageUrl: order.receiptImageUrl,
    }),
  });
  const data = await res.json();
  if (!res.ok) return { success: false, orderId: order.id, error: data.error };
  return { success: true, orderId: data.order?.id || order.id };
}

// ------------------------------------------------------------- razorpay

/** Is online payment (Razorpay) switched on on the server? */
export async function getRazorpayEnabled(): Promise<boolean> {
  try { const res = await fetch('/api/payments/razorpay/config'); const data = await jsonOrNull(res); return !!data?.enabled; } catch { return false; }
}

export interface RazorpayCheckoutStart { keyId: string; razorpayOrderId: string; amount: number; currency: string; prefill: { name: string; email: string; contact: string } }

/** Prices the cart on the server and opens a Razorpay order for that amount. */
export async function startRazorpayCheckout(order: Pick<Order, 'items' | 'shippingAddress' | 'total' | 'couponCode' | 'pointsUsed'>): Promise<{ ok: boolean; data?: RazorpayCheckoutStart; error?: string }> {
  try {
    const res = await authedFetch('/api/payments/razorpay/order', {
      method: 'POST',
      body: JSON.stringify({ items: order.items, shippingAddress: order.shippingAddress, total: order.total, couponCode: order.couponCode, usePoints: !!order.pointsUsed }),
    });
    const data = await jsonOrNull(res);
    return res.ok && data?.razorpayOrderId ? { ok: true, data } : { ok: false, error: data?.error || 'Could not start the payment.' };
  } catch { return { ok: false, error: 'Could not reach the server. Please check your internet and try again.' }; }
}

/** Sends Razorpay's success response to the server, which creates the paid order. */
export async function verifyRazorpayPayment(payload: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }): Promise<{ ok: boolean; order?: Order | null; error?: string; pending?: boolean }> {
  try {
    const res = await authedFetch('/api/payments/razorpay/verify', { method: 'POST', body: JSON.stringify(payload) });
    const data = await jsonOrNull(res);
    if (res.ok && data?.success) return { ok: true, order: data.order ? mapOrderRow(data.order) : null };
    return { ok: false, error: data?.error || 'The payment could not be verified.', pending: res.status === 202 };
  } catch { return { ok: false, error: 'Could not confirm the payment. If money was deducted, check My Orders in a minute.', pending: true }; }
}

// ---------------------------------------------------------------- family

export interface FamilyPerson { id: string; name: string; avatar: string | null; username?: string | null }

/** Is this @username free? (4–20 letters/numbers/_ starting with a letter) */
export async function checkUsername(username: string): Promise<{ available: boolean; message?: string | null }> {
  try { const res = await authedFetch('/api/username/check', { method: 'POST', body: JSON.stringify({ username }) }); return (await jsonOrNull(res)) || { available: false }; } catch { return { available: false, message: 'Could not check right now.' }; }
}
export async function setUsername(username: string): Promise<{ ok: boolean; username?: string; error?: string }> {
  try { const res = await authedFetch('/api/username/set', { method: 'POST', body: JSON.stringify({ username }) }); const data = await jsonOrNull(res); return res.ok ? { ok: true, username: data?.username } : { ok: false, error: data?.error }; } catch { return { ok: false, error: 'Could not save right now.' }; }
}

/** The link inside a member's QR code: opens UrCare on their profile with
 *  "Add" — and counts as their referral if a new person joins through it. */
export function profileLink(handle: { username?: string | null; id: string }): string {
  const add = handle.username ? `@${handle.username}` : handle.id;
  return `https://urcare-app.onrender.com/?add=${encodeURIComponent(add)}&ref=${encodeURIComponent(handle.id)}`;
}
/** Pulls "@name" / "UC…" out of a scanned QR (a profile link or plain text). */
export function handleFromScan(text: string): string | null {
  const t = String(text || '').trim();
  try {
    const u = new URL(t);
    const add = u.searchParams.get('add');
    if (add) return add;
  } catch { /* not a link */ }
  if (/^@?[A-Za-z][A-Za-z0-9_]{3,19}$/.test(t) || /^UC[0-9A-F]{6}$/i.test(t)) return t;
  return null;
}
const ADD_STORAGE_KEY = 'urcare_pending_add';
/** Remembers ?add=… from the link the app was opened with (a scanned profile QR). */
export function captureAddFromUrl() {
  try {
    const add = new URLSearchParams(window.location.search).get('add');
    if (add && handleFromScan(add)) localStorage.setItem(ADD_STORAGE_KEY, add);
  } catch {}
}
export function takePendingAdd(): string | null {
  try { const v = localStorage.getItem(ADD_STORAGE_KEY); if (v) localStorage.removeItem(ADD_STORAGE_KEY); return v; } catch { return null; }
}
export interface FamilyLink extends FamilyPerson {
  relation: string;
  group: 'family' | 'friends';
  addedAt?: string;
  sharesProgress: boolean;
  progress: { pct: number; done: number; total: number } | null;
  status: string | null;
  statusUpdates: StatusUpdate[];
}
/** One automatic in-app status: posted when today's progress passes 25/50/75/90/100%. */
export interface StatusUpdate { step: number; pct: number; done: number; total: number; text: string; at: string }
export interface FamilyState {
  myId: string;
  username: string | null;
  me: FamilyPerson & { statusUpdates: StatusUpdate[] };
  shareProgress: boolean;
  bonusPerPerson: number;
  members: FamilyLink[];
  requests: (FamilyPerson & { relation: string; at?: string })[];
  relations: string[];
}

const jsonOrNull = async (res: Response) => { try { return await res.json(); } catch { return null; } };

export async function getFamily(): Promise<FamilyState | null> {
  try { const res = await authedFetch('/api/family', { method: 'GET' }); return res.ok ? await res.json() : null; } catch { return null; }
}
export async function searchFamilyMember(id: string): Promise<{ found: boolean; already?: boolean; person?: FamilyPerson; message?: string }> {
  try { const res = await authedFetch('/api/family/search', { method: 'POST', body: JSON.stringify({ id }) }); return (await jsonOrNull(res)) || { found: false }; } catch { return { found: false, message: 'Could not search right now.' }; }
}
export async function sendFamilyRequest(id: string, relation: string): Promise<boolean> {
  try { const res = await authedFetch('/api/family/request', { method: 'POST', body: JSON.stringify({ id, relation }) }); return res.ok; } catch { return false; }
}
export async function respondFamilyRequest(id: string, accept: boolean, relation: string): Promise<boolean> {
  try { const res = await authedFetch('/api/family/respond', { method: 'POST', body: JSON.stringify({ id, accept, relation }) }); return res.ok; } catch { return false; }
}
export async function removeFamilyMember(id: string): Promise<boolean> {
  try { const res = await authedFetch('/api/family/remove', { method: 'POST', body: JSON.stringify({ id }) }); return res.ok; } catch { return false; }
}
export async function setFamilyShareProgress(shareProgress: boolean): Promise<boolean> {
  try { const res = await authedFetch('/api/family/settings', { method: 'POST', body: JSON.stringify({ shareProgress }) }); return res.ok; } catch { return false; }
}
/** Tells the server today's plan progress (family is notified at 50% / 100% if sharing is on). */
export async function reportTodayProgress(done: number, total: number, status?: string): Promise<void> {
  try { await authedFetch('/api/progress/today', { method: 'POST', body: JSON.stringify({ done, total, status }) }); } catch {}
}

// ============================================================================
// FAMILY & FRIENDS — IN-APP CHAT AND VOICE CALLS (see family_chat_threads /
// family_chat_messages / family_calls in supabase/patches.sql §23). Only
// usable with someone already in this account's Health Circle.
// ============================================================================

export interface FamilyChatMessage { id: string; body: string; senderId: string; mine: boolean; createdAt: string }

export async function openFamilyChat(id: string): Promise<{ threadId: string; person: FamilyPerson } | null> {
  try { const res = await authedFetch('/api/family/chat/open', { method: 'POST', body: JSON.stringify({ id }) }); return res.ok ? await res.json() : null; } catch { return null; }
}
export async function getFamilyChatMessages(threadId: string): Promise<FamilyChatMessage[]> {
  try { const res = await authedFetch(`/api/family/chat/${threadId}/messages`, { method: 'GET' }); const data = await jsonOrNull(res); return res.ok ? (data?.messages || []) : []; } catch { return []; }
}
export async function sendFamilyChatMessage(threadId: string, body: string): Promise<{ message?: FamilyChatMessage; error?: string }> {
  try { const res = await authedFetch(`/api/family/chat/${threadId}/messages`, { method: 'POST', body: JSON.stringify({ body }) }); const data = await jsonOrNull(res); return res.ok ? { message: data.message } : { error: data?.error || 'Could not send this message.' }; } catch { return { error: 'Could not reach the server. Please check your connection and try again.' }; }
}

export async function startFamilyCall(id: string): Promise<{ callId: string; person: FamilyPerson } | null> {
  try { const res = await authedFetch('/api/family/call/start', { method: 'POST', body: JSON.stringify({ id }) }); return res.ok ? await res.json() : null; } catch { return null; }
}
export async function getIncomingFamilyCall(): Promise<{ id: string; person: FamilyPerson } | null> {
  try { const res = await authedFetch('/api/family/call/incoming', { method: 'GET' }); const data = await jsonOrNull(res); return data?.call || null; } catch { return null; }
}
export interface FamilyCallState { status: 'ringing' | 'accepted' | 'declined' | 'ended'; isCaller: boolean; offer: any; answer: any; candidates: any[] }
export async function getFamilyCall(callId: string): Promise<FamilyCallState | null> {
  try { const res = await authedFetch(`/api/family/call/${callId}`, { method: 'GET' }); return res.ok ? await res.json() : null; } catch { return null; }
}
export async function sendFamilyCallOffer(callId: string, offer: any): Promise<void> {
  try { await authedFetch(`/api/family/call/${callId}/offer`, { method: 'POST', body: JSON.stringify({ offer }) }); } catch {}
}
export async function acceptFamilyCall(callId: string): Promise<void> {
  try { await authedFetch(`/api/family/call/${callId}/accept`, { method: 'POST', body: JSON.stringify({}) }); } catch {}
}
export async function sendFamilyCallAnswer(callId: string, answer: any): Promise<void> {
  try { await authedFetch(`/api/family/call/${callId}/answer`, { method: 'POST', body: JSON.stringify({ answer }) }); } catch {}
}
export async function sendFamilyCallCandidate(callId: string, candidate: any): Promise<void> {
  try { await authedFetch(`/api/family/call/${callId}/candidate`, { method: 'POST', body: JSON.stringify({ candidate }) }); } catch {}
}
export async function endFamilyCall(callId: string): Promise<void> {
  try { await authedFetch(`/api/family/call/${callId}/end`, { method: 'POST', body: JSON.stringify({}) }); } catch {}
}

export interface ReferralStatus {
  code: string;
  joined: number;
  earned: number;
  /** Points from family & friends who accepted this member's requests. */
  familyBonus?: number;
  spent: number;
  balance: number;
  perReward: number;
  rewardPoints: number;
  block: number;
}

/** The signed-in member's referral code, friends joined and points. */
export async function getReferralStatus(): Promise<ReferralStatus | null> {
  try {
    const res = await authedFetch('/api/referral/status', { method: 'GET' });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const REFERRAL_STORAGE_KEY = 'urcare_ref';

/** Remembers a ?ref=CODE from the link the app was opened with. */
export function captureReferralFromUrl() {
  try {
    const code = new URLSearchParams(window.location.search).get('ref');
    if (code && /^UC[0-9A-F]{6}$/i.test(code)) localStorage.setItem(REFERRAL_STORAGE_KEY, code.toUpperCase());
  } catch {}
}

/** Credits the remembered referral to its owner (once, new accounts only). */
export async function claimStoredReferral() {
  let code: string | null = null;
  try { code = localStorage.getItem(REFERRAL_STORAGE_KEY); } catch {}
  if (!code) return;
  try {
    const res = await authedFetch('/api/referral/claim', { method: 'POST', body: JSON.stringify({ code }) });
    if (res.ok) { try { localStorage.removeItem(REFERRAL_STORAGE_KEY); } catch {} }
  } catch {}
}

/** The link a member shares — opening it remembers their code. */
export function referralLink(code: string): string {
  return `https://urcare-app.onrender.com/?ref=${encodeURIComponent(code)}`;
}

export interface AccessStatus {
  /** Whether this account has to unlock the app (new accounts only). */
  required: boolean;
  hasAccess: boolean;
  price?: number;
  /** True when a 1/3-month plan (not the one-time unlock) opens the app. */
  plans?: boolean;
  status?: 'none' | 'pending' | 'verified' | 'rejected';
  orderId?: string | null;
}

/** Paywall state for the signed-in user — decided by the server. If the
 *  check itself fails, the app stays open rather than locking anyone out. */
export async function getAccessStatus(): Promise<AccessStatus> {
  try {
    const res = await authedFetch('/api/access-status', { method: 'GET' });
    if (!res.ok) return { required: false, hasAccess: true };
    return await res.json();
  } catch {
    return { required: false, hasAccess: true };
  }
}

/** Checks the store coupon against the cart — the server works out the
 *  discount from each pack's coupon value (same as urcare.org). */
export async function checkStoreCoupon(code: string, items: { product: { id: string }; quantity: number }[]): Promise<{ valid: boolean; discount: number; message: string; lines: { id: string; discount: number }[] }> {
  try {
    const res = await fetch('/api/store/coupon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, items: items.map((it) => ({ id: it.product.id, quantity: it.quantity })) }),
    });
    const data = await res.json();
    return { valid: !!data.valid, discount: Number(data.discount) || 0, message: String(data.message || ''), lines: Array.isArray(data.lines) ? data.lines : [] };
  } catch {
    return { valid: false, discount: 0, message: 'Could not check the coupon right now. Please try again.', lines: [] };
  }
}

/** Re-uploads the payment screenshot for an order the caller owns (after an
 *  admin rejected the first one) — puts it back in the verification queue. */
export async function updateOrderPayment(orderId: string, patch: { transactionId?: string; receiptImageUrl: string }): Promise<{ success: boolean; error?: string }> {
  const res = await authedFetch(`/api/orders/${orderId}`, { method: 'PATCH', body: JSON.stringify(patch) });
  const data = await res.json();
  if (!res.ok) return { success: false, error: data.error };
  return { success: true };
}

// ============================================================================
// NOTIFICATIONS — real rows only, written server-side when something real
// happens (prescription issued, report reviewed, order updated). These just
// read/mark-read the caller's own notifications.
// ============================================================================

export async function getNotifications(): Promise<AppNotification[]> {
  const res = await authedFetch('/api/notifications');
  if (!res.ok) return [];
  const data = await res.json();
  return (data.notifications || []).map((n: any) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    body: n.body || undefined,
    data: n.data || {},
    read: !!n.read,
    createdAt: n.created_at,
  }));
}

export async function markNotificationRead(id: string): Promise<void> {
  await authedFetch(`/api/notifications/${id}/read`, { method: 'POST' });
}

export async function markAllNotificationsRead(): Promise<void> {
  await authedFetch('/api/notifications/read-all', { method: 'POST' });
}

/** Fires a real "your next plan step starts soon" notification — the
 *  server only actually writes it once per dedupeKey (see
 *  /api/notifications/reminder), so calling this more than once for the
 *  same section/day is harmless. */
export async function sendPlanReminder(title: string, body: string, dedupeKey: string): Promise<void> {
  await authedFetch('/api/notifications/reminder', { method: 'POST', body: JSON.stringify({ title, body, dedupeKey }) });
}

// ============================================================================
// MY TIMELINE — a real, immutable, GitHub-commit-style audit trail of this
// user's own actions (report uploaded/edited/deleted, a target changed, a
// plan uploaded, an assessment completed, etc.). Written directly by the
// user's own client (like daily_logs) for their own actions; admin-driven
// entries (a prescription issued, an order updated) are written server-side
// with service_role — see createActivityLog in server.ts.
// ============================================================================

export async function logActivity(
  userId: string,
  action: ActivityLogEntry['action'],
  category: ActivityLogEntry['category'],
  title: string,
  detail?: string,
  data?: Record<string, any>,
): Promise<void> {
  const supabase = getSupabaseClient();
  if (!supabase) return;
  try {
    await supabase.from('activity_log').insert({ user_id: userId, action, category, title, detail: detail || null, data: data || {} });
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('urcare:activity-logged'));
  } catch (err) {
    console.warn('logActivity failed:', err);
  }
}

export async function getActivityLog(userId: string, limit = 50): Promise<ActivityLogEntry[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase
    .from('activity_log')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  return (data || []).map((r: any) => ({
    id: r.id,
    action: r.action,
    category: r.category,
    title: r.title,
    detail: r.detail || undefined,
    data: r.data || {},
    createdAt: r.created_at,
  }));
}

/** Maps a raw `orders` row (with its `order_items`) to the app's Order
 *  shape — shared by My Orders and the admin Orders tab. */
export function mapOrderRow(o: any): Order {
  return {
    id: o.id,
    userId: o.user_id,
    userName: o.customer_name,
    userEmail: o.customer_email,
    items: (o.order_items || []).map((it: any) => ({
      product: { id: it.product_id, name: it.product_name, image: it.product_image, price: it.price } as Product,
      quantity: it.quantity,
    })),
    shippingAddress: o.shipping_address,
    // Orders keep their price breakdown next to the address (no columns for it).
    subtotal: o.shipping_address?.pricing?.subtotal ?? o.total_amount,
    discount: o.shipping_address?.pricing?.discount ?? 0,
    couponCode: o.shipping_address?.pricing?.couponCode || undefined,
    pointsUsed: Number(o.shipping_address?.pricing?.pointsUsed) || undefined,
    total: o.total_amount,
    paymentMethod: o.razorpay_order_id ? 'razorpay' : 'qr_upi',
    // The orders table stores a verified payment as 'completed' and a
    // rejected one as 'failed' (its CHECK constraint; see server.ts). Until
    // the payment is verified the order is shown as awaiting payment.
    paymentStatus: o.payment_status === 'completed' ? 'verified' : o.payment_status === 'failed' ? 'rejected' : 'pending',
    orderStatus: o.payment_status === 'completed' ? o.status : 'awaiting_payment',
    // The UPI reference/UTR the customer typed (stored in this column).
    transactionId: o.razorpay_payment_id || undefined,
    receiptImageUrl: o.receipt_image_url || undefined,
    receiptUploadedAt: o.receipt_uploaded_at || undefined,
    createdAt: o.created_at,
    estimatedDelivery: '',
  };
}

export async function getMyOrders(userId: string): Promise<Order[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('orders').select('*, order_items(*)').eq('user_id', userId).order('created_at', { ascending: false });
  return (data || []).map(mapOrderRow);
}

// ============================================================================
// CLINICAL FEEDBACK
// ============================================================================

export async function submitClinicalFeedback(feedback: FeedbackSubmission): Promise<{ success: boolean; error?: string }> {
  const supabase = getSupabaseClient();
  if (!supabase) return { success: false, error: 'Supabase is not configured.' };
  const { error } = await supabase.from('clinical_feedback').insert({
    id: feedback.id,
    user_id: feedback.userId,
    user_name: feedback.userName,
    day_cycle_number: feedback.dayCycleNumber,
    energy_rating: feedback.energyRating,
    digestion_rating: feedback.digestionRating,
    adherence_percentage: feedback.adherencePercentage,
    satiety_level: feedback.satietyLevel,
    improvement_suggestions: feedback.improvementSuggestions,
    created_at: feedback.createdAt,
  });
  return { success: !error, error: error?.message };
}

export async function getFeedbackHistory(userId: string): Promise<FeedbackSubmission[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  const { data } = await supabase.from('clinical_feedback').select('*').eq('user_id', userId).order('created_at', { ascending: false });
  return (data || []).map((f: any) => ({
    id: f.id,
    userId: f.user_id,
    userName: f.user_name,
    dayCycleNumber: f.day_cycle_number,
    energyRating: f.energy_rating,
    digestionRating: f.digestion_rating,
    adherencePercentage: f.adherence_percentage,
    satietyLevel: f.satiety_level,
    improvementSuggestions: f.improvement_suggestions,
    createdAt: f.created_at,
  }));
}

// ============================================================================
// FOOD SCAN — persists every AI food scan result (server does the AI call and
// the insert; this just reads them back for history/logging views).
// ============================================================================

export async function getFoodScans(userId: string, sinceDate?: string): Promise<any[]> {
  const supabase = getSupabaseClient();
  if (!supabase) return [];
  let query = supabase.from('food_scans').select('*').eq('user_id', userId).order('created_at', { ascending: false });
  if (sinceDate) query = query.gte('created_at', sinceDate);
  const { data } = await query;
  return data || [];
}
