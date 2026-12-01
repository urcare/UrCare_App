import React, { useState } from 'react';
import { confirmAiUse } from './AiUseConfirm';
import { AIResultNotice } from './AIResultNotice';
import { X, Upload, FileText, Check, AlertCircle, RefreshCw, CalendarClock, Sparkles, Files } from 'lucide-react';
import { uploadCustomDailyPlan, saveMergedDailyPlan, CustomDailyPlanResult, DailyPlanSectionInput } from '../utils/supabase';
import { renderPdfPagesToImages, getPdfPageCount } from '../utils/pdfToImages';
import { useLanguage } from '../context/LanguageContext';
import { iosWording } from './iosEdition';
import { playClickSound, playSuccessChime } from '../utils/soundEffects';

interface UploadDailyPlanModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called once a plan has been successfully extracted & saved, so the
   *  parent can re-fetch today's plan and show the new one immediately. */
  onUploaded: () => void;
  /** When set, saves this plan for a family member (see FamilyViewSwitcher)
   *  instead of the signed-in account. */
  dependentId?: string | null;
}

/** What step of a PDF upload is currently running — shown as live progress
 *  instead of one opaque spinner, since a long PDF (this modal has been
 *  tested against 60+ page doctor printouts) can take a while. Not shown at
 *  all for a plain photo upload, which is still a single fast call.
 *  - 'reading': the whole-PDF-in-one-call path (see handleAnalyzePdfNative)
 *    — the common case whenever Claude is configured, since Claude reads
 *    PDF bytes natively.
 *  - 'rendering'/'extracting'/'saving': the legacy page-by-page fallback
 *    (see handleAnalyzePdfPageByPage), only actually used when the backend
 *    reports the PDF isn't natively supported (Groq-only, no Claude key). */
interface PdfProgress {
  phase: 'reading' | 'rendering' | 'extracting' | 'saving';
  page?: number;
  totalPages?: number;
}

/** Lets a user upload a daily routine they already have (e.g. from their own
 *  doctor, or their own handwritten schedule) as a photo OR a PDF — the AI
 *  extracts it into the app's own time-ordered plan format, and it is kept
 *  as a separate "My Uploaded Plan" for 35 days — the built-in UrCare plan
 *  is never changed (see the plan switcher in RecommendationsView).
 *
 *  A PDF is sent whole, in one call (see /api/analyze-daily-plan +
 *  handleAnalyzePdfNative) — Claude reads PDF bytes natively, so the model
 *  sees every page at once instead of each page being read in isolation
 *  with zero context of the others (which used to cause inconsistent time
 *  inference and made a multi-page plan read like several unrelated
 *  fragments). If the backend reports the PDF isn't natively supported
 *  (Groq-only, no Claude key configured), this transparently falls back to
 *  the old approach: render the PDF to one image per page in the browser
 *  (pdfToImages.ts), read each page with its own AI call, and merge every
 *  page's steps together at the end — still handling even a 60+ page
 *  doctor's printout, just less ideally than the native path. */
export const UploadDailyPlanModal: React.FC<UploadDailyPlanModalProps> = ({ isOpen, onClose, onUploaded, dependentId }) => {
  const { language } = useLanguage();
  const tr = (en: string, hi: string) => iosWording(language === 'hi' ? hi : en);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [pdfPageCount, setPdfPageCount] = useState<number | null>(null);
  const [isReadingFile, setIsReadingFile] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [pdfProgress, setPdfProgress] = useState<PdfProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CustomDailyPlanResult | null>(null);
  const [pdfSummary, setPdfSummary] = useState<{ pagesRead: number; totalPages: number; truncated: boolean } | null>(null);
  const [pdfFailedPages, setPdfFailedPages] = useState(0);

  if (!isOpen) return null;

  const isPdf = selectedFile?.type === 'application/pdf';

  const reset = () => {
    setSelectedFile(null);
    setFileBase64(null);
    setPdfPageCount(null);
    setError(null);
    setResult(null);
    setPdfProgress(null);
    setPdfSummary(null);
    setPdfFailedPages(0);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || !e.target.files[0]) return;
    const file = e.target.files[0];
    setSelectedFile(file);
    setError(null);
    setResult(null);
    setPdfSummary(null);
    setPdfPageCount(null);

    if (file.type === 'application/pdf') {
      // No FileReader/base64 needed here — pdf.js renders each page to its
      // own image only once the user hits Analyze. Just grab the page count
      // up front so the picker can say "62-page PDF" right away.
      setFileBase64(null);
      setIsReadingFile(true);
      getPdfPageCount(file)
        .then((count) => setPdfPageCount(count))
        .catch(() => setError(tr('Could not open this PDF. Please try a different file.', 'यह PDF नहीं खोली जा सकी। कृपया दूसरी फ़ाइल आज़माएं।')))
        .finally(() => setIsReadingFile(false));
      return;
    }

    setIsReadingFile(true);
    const reader = new FileReader();
    reader.onloadend = () => {
      setFileBase64(reader.result as string);
      setIsReadingFile(false);
    };
    reader.onerror = () => {
      setIsReadingFile(false);
      setError(tr('Could not read this file. Please try again.', 'फ़ाइल पढ़ी नहीं जा सकी। कृपया दोबारा कोशिश करें।'));
    };
    reader.readAsDataURL(file);
  };

  /** The primary path for a PDF: send the whole file in one call, read
   *  natively by Claude (see server.ts's isWholePdf branch). Falls back to
   *  the page-by-page approach below only if the backend reports the PDF
   *  isn't natively supported — never on a genuine "this isn't a real
   *  schedule" rejection, which is shown as-is. */
  const handleAnalyzePdfNative = async (file: File) => {
    setPdfProgress({ phase: 'reading', totalPages: pdfPageCount || undefined });
    const fileBase64: string = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error(tr('Could not read this file. Please try again.', 'यह फ़ाइल पढ़ी नहीं जा सकी। कृपया दोबारा कोशिश करें।')));
      reader.readAsDataURL(file);
    });

    const data = await uploadCustomDailyPlan(fileBase64, 'application/pdf', true, dependentId);

    if (data.pdfNotSupported) {
      // No Claude key configured server-side — the one case where silently
      // switching strategy (instead of surfacing this as a rejection) is
      // the right call, since it's a backend-capability gap, not anything
      // about this specific file.
      await handleAnalyzePdfPageByPage(file);
      return;
    }
    if (!data.isValidPlan) {
      const base = data.rejectionReason || tr('Could not find a daily schedule in this PDF. Please try a clearer file, or upload a photo instead.', 'इस PDF में डेली शेड्यूल नहीं मिला। कृपया साफ़ फ़ाइल आज़माएं, या फोटो अपलोड करें।');
      setError(data.debugReason ? `${base} (${data.debugReason})` : base);
      return;
    }

    setPdfSummary({ pagesRead: pdfPageCount || 1, totalPages: pdfPageCount || 1, truncated: false });
    setResult(data);
    playSuccessChime();
  };

  /** Legacy fallback — only actually reached when the backend has no Claude
   *  key configured (Groq can't read PDF bytes at all), via
   *  handleAnalyzePdfNative above. Renders the PDF to one image per page in
   *  the browser and reads each page with its own AI call, since that's
   *  the only way a Groq-only backend can handle a PDF at all. */
  const handleAnalyzePdfPageByPage = async (file: File) => {
    setPdfProgress({ phase: 'rendering', page: 0, totalPages: pdfPageCount || 0 });
    const { images, totalPages, truncated } = await renderPdfPagesToImages(file, (pageDone, totalToRender) => {
      setPdfProgress({ phase: 'rendering', page: pageDone, totalPages: totalToRender });
    });

    const allSections: DailyPlanSectionInput[] = [];
    let failedPages = 0;
    for (let i = 0; i < images.length; i++) {
      setPdfProgress({ phase: 'extracting', page: i + 1, totalPages: images.length });
      const pageResult = await uploadCustomDailyPlan(images[i], 'image/jpeg', false);
      if (pageResult.isValidPlan && pageResult.sections && pageResult.sections.length > 0) {
        allSections.push(...pageResult.sections.map((s) => ({ timeLabel: s.timeLabel, title: s.title, body: s.body })));
      } else if (pageResult.analysisFailed) {
        // The server already retries a rate-limited page itself (see
        // waitForVisionBudget/callGroqForJson) — this only happens if that
        // was genuinely exhausted, so it's worth telling the user rather
        // than letting the page silently vanish from their plan.
        failedPages++;
      }
      // No artificial delay here anymore — the server itself now waits for
      // real vision-model budget before every call (see callGroqForJson),
      // so pacing happens exactly when it's actually needed instead of a
      // flat guess added on top of it.
    }
    setPdfFailedPages(failedPages);

    if (allSections.length === 0) {
      setError(tr(
        'Could not find a daily schedule on any page of this PDF. Please try a clearer file, or upload a photo instead.',
        'इस PDF के किसी भी पेज पर डेली शेड्यूल नहीं मिला। कृपया साफ़ फ़ाइल आज़माएं, या फोटो अपलोड करें।'
      ));
      return;
    }

    setPdfProgress({ phase: 'saving' });
    const saved = await saveMergedDailyPlan(allSections, dependentId);
    if (!saved.isValidPlan) {
      setError(saved.rejectionReason || tr('Could not save this plan right now.', 'यह प्लान अभी सहेजा नहीं जा सका।'));
      return;
    }
    setPdfSummary({ pagesRead: images.length, totalPages, truncated });
    setResult(saved);
    playSuccessChime();
  };

  const handleAnalyze = async () => {
    if (!selectedFile) {
      setError(tr('Please choose a photo or PDF of your daily plan first.', 'कृपया पहले अपने डेली प्लान की फोटो या PDF चुनें।'));
      return;
    }
    if (!(await confirmAiUse('plan_upload', tr))) return;
    playClickSound(700);
    setIsAnalyzing(true);
    setError(null);

    try {
      if (isPdf) {
        await handleAnalyzePdfNative(selectedFile);
      } else {
        if (!fileBase64) {
          setError(tr('Please wait for the file to finish loading.', 'कृपया फ़ाइल लोड होने तक प्रतीक्षा करें।'));
          return;
        }
        const data = await uploadCustomDailyPlan(fileBase64, selectedFile.type || 'image/jpeg', true, dependentId);
        if (!data.isValidPlan) {
          const base = data.rejectionReason || tr('Could not extract a plan from this. Please try a clearer photo.', 'इससे कोई प्लान नहीं निकाला जा सका। कृपया साफ़ फोटो आज़माएं।');
          setError(data.debugReason ? `${base} (${data.debugReason})` : base);
          return;
        }
        setResult(data);
        playSuccessChime();
      }
    } catch (err: any) {
      setError(err?.message || tr('Could not read this file. Please try again.', 'यह फ़ाइल पढ़ी नहीं जा सकी। कृपया दोबारा कोशिश करें।'));
    } finally {
      setIsAnalyzing(false);
      setPdfProgress(null);
    }
  };

  const handleDone = () => {
    onUploaded();
    handleClose();
  };

  const analyzeButtonLabel = (() => {
    if (!isAnalyzing) return tr('Extract & Use This Plan', 'निकालें व यह प्लान उपयोग करें');
    if (pdfProgress?.phase === 'reading') {
      return pdfProgress.totalPages
        ? tr(`Reading all ${pdfProgress.totalPages} pages of your plan…`, `आपके प्लान के सभी ${pdfProgress.totalPages} पेज पढ़े जा रहे हैं…`)
        : tr('Reading your plan…', 'आपका प्लान पढ़ा जा रहा है…');
    }
    if (pdfProgress?.phase === 'rendering') return tr(`Reading page ${pdfProgress.page || 0} of ${pdfProgress.totalPages || '…'}…`, `पेज ${pdfProgress.page || 0} / ${pdfProgress.totalPages || '…'} पढ़ा जा रहा है…`);
    if (pdfProgress?.phase === 'extracting') return tr(`Analyzing page ${pdfProgress.page || 0} of ${pdfProgress.totalPages || '…'}…`, `पेज ${pdfProgress.page || 0} / ${pdfProgress.totalPages || '…'} का विश्लेषण हो रहा है…`);
    if (pdfProgress?.phase === 'saving') return tr('Saving your plan…', 'आपका प्लान सहेजा जा रहा है…');
    return tr('Extracting your plan...', 'आपका प्लान निकाला जा रहा है...');
  })();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="w-full max-w-lg bg-white border border-emerald-200 rounded-3xl p-6 text-zinc-900 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-200 max-h-[90vh] overflow-y-auto">

        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center">
              <CalendarClock className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-zinc-900">{tr('Upload Your Own Daily Plan', 'अपना डेली प्लान अपलोड करें')}</h3>
              <p className="text-[11px] text-zinc-500">{tr('Opens as a separate plan for 35 days — your UrCare plan stays as it is', '35 दिनों के लिए अलग प्लान के रूप में खुलेगा — आपका UrCare प्लान वैसा ही रहेगा')}</p>
            </div>
          </div>
          <button type="button" onClick={handleClose} className="p-1.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 text-zinc-500 hover:text-zinc-900 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {result ? (
          /* SUCCESS VIEW — extracted plan preview */
          <div className="space-y-4">
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs flex items-start gap-2">
              <Check className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                {tr(
                  'Your plan is ready! It now shows as "My Uploaded Plan" in the Plan tab for the next 35 days. Your UrCare plan is not changed — you can switch between the two anytime, and edit or delete your plan whenever you like.',
                  'आपका प्लान तैयार है! यह अगले 35 दिनों तक Plan टैब में "मेरा अपलोड किया प्लान" के रूप में दिखेगा। आपका UrCare प्लान नहीं बदला है — आप कभी भी दोनों के बीच बदल सकते हैं, और अपना प्लान जब चाहें बदल या डिलीट कर सकते हैं।'
                )}
              </span>
            </div>

            <AIResultNotice feature="plan" />

            {pdfSummary && (
              <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200 text-[11px] text-zinc-500 flex items-start gap-2">
                <Files className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                <span>
                  {pdfSummary.truncated
                    ? tr(
                        `Scanned the first ${pdfSummary.pagesRead} of ${pdfSummary.totalPages} pages and found ${result.sections?.length || 0} steps.`,
                        `${pdfSummary.totalPages} में से पहले ${pdfSummary.pagesRead} पेज स्कैन किए और ${result.sections?.length || 0} चरण मिले।`
                      )
                    : tr(
                        `Scanned all ${pdfSummary.totalPages} page${pdfSummary.totalPages === 1 ? '' : 's'} of your PDF and found ${result.sections?.length || 0} steps.`,
                        `आपके PDF के सभी ${pdfSummary.totalPages} पेज स्कैन किए और ${result.sections?.length || 0} चरण मिले।`
                      )}
                </span>
              </div>
            )}

            {pdfFailedPages > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex items-start gap-2">
                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                <span>
                  {tr(
                    `${pdfFailedPages} page${pdfFailedPages === 1 ? '' : 's'} could not be read after multiple tries and may be missing from your plan below. You can re-upload just that page as a photo to add it.`,
                    `${pdfFailedPages} पेज कई कोशिशों के बाद भी नहीं पढ़े जा सके और शायद आपके नीचे दिए प्लान में शामिल न हों। उस पेज को फोटो के रूप में दोबारा अपलोड कर सकते हैं।`
                  )}
                </span>
              </div>
            )}

            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {(result.sections || []).map((s) => (
                <div key={s.id} className="p-3 rounded-xl bg-zinc-50 border border-zinc-200 flex items-start gap-2.5">
                  {s.timeLabel && (
                    <span className="text-[10px] font-black text-emerald-600 shrink-0 pt-0.5 whitespace-nowrap">{s.timeLabel}</span>
                  )}
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-zinc-900">{s.title}</div>
                    <div className="text-[11px] text-zinc-500 mt-0.5">{s.body}</div>
                  </div>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={handleDone}
              className="w-full py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/25 transition-all cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              <span>{tr('View My Plan', 'मेरा प्लान देखें')}</span>
            </button>
          </div>
        ) : (
          /* UPLOAD FORM */
          <div className="space-y-4">
            <p className="text-xs text-zinc-500 leading-relaxed">
              {tr(
                'Already have a daily routine from your own doctor or nutritionist, or your own handwritten schedule? Upload a photo or PDF here — even a long, multi-page PDF — and UrCare will read it and keep it as your separate "My Uploaded Plan" for the next 35 days. Your UrCare plan is not changed. If you already have an uploaded plan, this new one replaces it.',
                'क्या आपके पास पहले से अपने डॉक्टर या न्यूट्रिशनिस्ट का दिया हुआ डेली रूटीन है, या अपना हाथ से लिखा शेड्यूल है? यहां फोटो या PDF अपलोड करें — लंबी, कई-पेज वाली PDF भी — UrCare इसे पढ़कर अगले 35 दिनों तक आपके अलग "मेरा अपलोड किया प्लान" के रूप में रखेगा। आपका UrCare प्लान नहीं बदलेगा। अगर पहले से कोई अपलोड किया प्लान है, तो यह नया प्लान उसकी जगह ले लेगा।'
              )}
            </p>

            <div
              onClick={() => document.getElementById('daily-plan-file-input')?.click()}
              className="p-6 border-2 border-dashed border-zinc-300 hover:border-emerald-500 bg-zinc-50 hover:bg-zinc-100 rounded-3xl text-center cursor-pointer transition-all space-y-3"
            >
              <input id="daily-plan-file-input" type="file" accept="image/*,application/pdf" className="hidden" onChange={handleFileChange} />
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mx-auto">
                {isPdf ? <Files className="w-6 h-6" /> : <Upload className="w-6 h-6" />}
              </div>
              <div className="space-y-1">
                <p className="text-sm font-black text-zinc-900">
                  {selectedFile ? selectedFile.name : tr('Click to Upload a Photo or PDF', 'फोटो या PDF अपलोड करने हेतु क्लिक करें')}
                </p>
                <p className="text-xs text-zinc-500">
                  {isPdf && pdfPageCount
                    ? tr(`${pdfPageCount}-page PDF — long PDFs are fully supported`, `${pdfPageCount}-पेज PDF — लंबी PDF भी पूरी तरह समर्थित है`)
                    : tr('Your own daily routine, in any format', 'आपका अपना डेली रूटीन, किसी भी फॉर्मेट में')}
                </p>
              </div>
              {selectedFile && (
                <span className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-3 py-1 rounded-full border ${
                  isReadingFile ? 'text-amber-700 bg-amber-50 border-amber-200' : 'text-emerald-700 bg-emerald-50 border-emerald-200'
                }`}>
                  {isReadingFile && <RefreshCw className="w-3 h-3 animate-spin" />}
                  <span>{isReadingFile ? tr('Reading file…', 'फाइल पढ़ी जा रही है…') : tr('Ready to analyze', 'विश्लेषण हेतु तैयार')}</span>
                </span>
              )}
            </div>

            {isPdf && (
              <p className="text-[10px] text-zinc-500 leading-relaxed flex items-start gap-1.5">
                <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" />
                <span>
                  {tr(
                    'A long PDF can take a little while to read — you\'ll see live progress below once you tap Extract.',
                    'लंबी PDF पढ़ने में थोड़ा समय लग सकता है — Extract दबाने पर नीचे लाइव प्रगति दिखेगी।'
                  )}
                </span>
              </p>
            )}

            {error && (
              <div className="flex items-center gap-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="button"
              onClick={handleAnalyze}
              disabled={isAnalyzing || isReadingFile || !selectedFile}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-98 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 disabled:opacity-50 transition-all cursor-pointer"
            >
              {isAnalyzing ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                  <span>{analyzeButtonLabel}</span>
                </>
              ) : (
                <>
                  <FileText className="w-4 h-4" />
                  <span>{analyzeButtonLabel}</span>
                </>
              )}
            </button>

            {/* Progress bar — a real fraction for the page-by-page fallback
                (which has actual discrete steps to report), or a single
                indeterminate sweep for the native whole-PDF read (one atomic
                call with no partial progress to show — a bar stuck at a
                fixed %, or jumping straight to 100%, would look broken). */}
            {isAnalyzing && isPdf && pdfProgress?.phase === 'reading' ? (
              <div className="h-1.5 rounded-full bg-zinc-100 overflow-hidden">
                <div className="h-full w-1/3 bg-emerald-500 rounded-full animate-[indeterminate-sweep_1.1s_ease-in-out_infinite]" />
              </div>
            ) : isAnalyzing && isPdf && pdfProgress && pdfProgress.totalPages ? (
              <div className="h-1.5 rounded-full bg-zinc-100 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-300 ease-out"
                  style={{ width: `${Math.min(100, ((pdfProgress.page || 0) / pdfProgress.totalPages) * 100)}%` }}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
};
