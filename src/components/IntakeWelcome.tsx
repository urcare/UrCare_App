import React, { useState } from 'react';
import { CheckCircle2, FileText } from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import { applyWaitingForm, skipWaitingForm, WaitingForm } from '../utils/intake';

/** Shown once after login when this person already filled the treatment form on
 *  urcare.org: one tap puts those answers in the app, so nothing is typed twice. */
export const IntakeWelcome: React.FC<{ form: WaitingForm; hasProfile: boolean; onUsed: () => Promise<void>; onSkip: () => void }> = ({ form, hasProfile, onUsed, onSkip }) => {
  const { language } = useLanguage();
  const tr = (en: string, hi: string) => (language === 'hi' ? hi : en);
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const date = new Date(form.createdAt).toLocaleDateString(language === 'hi' ? 'hi-IN' : 'en-IN', { day: 'numeric', month: 'long', year: 'numeric' });

  const use = async () => {
    if (form.needsPhone && phone.replace(/\D/g, '').length < 10) { setError(tr('Please enter your 10-digit WhatsApp number.', 'अपना 10 अंकों का WhatsApp नंबर लिखें।')); return; }
    setBusy(true);
    setError('');
    const r = await applyWaitingForm(form.id, phone);
    if (r.error) { setError(r.error); setBusy(false); return; }
    await onUsed();
  };
  const rows: [string, string][] = form.needsPhone ? [] : ([
    [tr('Name', 'नाम'), form.name || ''],
    [tr('Age', 'उम्र'), form.age ? String(form.age) : ''],
    [tr('Conditions', 'बीमारियाँ'), (form.conditions || []).join(', ')],
    [tr('Address', 'पता'), form.address || ''],
    ['UrCare ID', form.urcareId || ''],
  ] as [string, string][]).filter(([, v]) => v);

  return (
    <div className="min-h-screen bg-[#F8FAFC] flex items-center justify-center px-4 py-8">
      <div className="w-full max-w-md rounded-3xl bg-white border border-zinc-200 shadow-sm p-6">
        <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center"><FileText className="w-6 h-6" /></div>
        <h1 className="mt-4 text-xl font-black text-zinc-950">{tr('We found your treatment form', 'आपका ट्रीटमेंट फ़ॉर्म मिल गया')}</h1>
        <p className="mt-1 text-sm text-zinc-600">
          {hasProfile
            ? tr(`You filled it on ${date}. Update your app details from it?`, `आपने इसे ${date} को भरा था। क्या ऐप की जानकारी इससे अपडेट करें?`)
            : tr(`You filled it on ${date}, so you don't need to answer again.`, `आपने इसे ${date} को भरा था, इसलिए दोबारा भरने की ज़रूरत नहीं।`)}
        </p>
        {rows.length > 0 && (
          <dl className="mt-4 rounded-2xl bg-zinc-50 border border-zinc-200 p-4 space-y-2">
            {rows.map(([k, v]) => (
              <div key={k} className="flex gap-3 text-sm"><dt className="w-24 shrink-0 text-zinc-500">{k}</dt><dd className="font-bold text-zinc-900 break-words min-w-0">{v}</dd></div>
            ))}
          </dl>
        )}
        {form.needsPhone && (
          <label className="mt-4 block text-sm font-bold text-zinc-800">
            {tr('To keep it safe, enter the WhatsApp number you wrote in the form', 'सुरक्षा के लिए, फ़ॉर्म में लिखा WhatsApp नंबर डालें')}
            <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" className="mt-1.5 w-full px-3.5 py-3 rounded-xl border border-zinc-300 text-base font-semibold outline-none focus:border-emerald-500" />
          </label>
        )}
        {error && <p role="alert" className="mt-3 text-sm font-semibold text-rose-600">{error}</p>}
        <button type="button" onClick={use} disabled={busy} className="mt-5 w-full py-3.5 rounded-2xl bg-emerald-600 text-white text-sm font-black flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60">
          <CheckCircle2 className="w-4 h-4" />{busy ? tr('Saving…', 'सेव हो रहा है…') : tr('Use these details', 'यही जानकारी इस्तेमाल करें')}
        </button>
        <button type="button" disabled={busy} onClick={() => { skipWaitingForm(form.id); onSkip(); }} className="mt-2 w-full py-3 rounded-2xl text-sm font-bold text-zinc-500 cursor-pointer">
          {hasProfile ? tr('Keep my app details', 'ऐप की जानकारी ही रखें') : tr('This is not me, fill it myself', 'यह मेरा नहीं है, मैं खुद भरूँगा/भरूँगी')}
        </button>
      </div>
    </div>
  );
};
