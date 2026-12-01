import React, { useState, useEffect } from 'react';
import { confirmAiUse } from './AiUseConfirm';
import { AIResultNotice } from './AIResultNotice';
import { ensureAIConsent, AI_CONSENT_DECLINED_MESSAGE } from '../utils/aiConsent';
import { 
  Upload, FileText, CheckCircle2, Sparkles, RefreshCw, Type, AlertCircle, 
  Cpu, Activity, ShieldCheck, HeartPulse, Stethoscope, ArrowRight, Check, Zap, Eye
} from 'lucide-react';
import { MedicalReportAnalysis, Biomarker } from '../types';
import { ReportPhotoViewer } from './ReportPhotoViewer';
import { Language, translations } from '../utils/translations';
import { playClickSound, playSuccessChime } from '../utils/soundEffects';
import { useLanguage } from '../context/LanguageContext';
import { iosWording } from './iosEdition';
import { authedFetch } from '../utils/supabase';

interface ReportUploaderProps {
  /** `addedConditions` — real condition labels the server deterministically
   *  added to health_profiles.existing_concerns because of an abnormal
   *  finding on THIS report (see /api/analyze-report); empty/undefined when
   *  nothing new was found. Lets the caller refresh the Daily Plan/profile
   *  state so it's immediately in sync, not just on the next reload. */
  onReportAnalyzed: (analysis: MedicalReportAnalysis, addedConditions?: string[]) => void;
  currentAnalysis?: MedicalReportAnalysis;
  onSkip?: () => void;
  onDone?: () => void;
  standalone?: boolean;
  lang?: Language;
  userAccount?: { uid?: string; displayName?: string; email?: string } | null;
}

export const ReportUploader: React.FC<ReportUploaderProps> = ({
  onReportAnalyzed,
  currentAnalysis,
  onSkip,
  onDone,
  standalone = false,
  lang,
  userAccount,
}) => {
  // The global language toggle (useLanguage) is the source of truth — the
  // `lang` prop is legacy and only overrides it if a caller explicitly passes one.
  const { language: globalLanguage } = useLanguage();
  const lang2: Language = lang || globalLanguage;
  const t = translations[lang2] || translations.en;
  const tr = (en: string, hi: string) => iosWording(lang2 === 'hi' ? hi : en);

  // 2 Modes: 'upload' | 'text' (Edit)
  const [inputMode, setInputMode] = useState<'upload' | 'text'>('upload');
  
  // File state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null); // image preview only (shown in the viewer)
  const [fileBase64, setFileBase64] = useState<string | null>(null); // any accepted file (image or PDF) sent to the AI
  const [isReadingFile, setIsReadingFile] = useState(false);
  
  // Text input state
  const [reportText, setReportText] = useState<string>('');
  
  // Simulation & Analysis state
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanStageIndex, setScanStageIndex] = useState(0);
  const [extractedPreviewItems, setExtractedPreviewItems] = useState<{ label: string; val: string; status: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [analysisResult, setAnalysisResult] = useState<MedicalReportAnalysis | null>(currentAnalysis || null);
  // Conditions the server just added because of this report's own findings
  // (see /api/analyze-report) — shown as a small banner, and re-sent on
  // "Done" too so the caller stays in sync either way this screen exits.
  const [addedConditions, setAddedConditions] = useState<string[]>([]);

  const scanStages = [
    { title: 'Optical Scanning & Parsing Document Structure', icon: FileText },
    { title: 'Extracting Glycemic Biomarkers & HbA1c Levels', icon: Activity },
    { title: 'Analyzing Lipid Profile & Cardiovascular Risk Factors', icon: HeartPulse },
    { title: 'Evaluating Micronutrients, Thyroid & Renal Markers', icon: Cpu },
    { title: 'Calibrating UrCare Precision Caloric & Protein Split', icon: ShieldCheck },
  ];

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      // The server's JSON body limit is 25 MB and base64 adds ~33%, so cap
      // the raw file at 15 MB with a clear message instead of a vague failure.
      if (file.size > 15 * 1024 * 1024) {
        setError(lang2 === 'hi' ? 'फ़ाइल बहुत बड़ी है (15 MB से ज़्यादा)। कृपया छोटी फ़ाइल चुनें।' : 'This file is too large (over 15 MB). Please choose a smaller file.');
        e.target.value = '';
        return;
      }
      setSelectedFile(file);
      setError(null);
      setFileBase64(null);
      setPreviewUrl(null);

      // Read the image into base64 to send to the scanner.
      setIsReadingFile(true);
      const reader = new FileReader();
      reader.onloadend = () => {
        const dataUrl = reader.result as string;
        setFileBase64(dataUrl);
        if (file.type.startsWith('image/')) {
          setPreviewUrl(dataUrl);
        }
        setIsReadingFile(false);
      };
      reader.onerror = () => {
        setIsReadingFile(false);
        setError(lang2 === 'hi' ? 'फ़ाइल पढ़ी नहीं जा सकी। कृपया दोबारा कोशिश करें।' : 'Could not read this file. Please try again.');
      };
      reader.readAsDataURL(file);
    }
  };

  const handleLoadSample = (sampleType: 'diabetic' | 'lipid' | 'thyroid') => {
    playClickSound(600);
    setInputMode('text');
    if (sampleType === 'diabetic') {
      setReportText('Fasting Blood Sugar: 128 mg/dL (High)\nPost-Prandial Glucose: 192 mg/dL (Elevated)\nHbA1c: 7.2% (Diabetic Range)\nInsulin Fasting: 16.4 uIU/mL\nKidney Serum Creatinine: 0.9 mg/dL (Normal)');
    } else if (sampleType === 'lipid') {
      setReportText('Total Cholesterol: 242 mg/dL (High)\nTriglycerides: 215 mg/dL (Borderline High)\nHDL (Good Cholesterol): 38 mg/dL (Low)\nLDL (Bad Cholesterol): 161 mg/dL (High)\nLiver SGPT/ALT: 34 U/L (Normal)');
    } else {
      setReportText('TSH (Thyroid Stimulating Hormone): 5.8 uIU/mL (Subclinical High)\nFree T4: 1.1 ng/dL (Normal)\nVitamin D3: 16.2 ng/mL (Deficient)\nVitamin B12: 185 pg/mL (Low)\nHemoglobin: 13.8 g/dL (Normal)');
    }
    setError(null);
  };

  const handleAnalyze = async () => {
    if (inputMode === 'upload' && !selectedFile) {
      setError(lang2 === 'hi' ? 'कृपया अपनी रिपोर्ट की फोटो चुनें।' : 'Please select a lab report photo.');
      return;
    }
    if (inputMode === 'text' && !reportText.trim()) {
      setError(lang2 === 'hi' ? 'कृपया अपनी रिपोर्ट के पैरामीटर्स या टेक्स्ट यहाँ लिखें।' : 'Please enter or paste your lab report text.');
      return;
    }
    if (inputMode === 'upload' && selectedFile && isReadingFile) {
      setError(lang2 === 'hi' ? 'फ़ाइल अभी तैयार हो रही है, एक पल रुकें।' : 'Still preparing your file — please wait a moment and try again.');
      return;
    }
    if (inputMode === 'upload' && selectedFile && !fileBase64) {
      setError(lang2 === 'hi'
        ? 'फ़ाइल पढ़ी नहीं जा सकी। कृपया दोबारा अपलोड करें।'
        : "We couldn't read that file. Please try uploading it again.");
      return;
    }

    if (!(await ensureAIConsent())) {
      setError(lang2 === 'hi' ? AI_CONSENT_DECLINED_MESSAGE.hi : AI_CONSENT_DECLINED_MESSAGE.en);
      return;
    }

    if (!(await confirmAiUse('report', tr))) return;

    playClickSound(750);
    setIsAnalyzing(true);
    setError(null);
    setAddedConditions([]);
    setScanProgress(25);

    const progressTimer1 = setTimeout(() => setScanProgress(70), 180);
    const progressTimer2 = setTimeout(() => setScanProgress(95), 320);

    const reportName = inputMode === 'upload'
      ? (selectedFile?.name || tr('Diagnostic Lab Report', 'डायग्नोस्टिक लैब रिपोर्ट'))
      : tr('Diagnostic Lab Record', 'डायग्नोस्टिक लैब रिकॉर्ड');

    try {
      const res = await authedFetch('/api/analyze-report', {
        method: 'POST',
        body: JSON.stringify({
          imageBase64: fileBase64 || undefined,
          mimeType: selectedFile?.type,
          reportText: reportText.trim() || undefined,
          reportType: reportName,
        }),
      });
      const data = await res.json();

      if (res.status === 401) {
        setError(lang2 === 'hi' ? 'कृपया दोबारा साइन इन करें।' : 'Please sign in again.');
        setScanProgress(0);
        setIsAnalyzing(false);
        return;
      }

      clearTimeout(progressTimer1);
      clearTimeout(progressTimer2);

      if (data.isValidReport === false) {
        // Not an actual medical report — reject it instead of filing fake biomarkers.
        setError(data.rejectionReason || (lang2 === 'hi'
          ? 'यह एक वास्तविक मेडिकल/लैब रिपोर्ट नहीं लगती। कृपया असली लैब रिपोर्ट अपलोड करें।'
          : 'This does not look like a real medical/lab report. Please upload an actual lab report.'));
        setScanProgress(0);
        setIsAnalyzing(false);
        return;
      }

      if (data.analysisFailed || data.isValidReport == null) {
        const base = data.rejectionReason || (lang2 === 'hi' ? 'अभी जांच नहीं हो सकी, दोबारा कोशिश करें।' : 'Could not analyze this right now. Please try again.');
        // debugReason (the real underlying error, e.g. from Groq) is appended
        // in parentheses when present — this generic message alone gave no
        // way to tell a rate limit apart from a real outage from a bad
        // upload without server log access, so surfacing it here is what
        // actually lets a repeat failure be diagnosed from the phone itself.
        setError(data.debugReason ? `${base} (${data.debugReason})` : base);
        setScanProgress(0);
        setIsAnalyzing(false);
        return;
      }

      const finalReport: MedicalReportAnalysis = {
        // The server already saved this report to Supabase under this id — reuse it,
        // never mint a new one client-side.
        id: data.id,
        userId: userAccount?.uid || 'usr_current',
        userName: userAccount?.displayName || tr('Active Member', 'सक्रिय सदस्य'),
        reportName: data.reportName || reportName,
        uploadedAt: data.uploadedAt || new Date().toISOString(),
        imageUrl: previewUrl || undefined,
        reportText: reportText.trim() || undefined,
        summary: data.summary || tr('Diagnostic report document uploaded and filed in clinical records.', 'डायग्नोस्टिक रिपोर्ट दस्तावेज़ अपलोड कर क्लिनिकल रिकॉर्ड में दर्ज किया गया।'),
        biomarkers: (data.biomarkers as Biomarker[]) || [],
        identifiedRisks: data.identifiedRisks || [],
        dietaryRecommendations: data.dietaryRecommendations || [],
        macroAdjustments: data.macroAdjustments || {
          keyNutrientsToBoost: [],
          foodsToAvoid: [],
        },
        recommendedConditions: data.recommendedConditions || [],
        preExistingConditions: data.preExistingConditions || [],
        addedConditions: data.addedConditions || [],
      };

      const newConditions: string[] = Array.isArray(data.addedConditions) ? data.addedConditions : [];
      setScanProgress(100);
      setAnalysisResult(finalReport);
      setAddedConditions(newConditions);
      onReportAnalyzed(finalReport, newConditions);
      playSuccessChime();
      setIsAnalyzing(false);
    } catch (err) {
      clearTimeout(progressTimer1);
      clearTimeout(progressTimer2);
      console.error(err);
      setError(lang2 === 'hi' ? 'स्कैन सर्विस से संपर्क नहीं हो सका। कृपया दोबारा कोशिश करें।' : 'Could not reach the scanning service. Please check your connection and try again.');
      setScanProgress(0);
      setIsAnalyzing(false);
    }
  };

  const handleDoneClick = () => {
    playSuccessChime();
    if (analysisResult) {
      onReportAnalyzed(analysisResult, addedConditions);
    }
    if (onDone) {
      onDone();
    }
  };

  return (
    <div id="report-uploader-card" className="w-full space-y-4 text-left">
      
      {/* 2 Tabs: Upload File | Edit */}
      <div className="grid grid-cols-2 gap-1.5 p-1 bg-zinc-100 border border-zinc-200 rounded-2xl">
        <button
          type="button"
          onClick={() => { setInputMode('upload'); setError(null); }}
          className={`py-2 px-3 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all cursor-pointer ${
            inputMode === 'upload'
              ? 'bg-emerald-600 text-white shadow-md'
              : 'text-zinc-500 hover:text-zinc-900'
          }`}
        >
          <Upload className="w-4 h-4" />
          <span>{tr('Upload File', 'फाइल अपलोड करें')}</span>
        </button>

        <button
          type="button"
          onClick={() => { setInputMode('text'); setError(null); }}
          className={`py-2 px-3 rounded-xl text-xs font-black uppercase tracking-wider flex items-center justify-center gap-2 transition-all cursor-pointer ${
            inputMode === 'text'
              ? 'bg-emerald-600 text-white shadow-md'
              : 'text-zinc-500 hover:text-zinc-900'
          }`}
        >
          <FileText className="w-4 h-4" />
          <span>{tr('Edit', 'संपादित करें')}</span>
        </button>
      </div>

      {/* NON-AI CLEAN UPLOAD ANIMATION */}
      {isAnalyzing && (
        <div className="p-8 rounded-3xl bg-white border border-zinc-200 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 text-center">
          <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 mx-auto">
            <Upload className="w-7 h-7 animate-pulse text-emerald-600" />
          </div>
          <div className="space-y-1">
            <h4 className="text-base font-bold text-zinc-900">{tr('Uploading Medical Report...', 'मेडिकल रिपोर्ट अपलोड हो रही है...')}</h4>
            <p className="text-xs text-zinc-500">{tr('Attaching document securely to your health records', 'दस्तावेज़ को सुरक्षित रूप से आपके स्वास्थ्य रिकॉर्ड से जोड़ा जा रहा है')}</p>
          </div>

          <div className="space-y-1.5 max-w-xs mx-auto pt-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-500 font-medium">{tr('Uploading', 'अपलोड हो रहा है')}</span>
              <span className="font-mono font-bold text-emerald-600">{scanProgress}%</span>
            </div>
            <div className="w-full h-2 rounded-full bg-zinc-100 border border-zinc-200 overflow-hidden">
              <div
                className="h-full bg-emerald-500 rounded-full transition-all duration-150"
                style={{ width: `${scanProgress}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* RESULT READY VIEW WITH PHOTO & TEXT (NO AI) */}
      {!isAnalyzing && analysisResult ? (
        <div className="space-y-4 animate-in fade-in">
          {addedConditions.length > 0 && (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-start gap-2.5">
              <Zap className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <p className="text-xs text-emerald-700 font-semibold leading-snug">
                {tr(
                  `Your Daily Plan was updated based on this report — added ${addedConditions.join(', ')}.`,
                  `इस रिपोर्ट के आधार पर आपकी डेली प्लान अपडेट कर दी गई — जोड़ा गया: ${addedConditions.join(', ')}।`
                )}
              </p>
            </div>
          )}
          <ReportPhotoViewer
            report={analysisResult}
            onReupload={() => setAnalysisResult(null)}
            userName={userAccount?.displayName || tr('Member Patient', 'सदस्य रोगी')}
            theme="light"
          />
          <AIResultNotice feature="report" />

          <div className="flex flex-col sm:flex-row items-center gap-2 pt-1">
            <button
              type="button"
              id="report-done-apply-btn"
              onClick={handleDoneClick}
              className="flex-1 w-full py-3.5 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-white font-black text-xs uppercase tracking-wider transition-all cursor-pointer shadow-lg shadow-emerald-500/25 flex items-center justify-center gap-2"
            >
              <Check className="w-4 h-4 stroke-[3]" />
              <span>{tr('Done • Apply & View Dashboard', 'पूर्ण • लागू करें व डैशबोर्ड देखें')}</span>
            </button>

            <button
              type="button"
              onClick={() => setAnalysisResult(null)}
              className="w-full sm:w-auto px-5 py-3.5 rounded-2xl bg-zinc-100 hover:bg-zinc-200 text-zinc-900 font-bold text-xs transition-colors cursor-pointer"
            >
              {tr('Upload Another', 'एक और अपलोड करें')}
            </button>
          </div>
        </div>
      ) : null}

      {/* INPUT FORMS (Shown when not analyzing and no active result) */}
      {!isAnalyzing && !analysisResult && (
        <div className="space-y-4">
          
          {/* OPTION 1: UPLOAD REPORT PHOTO OR PDF — Claude (the primary AI,
              see callAIForJson in server.ts) reads PDFs natively. If a call
              ever falls back to Groq, the server answers a PDF with a clear
              "please upload a photo" rejection instead. */}
          {inputMode === 'upload' && (
            <div
              onClick={() => document.getElementById('report-file-input')?.click()}
              className="p-6 sm:p-8 border-2 border-dashed border-zinc-300 hover:border-emerald-500 bg-zinc-50 hover:bg-zinc-100 rounded-3xl text-center cursor-pointer transition-all space-y-3"
            >
              <input
                id="report-file-input"
                type="file"
                accept="image/*,application/pdf"
                className="hidden"
                onChange={handleFileChange}
              />
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200 flex items-center justify-center mx-auto">
                <Upload className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-black text-zinc-900">
                  {selectedFile ? selectedFile.name : tr('Click to Upload a Report Photo', 'रिपोर्ट फोटो अपलोड करने हेतु क्लिक करें')}
                </p>
                <p className="text-xs text-zinc-500">
                  {tr('Supports blood test reports or doctor prescriptions — photo or PDF (up to 15 MB)', 'ब्लड टेस्ट रिपोर्ट या डॉक्टर पर्चा — फोटो या PDF (15 MB तक)')}
                </p>
              </div>
              {selectedFile && (
                <span className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-3 py-1 rounded-full border ${
                  isReadingFile
                    ? 'text-amber-700 bg-amber-50 border-amber-200'
                    : 'text-emerald-700 bg-emerald-50 border-emerald-200'
                }`}>
                  {isReadingFile && <RefreshCw className="w-3 h-3 animate-spin" />}
                  <span>
                    {isReadingFile
                      ? tr('Reading file…', 'फाइल पढ़ी जा रही है…')
                      : tr(`Ready to upload: ${(selectedFile.size / 1024).toFixed(0)} KB`, `अपलोड हेतु तैयार: ${(selectedFile.size / 1024).toFixed(0)} KB`)}
                  </span>
                </span>
              )}
            </div>
          )}

          {/* OPTION 2: EDIT / WRITE / PASTE TEXT */}
          {inputMode === 'text' && (
            <div className="space-y-3 p-4 rounded-3xl bg-zinc-50 border border-zinc-200">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-zinc-700 flex items-center gap-1.5">
                  <FileText className="w-4 h-4 text-emerald-600" />
                  <span>{tr('Edit or Enter Lab Report Data', 'लैब रिपोर्ट डेटा संपादित करें या दर्ज करें')}</span>
                </label>
              </div>
              <textarea
                rows={5}
                placeholder={tr(
                  'Type or paste your lab results here (e.g. Fasting Blood Sugar: 115 mg/dL, HbA1c: 6.4%, Total Cholesterol: 215 mg/dL, Vitamin D3: 20 ng/mL, Thyroid: Normal)...',
                  'यहां अपने लैब परिणाम टाइप या पेस्ट करें (जैसे फास्टिंग ब्लड शुगर: 115 mg/dL, HbA1c: 6.4%, कुल कोलेस्ट्रॉल: 215 mg/dL, विटामिन D3: 20 ng/mL, थायरॉइड: सामान्य)...'
                )}
                value={reportText}
                onChange={(e) => setReportText(e.target.value)}
                className="w-full p-3.5 rounded-2xl bg-white border border-zinc-200 focus:border-emerald-600 text-zinc-900 text-xs outline-none transition-colors"
              />

              {/* Presets */}
              <div className="space-y-1.5 pt-1">
                <div className="text-[10px] font-bold text-zinc-500 uppercase">{tr('Quick sample presets:', 'त्वरित नमूना प्रीसेट:')}</div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleLoadSample('diabetic')}
                    className="px-2.5 py-1.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-700 text-[10px] font-bold flex items-center gap-1 border border-zinc-200 cursor-pointer"
                  >
                    <span>🩸 {tr('Diabetic HbA1c (7.2%)', 'डायबिटिक HbA1c (7.2%)')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleLoadSample('lipid')}
                    className="px-2.5 py-1.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-700 text-[10px] font-bold flex items-center gap-1 border border-zinc-200 cursor-pointer"
                  >
                    <span>🫀 {tr('High Cholesterol (242 mg/dL)', 'उच्च कोलेस्ट्रॉल (242 mg/dL)')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleLoadSample('thyroid')}
                    className="px-2.5 py-1.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-700 text-[10px] font-bold flex items-center gap-1 border border-zinc-200 cursor-pointer"
                  >
                    <span>⚡ {tr('Thyroid & Vit D3 Test', 'थायरॉइड व विटामिन D3 टेस्ट')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {error && (
            <p className="text-xs text-rose-700 bg-rose-50 p-3 rounded-2xl border border-rose-200 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </p>
          )}

          {/* Upload Action Button */}
          <button
            type="button"
            id="upload-report-btn"
            onClick={handleAnalyze}
            disabled={inputMode === 'upload' && isReadingFile}
            className="w-full py-3.5 rounded-2xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed text-white font-black text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all cursor-pointer shadow-lg shadow-emerald-500/25"
          >
            <Upload className="w-4 h-4 stroke-[2.5]" />
            <span>{tr('Upload', 'अपलोड करें')}</span>
          </button>

          {/* Skip option if inside modal */}
          {onSkip && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={onSkip}
                className="w-full py-2.5 rounded-xl text-zinc-500 hover:text-zinc-900 text-xs font-bold transition-all cursor-pointer"
              >
                {tr('Skip for now', 'अभी के लिए छोड़ें')}
              </button>
            </div>
          )}

        </div>
      )}

    </div>
  );
};

