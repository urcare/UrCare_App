import { authedFetch } from './supabase';

// The treatment form filled on urcare.org, the 1/3-month plans and QR visits
// (server side: server/master.ts).

const QR_KEY = 'urcare_qr_visit';
const SKIP_KEY = 'urcare_form_skipped';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Remembers that this visit came from a scanned QR (urcare.org/q/CODE adds ?qr=CODE&scan=ID). */
export function captureQrFromUrl() {
  try {
    const q = new URLSearchParams(window.location.search);
    const code = q.get('qr'); const scanId = q.get('scan');
    if (code && scanId && /^[A-Z0-9_-]{2,24}$/.test(code) && UUID.test(scanId)) localStorage.setItem(QR_KEY, JSON.stringify({ code, scanId }));
  } catch {}
}

/** Tells the server which account that QR visit became. */
export async function claimQrVisit() {
  try {
    const saved = localStorage.getItem(QR_KEY);
    if (!saved) return;
    const res = await authedFetch('/api/qr/claim', { method: 'POST', body: saved });
    if (res.ok) localStorage.removeItem(QR_KEY);
  } catch {}
}

export interface WaitingForm {
  id: string; createdAt: string; needsPhone: boolean;
  urcareId?: string; name?: string; age?: number; conditions?: string[]; address?: string;
}

/** A form filled with this account's email that is not connected yet. Never blocks the app. */
export async function getWaitingForm(): Promise<WaitingForm | null> {
  try {
    const res = await authedFetch('/api/intake/mine', { signal: AbortSignal.timeout(8000) });
    const form: WaitingForm | null = res.ok ? (await res.json()).form : null;
    return form && localStorage.getItem(SKIP_KEY) !== form.id ? form : null;
  } catch { return null; }
}

export async function applyWaitingForm(id: string, phone: string): Promise<{ error?: string }> {
  try {
    const res = await authedFetch('/api/intake/apply', { method: 'POST', body: JSON.stringify({ id, phone }) });
    return res.ok ? {} : { error: (await res.json().catch(() => null))?.error || 'Please try again.' };
  } catch { return { error: 'No internet connection. Please try again.' }; }
}

export async function skipWaitingForm(id: string) {
  try { localStorage.setItem(SKIP_KEY, id); } catch {}
  try { await authedFetch('/api/intake/skip', { method: 'POST', body: JSON.stringify({ id }) }); } catch {}
}

export interface MyPlans {
  plans: { months: number; price: number }[]; online: boolean;
  current: { months: number; startsAt: string; endsAt: string } | null;
  pending: { id: string; months: number } | null; rejected: boolean;
}
export async function getMyPlans(): Promise<MyPlans | null> {
  try { const res = await authedFetch('/api/plans/mine'); return res.ok ? await res.json() : null; } catch { return null; }
}
export async function planRequest(path: 'order' | 'verify' | 'upi', body: unknown): Promise<{ data?: any; error?: string }> {
  try {
    const res = await authedFetch(`/api/plans/${path}`, { method: 'POST', body: JSON.stringify(body) });
    const data = await res.json().catch(() => null);
    return res.ok ? { data } : { error: data?.error || 'Please try again.' };
  } catch { return { error: 'No internet connection. Please try again.' }; }
}
