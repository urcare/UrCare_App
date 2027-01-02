import React, { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import QRCode from 'qrcode';
import { CalendarCheck, Clock, Upload } from 'lucide-react';
import { getMyPlans, MyPlans, planRequest } from '../utils/intake';
import { loadRazorpay } from '../utils/razorpay';
import { getPaymentQrSettings } from '../utils/supabase';
import { compressImageToDataUrl } from '../utils/compressImage';

/** The 1-month / 3-month UrCare plans: what is running now, and buying one online
 *  (active at once) or by UPI screenshot (active after the team checks it).
 *  Shows nothing until the team has set a price. The store apps never show prices
 *  or a way to pay (Play / App Store rules), only a plan that is already running. */
export const PlansPanel: React.FC<{ name: string; phone?: string; tr: (en: string, hi: string) => string; onActive?: () => void }> = ({ name, phone, tr, onActive }) => {
  const [info, setInfo] = useState<MyPlans | null>(null);
  const [months, setMonths] = useState(0);
  const [byUpi, setByUpi] = useState(false);
  const [qr, setQr] = useState<{ image: string; link: string; upiId: string } | null>(null);
  const [shot, setShot] = useState('');
  const [utr, setUtr] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const native = Capacitor.isNativePlatform();
  const load = () => getMyPlans().then((r) => { if (r) setInfo(r); return r; });
  useEffect(() => { load(); }, []);

  // While a UPI payment is being checked, look again every 30 seconds.
  const pending = !!info?.pending;
  useEffect(() => {
    if (!pending) return;
    const t = window.setInterval(async () => { const r = await load(); if (r?.current && !r.pending) onActive?.(); }, 30_000);
    return () => window.clearInterval(t);
  }, [pending, onActive]);

  const chosen = info?.plans.find((p) => p.months === months);
  useEffect(() => {
    if (!byUpi || !chosen) return;
    let live = true;
    getPaymentQrSettings().then(async (s) => {
      const upiId = s.upiId || '';
      const link = upiId ? `upi://pay?pa=${upiId}&pn=${encodeURIComponent(s.payeeName || 'UrCare')}&am=${chosen.price}.00&cu=INR&tn=${encodeURIComponent(`UrCare ${chosen.months} month plan`)}` : '';
      const image = link ? await QRCode.toDataURL(link, { margin: 1, width: 480 }) : s.qrImageUrl || '';
      if (live) setQr({ image, link, upiId });
    });
    return () => { live = false; };
  }, [byUpi, chosen]);

  if (!info || (!info.current && (native || !info.plans.length))) return null;
  const date = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
  const label = (m: number) => tr(m === 1 ? '1 month' : `${m} months`, `${m} महीने`);

  const payOnline = async () => {
    if (!chosen) return;
    setBusy(true); setError('');
    const [ready, start] = await Promise.all([loadRazorpay(), planRequest('order', { months: chosen.months })]);
    if (!ready || !start.data) { setError(start.error || tr('The payment window could not open. Please try again.', 'पेमेंट नहीं खुल सका। फिर कोशिश करें।')); setBusy(false); return; }
    const checkout = new (window as any).Razorpay({
      key: start.data.keyId, order_id: start.data.orderId, amount: start.data.amount, currency: 'INR', name: 'UrCare', description: `UrCare app plan: ${chosen.months} month${chosen.months > 1 ? 's' : ''}`,
      prefill: { name, email: start.data.email, contact: phone || '' }, theme: { color: '#059669' },
      handler: async (r: any) => {
        const done = await planRequest('verify', r);
        setBusy(false);
        if (done.error) { setError(done.error); return; }
        setMonths(0); await load(); onActive?.();
      },
      modal: { ondismiss: () => setBusy(false) },
    });
    checkout.on('payment.failed', (r: any) => setError(r?.error?.description || tr('The payment failed.', 'पेमेंट नहीं हुआ।')));
    checkout.open();
  };
  const sendShot = async () => {
    if (!chosen || !shot) { setError(tr('Please add the payment screenshot.', 'पेमेंट का स्क्रीनशॉट डालें।')); return; }
    setBusy(true); setError('');
    const r = await planRequest('upi', { months: chosen.months, screenshot: shot, utr });
    setBusy(false);
    if (r.error) { setError(r.error); return; }
    setShot(''); setUtr(''); setMonths(0); setByUpi(false); load();
  };

  return (
    <section className="p-5 sm:p-6 rounded-3xl bg-white border border-zinc-200 shadow-sm space-y-4">
      <div className="flex items-center gap-3">
        <div className="w-11 h-11 rounded-2xl bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center justify-center shrink-0"><CalendarCheck className="w-5 h-5" /></div>
        <div>
          <h3 className="text-base font-black text-zinc-950">{tr('UrCare plan', 'UrCare प्लान')}</h3>
          <p className="text-xs text-zinc-600 mt-0.5">{info.current ? tr(`Active until ${date(info.current.endsAt)}`, `${date(info.current.endsAt)} तक चालू है`) : tr('Choose how long you want your plan', 'प्लान कितने समय का चाहिए, चुनें')}</p>
        </div>
      </div>
      {!native && pending && <p className="flex gap-2 text-sm font-semibold text-amber-900 bg-amber-50 border border-amber-200 rounded-2xl p-3"><Clock className="w-4 h-4 shrink-0 mt-0.5" />{tr(`Your payment for ${label(info.pending!.months)} is being checked. The plan starts once it is approved.`, `${label(info.pending!.months)} के प्लान का पेमेंट जाँचा जा रहा है। मंज़ूर होते ही प्लान चालू होगा।`)}</p>}
      {!native && !pending && info.plans.length > 0 && (
        <>
          {info.rejected && <p className="text-sm font-semibold text-rose-700">{tr('We could not confirm your last payment. Please pay again or send the right screenshot.', 'पिछला पेमेंट पक्का नहीं हो सका। फिर से पेमेंट करें या सही स्क्रीनशॉट भेजें।')}</p>}
          <div className="grid grid-cols-2 gap-3">
            {info.plans.map((p) => (
              <button key={p.months} type="button" aria-pressed={months === p.months} onClick={() => { setMonths(p.months); setError(''); }} className={`p-4 rounded-2xl border-2 text-left cursor-pointer ${months === p.months ? 'border-emerald-600 bg-emerald-50' : 'border-zinc-200'}`}>
                <span className="block text-sm font-bold text-zinc-700">{label(p.months)}</span>
                <span className="block mt-1 text-xl font-black text-zinc-950">₹{p.price.toLocaleString('en-IN')}</span>
              </button>
            ))}
          </div>
          {chosen && !byUpi && (
            <div className="space-y-2">
              {info.online && <button type="button" onClick={payOnline} disabled={busy} className="w-full py-3.5 rounded-2xl bg-emerald-600 text-white text-sm font-black cursor-pointer disabled:opacity-60">{busy ? tr('Opening…', 'खुल रहा है…') : tr(`Pay ₹${chosen.price.toLocaleString('en-IN')} online`, `₹${chosen.price.toLocaleString('en-IN')} ऑनलाइन दें`)}</button>}
              <button type="button" onClick={() => setByUpi(true)} disabled={busy} className="w-full py-3 rounded-2xl border border-zinc-300 text-sm font-bold text-zinc-800 cursor-pointer">{tr('Pay by QR and send a screenshot', 'QR से दें और स्क्रीनशॉट भेजें')}</button>
            </div>
          )}
          {chosen && byUpi && (
            <div className="space-y-3">
              {qr && !qr.image && <p className="text-sm font-semibold text-rose-700">{tr('The payment QR is not set yet. Please pay online.', 'पेमेंट QR अभी सेट नहीं है। ऑनलाइन पेमेंट करें।')}</p>}
              {qr?.image && <img src={qr.image} alt={tr('UPI payment QR', 'UPI पेमेंट QR')} className="mx-auto w-48 h-48 object-contain rounded-2xl border border-zinc-200 p-2" />}
              {qr?.upiId && <p className="text-center text-sm font-semibold text-zinc-700 break-all">{qr.upiId}</p>}
              {qr?.link && /Android|iPhone/i.test(navigator.userAgent) && <a href={qr.link} className="block text-center py-3 rounded-2xl bg-zinc-900 text-white text-sm font-bold">{tr('Open UPI app', 'UPI ऐप खोलें')}</a>}
              <input ref={file} type="file" accept="image/*" className="hidden" onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; try { setShot(await compressImageToDataUrl(f)); setError(''); } catch { setError(tr('That image could not be read.', 'यह इमेज नहीं खुली।')); } }} />
              <button type="button" onClick={() => file.current?.click()} className="w-full p-3 rounded-2xl border-2 border-dashed border-zinc-300 flex items-center justify-center gap-2 text-sm font-bold text-zinc-700 cursor-pointer">
                {shot ? <img src={shot} alt="" className="w-10 h-10 rounded-lg object-cover" /> : <Upload className="w-4 h-4" />}{shot ? tr('Screenshot added', 'स्क्रीनशॉट जुड़ गया') : tr('Add payment screenshot', 'पेमेंट का स्क्रीनशॉट डालें')}
              </button>
              <input value={utr} onChange={(e) => setUtr(e.target.value)} aria-label="UTR" placeholder={tr('UPI reference / UTR (optional)', 'UPI रेफ़रेंस / UTR (वैकल्पिक)')} className="w-full px-3.5 py-3 rounded-xl border border-zinc-300 text-sm font-semibold outline-none focus:border-emerald-500" />
              <button type="button" onClick={sendShot} disabled={busy || !shot} className="w-full py-3.5 rounded-2xl bg-emerald-600 text-white text-sm font-black cursor-pointer disabled:opacity-60">{busy ? tr('Sending…', 'भेज रहे हैं…') : tr('Send for checking', 'जाँच के लिए भेजें')}</button>
              <button type="button" onClick={() => setByUpi(false)} className="w-full text-sm font-bold text-zinc-500 cursor-pointer">{tr('Back', 'वापस')}</button>
            </div>
          )}
          {error && <p role="alert" className="text-sm font-semibold text-rose-600">{error}</p>}
        </>
      )}
    </section>
  );
};
