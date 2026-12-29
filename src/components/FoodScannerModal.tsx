import React, { useState, useRef, useEffect } from 'react';
import { buddyReact } from './BuddyCompanion';
import { AIResultNotice } from './AIResultNotice';
import { ensureAIConsent, AI_CONSENT_DECLINED_MESSAGE } from '../utils/aiConsent';
import {
  X, Camera, Sparkles, Utensils, RefreshCw, Check, Plus,
  AlertCircle, Image as ImageIcon, Upload
} from 'lucide-react';
import { MealItem, UserHealthProfile } from '../types';
import { authedFetch } from '../utils/supabase';
import { useLanguage } from '../context/LanguageContext';
import { iosWording } from './iosEdition';

const MEAL_CATEGORY_LABEL_HI: Record<string, string> = {
  breakfast: 'नाश्ता',
  lunch: 'दोपहर का भोजन',
  dinner: 'रात का भोजन',
  snack: 'नाश्ता (स्नैक)',
};

type MealSlot = 'breakfast' | 'lunch' | 'dinner' | 'snack';

interface FoodScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAddMeal: (meal: MealItem) => void;
  defaultCategory?: 'breakfast' | 'lunch' | 'dinner' | 'snack';
  /** User's onboarding health profile — used to personalize the AI suitability verdict */
  profile?: UserHealthProfile;
}

const SAMPLE_MEALS = [
  'Grilled salmon fillet with quinoa & roasted asparagus',
  '3 scrambled eggs with 1 whole wheat toast and avocado',
  'Chicken breast (180g) with basmati rice and mixed green salad',
  'Greek yogurt (200g) with blueberries, chia seeds, and honey',
  'Paneer tikka wrap with whole wheat roti and mint chutney',
  'Protein whey smoothie with banana, oats, and almond milk',
];

export const FoodScannerModal: React.FC<FoodScannerModalProps> = ({
  isOpen,
  onClose,
  onAddMeal,
  defaultCategory = 'lunch',
  profile,
}) => {
  const [category, setCategory] = useState<'breakfast' | 'lunch' | 'dinner' | 'snack'>(defaultCategory);
  const [description, setDescription] = useState('');
  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scannedResult, setScannedResult] = useState<any | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Advice per meal slot for the scanned meal: the same plate is rated and
  // swapped differently at breakfast, lunch, dinner or as a snack.
  const [slotAdvice, setSlotAdvice] = useState<Partial<Record<MealSlot, any>>>({});
  const [slotLoading, setSlotLoading] = useState<MealSlot | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const slotRequest = useRef(0); // only the latest tap may update the screen
  const { language } = useLanguage();
  const tr = (en: string, hi: string) => iosWording(language === 'hi' ? hi : en);

  // Live camera capture (real-time, not just a file picker)
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const stopCamera = () => {
    setIsCameraOpen(false);
    setCameraStream(null); // the cleanup effect below stops the actual tracks
  };

  // Release the camera whenever the stream changes (a new one starts, or camera
  // closes) AND on unmount — a single source of truth instead of two.
  useEffect(() => {
    return () => {
      cameraStream?.getTracks().forEach((track) => track.stop());
    };
  }, [cameraStream]);

  // Attach the stream to the <video> element once it's actually mounted and
  // React has committed the DOM — a setTimeout(fn, 0) guess was the previous
  // (unreliable) approach and is exactly what caused the black screen: if
  // play() silently rejected, nothing ever surfaced an error either.
  useEffect(() => {
    const video = videoRef.current;
    if (!isCameraOpen || !cameraStream || !video) return;
    video.srcObject = cameraStream;
    const playPromise = video.play();
    if (playPromise?.catch) {
      playPromise.catch((err) => {
        console.error('Camera preview failed to play:', err);
        setCameraError(tr('Could not start the camera preview. Please try again.', 'कैमरा प्रीव्यू शुरू नहीं हो सका। कृपया पुनः प्रयास करें।'));
      });
    }
  }, [isCameraOpen, cameraStream]);

  const startCamera = async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      setCameraStream(stream);
      setIsCameraOpen(true);
    } catch (err) {
      console.error('Camera access failed:', err);
      setCameraError(tr('Could not access the camera. Please allow camera permission, or upload a photo instead.', 'कैमरा एक्सेस नहीं हो सका। कृपया कैमरा अनुमति दें, या इसके बजाय फोटो अपलोड करें।'));
    }
  };

  const handleCapturePhoto = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    setSelectedImage(dataUrl);
    setError(null);
    stopCamera();
  };

  if (!isOpen) return null;

  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      const reader = new FileReader();
      reader.onloadend = () => {
        setSelectedImage(reader.result as string);
        setError(null);
      };
      reader.readAsDataURL(file);
    }
  };

  const profileForAI = profile
    ? {
        goal: profile.goal,
        gender: profile.gender,
        age: profile.age,
        dietaryPreference: profile.dietaryPreference,
        medicalConditions: profile.medicalConditions,
        calculatedPlan: profile.calculatedPlan,
      }
    : undefined;

  const handleSelectSlot = async (slot: MealSlot) => {
    setCategory(slot);
    if (!scannedResult) return;
    const request = ++slotRequest.current;
    setSlotError(null);
    if (slotAdvice[slot]) { setSlotLoading(null); return; }
    setSlotLoading(slot);
    try {
      const res = await authedFetch('/api/analyze-food/slot', {
        method: 'POST',
        body: JSON.stringify({
          meal: {
            name: scannedResult.name || description,
            description,
            servingSize: scannedResult.servingSize,
            calories: scannedResult.calories,
            protein: scannedResult.protein,
            carbs: scannedResult.carbs,
            fats: scannedResult.fats,
            fiber: scannedResult.fiber,
          },
          mealCategory: slot,
          language,
          profile: profileForAI,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (request !== slotRequest.current) return;
      if (!res.ok || !data.suitability) throw new Error('no advice');
      setSlotAdvice((prev) => ({ ...prev, [slot]: data }));
    } catch (err) {
      if (request !== slotRequest.current) return;
      console.error('Meal slot advice failed:', err);
      setSlotError(tr('Could not check this meal for the selected time.', 'चुने गए समय के लिए इस भोजन की जांच नहीं हो सकी।'));
    } finally {
      if (request === slotRequest.current) setSlotLoading(null);
    }
  };

  const clearResult = () => {
    slotRequest.current++;
    setScannedResult(null);
    setSlotAdvice({});
    setSlotLoading(null);
    setSlotError(null);
  };

  // What's shown for the selected slot; undefined while it is being checked.
  const advice = slotAdvice[category];

  const handleAnalyzeFood = async () => {
    if (!description.trim() && !selectedImage) {
      setError(tr('Please type your meal description or upload a food photo.', 'कृपया अपने भोजन का विवरण लिखें या भोजन की फोटो अपलोड करें।'));
      return;
    }

    if (!(await ensureAIConsent())) {
      setError(language === 'hi' ? AI_CONSENT_DECLINED_MESSAGE.hi : AI_CONSENT_DECLINED_MESSAGE.en);
      return;
    }

    setIsScanning(true);
    setError(null);

    try {
      const res = await authedFetch('/api/analyze-food', {
        method: 'POST',
        body: JSON.stringify({
          description: description || 'Healthy food meal',
          imageBase64: selectedImage,
          mealCategory: category,
          language,
          profile: profileForAI,
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 401) {
        setError(tr('Your session expired. Please sign out and sign in again.', 'आपका सत्र समाप्त हो गया। कृपया साइन आउट कर फिर साइन इन करें।'));
        setScannedResult(null);
        return;
      }

      if (!res.ok) {
        setError(data.rejectionReason || data.error || tr(`The scanner couldn't process this (error ${res.status}). Please try again.`, `स्कैनर इसे प्रोसेस नहीं कर सका (त्रुटि ${res.status})। कृपया पुनः प्रयास करें।`));
        setScannedResult(null);
        return;
      }

      if (data.isFood === false) {
        // Scanned/uploaded item is not food — reject clearly instead of showing fake nutrition.
        setError(data.rejectionReason || tr('That does not look like food. Please scan or upload a photo of an actual meal.', 'यह भोजन जैसा नहीं लगता। कृपया किसी वास्तविक भोजन का स्कैन या फोटो अपलोड करें।'));
        setScannedResult(null);
        return;
      }

      if (data.analysisFailed || data.isFood == null) {
        const base = data.rejectionReason || tr('Could not analyze this right now. Please check your connection and try again.', 'अभी इसका विश्लेषण नहीं हो सका। कृपया अपना कनेक्शन जांचें व पुनः प्रयास करें।');
        // debugReason is the real underlying error (e.g. from Groq) — this
        // generic message alone gave no way to tell a rate limit apart from
        // a real outage without server log access, so it's appended here.
        setError(data.debugReason ? `${base} (${data.debugReason})` : base);
        setScannedResult(null);
        return;
      }

      setSlotAdvice({ [category]: data });
      setSlotError(null);
      setScannedResult(data);
      const sc = Number(data.score);
      if (data.suitability === 'avoid' || (sc && sc <= 4)) buddyReact('sad', tr('This plate may raise your sugar — try the swaps 👇', 'यह खाना शुगर बढ़ा सकता है — नीचे के विकल्प देखें 👇'));
      else if (data.suitability === 'excellent' || data.suitability === 'good' || sc >= 7) buddyReact('happy', tr('Great choice for your health! 🥗', 'सेहत के लिए बढ़िया चुनाव! 🥗'));
    } catch (err) {
      console.error(err);
      setError(tr('Could not reach the food scanner. Please check your connection and try scanning again.', 'फूड स्कैनर तक नहीं पहुंच सके। कृपया अपना कनेक्शन जांचें व दोबारा स्कैन करें।'));
      setScannedResult(null);
    } finally {
      setIsScanning(false);
    }
  };

  const handleConfirmAndAdd = () => {
    if (!scannedResult) return;

    const newMeal: MealItem = {
      id: 'meal_' + Date.now(),
      name: scannedResult.name,
      calories: Number(scannedResult.calories) || 350,
      protein: Number(scannedResult.protein) || 25,
      carbs: Number(scannedResult.carbs) || 40,
      fats: Number(scannedResult.fats) || 10,
      fiber: Number(scannedResult.fiber) || 4,
      servingSize: scannedResult.servingSize || '1 portion',
      category,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      imageUrl: selectedImage || undefined,
    };

    onAddMeal(newMeal);
    clearResult();
    setDescription('');
    setSelectedImage(null);
    onClose();
  };

  // FULL-SCREEN LIVE CAMERA — Google Lens style viewfinder, takes over the
  // whole screen while active instead of a small boxed-in preview.
  if (isCameraOpen) {
    return (
      <div id="food-scanner-camera-view" className="fixed inset-0 z-50 bg-black flex flex-col overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          autoPlay
          muted
          className="absolute inset-0 w-full h-full object-cover"
        />
        <canvas ref={canvasRef} className="hidden" />

        {/* Gradient scrims so the top/bottom controls stay legible over any photo */}
        <div className="absolute inset-x-0 top-0 h-36 bg-gradient-to-b from-black/70 via-black/20 to-transparent pointer-events-none" />
        <div className="absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-black/80 via-black/30 to-transparent pointer-events-none" />

        {/* Top bar */}
        <div className="relative z-10 flex items-center justify-between px-5 pt-[max(1.25rem,env(safe-area-inset-top))]">
          <button
            type="button"
            onClick={stopCamera}
            className="w-10 h-10 rounded-full bg-black/40 backdrop-blur-md flex items-center justify-center text-white active:scale-90 transition-transform cursor-pointer"
            title={tr('Close camera', 'कैमरा बंद करें')}
          >
            <X className="w-5 h-5" />
          </button>
          <span className="text-white text-xs font-bold bg-black/40 backdrop-blur-md px-3.5 py-2 rounded-full">
            {tr('Point at your food', 'अपने भोजन की ओर इंगित करें')}
          </span>
          <div className="w-10 h-10" />
        </div>

        {/* Viewfinder — corner-bracket scan frame, centered */}
        <div className="flex-1 flex items-center justify-center relative z-10 pointer-events-none px-8">
          <div className="relative w-full max-w-xs aspect-square">
            <div className="absolute top-0 left-0 w-10 h-10 border-t-[3px] border-l-[3px] border-white rounded-tl-3xl" />
            <div className="absolute top-0 right-0 w-10 h-10 border-t-[3px] border-r-[3px] border-white rounded-tr-3xl" />
            <div className="absolute bottom-0 left-0 w-10 h-10 border-b-[3px] border-l-[3px] border-white rounded-bl-3xl" />
            <div className="absolute bottom-0 right-0 w-10 h-10 border-b-[3px] border-r-[3px] border-white rounded-br-3xl" />
          </div>
        </div>

        {cameraError && (
          <div className="relative z-10 mx-5 mb-3 p-3 rounded-2xl bg-red-950/80 border border-red-500/40 text-red-200 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{cameraError}</span>
          </div>
        )}

        {/* Bottom shutter bar */}
        <div className="relative z-10 flex items-center justify-center pb-[max(2rem,env(safe-area-inset-bottom))] pt-2">
          <button
            type="button"
            onClick={handleCapturePhoto}
            className="w-[72px] h-[72px] rounded-full bg-white/95 ring-4 ring-white/30 active:scale-90 transition-transform flex items-center justify-center shadow-2xl cursor-pointer"
            title={tr('Capture photo', 'फोटो लें')}
          >
            <div className="w-[58px] h-[58px] rounded-full border-2 border-black/10" />
          </button>
        </div>
      </div>
    );
  }

  // Main scanner screen — free for everyone.
  return (
    <div id="food-scanner-modal-backdrop" className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div id="food-scanner-modal" className="w-full max-w-lg bg-white border border-emerald-200 rounded-3xl p-6 text-zinc-900 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-200 max-h-[90vh] overflow-y-auto">

        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 pb-3">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <Camera className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <h3 className="text-base font-bold text-zinc-900">{tr('Scan Food & Macros', 'भोजन व मैक्रो स्कैन करें')}</h3>
              </div>
              <p className="text-[11px] text-zinc-500">{tr('Photo scan or describe meal', 'फोटो स्कैन करें या भोजन बताएं')}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 text-zinc-500 hover:text-zinc-900"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Category selector */}
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-zinc-500">{tr('Select Meal Slot:', 'भोजन का समय चुनें:')}</label>
          <div className="grid grid-cols-4 gap-1.5 bg-zinc-50 p-1 rounded-xl border border-zinc-200 text-xs">
            {(['breakfast', 'lunch', 'dinner', 'snack'] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => handleSelectSlot(cat)}
                disabled={isScanning}
                className={`py-1.5 capitalize rounded-lg font-semibold transition-all ${
                  category === cat ? 'bg-emerald-500 text-white' : 'text-zinc-500 hover:text-zinc-900'
                }`}
              >
                {tr(cat, MEAL_CATEGORY_LABEL_HI[cat])}
              </button>
            ))}
          </div>
        </div>

        {!scannedResult ? (
          <div className="space-y-4">
            {/* Upload or live snap photo */}
            <div>
              <label className="text-xs font-semibold text-zinc-700 block mb-2">{tr('Snap or Upload Food Photo:', 'भोजन की फोटो लें या अपलोड करें:')}</label>

              {selectedImage ? (
                <div className="relative rounded-2xl overflow-hidden border border-emerald-200 bg-zinc-50">
                  <img src={selectedImage} alt="Food to scan" className="w-full h-44 object-cover" />
                  <button
                    type="button"
                    onClick={() => setSelectedImage(null)}
                    className="absolute top-2 right-2 p-1.5 rounded-full bg-black/70 text-white hover:bg-black"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  {cameraError && (
                    <div className="flex items-center gap-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{cameraError}</span>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={startCamera}
                      className="flex flex-col items-center justify-center border-2 border-dashed border-zinc-300 hover:border-emerald-500 rounded-2xl p-6 cursor-pointer bg-zinc-50 transition-colors"
                    >
                      <Camera className="w-8 h-8 text-emerald-600 mb-2" />
                      <span className="text-xs font-bold text-zinc-900">{tr('Take Photo', 'फोटो लें')}</span>
                      <span className="text-[10px] text-zinc-500 mt-1 text-center">{tr('Live camera, real-time', 'लाइव कैमरा, रीयल-टाइम')}</span>
                    </button>

                    <label className="flex flex-col items-center justify-center border-2 border-dashed border-zinc-300 hover:border-emerald-500 rounded-2xl p-6 cursor-pointer bg-zinc-50 transition-colors">
                      <Upload className="w-8 h-8 text-emerald-600 mb-2" />
                      <span className="text-xs font-bold text-zinc-900">{tr('Upload Photo', 'फोटो अपलोड करें')}</span>
                      <span className="text-[10px] text-zinc-500 mt-1 text-center">{tr('From gallery / files', 'गैलरी / फाइलों से')}</span>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={handleImageUpload}
                        className="hidden"
                      />
                    </label>
                  </div>
                  <p className="text-[10px] text-zinc-500 text-center">{tr('Optical camera automatically calculates macros', 'ऑप्टिकल कैमरा स्वचालित रूप से मैक्रो गणना करता है')}</p>
                </div>
              )}
            </div>

            {/* Or Text Description */}
            <div>
              <label className="text-xs font-semibold text-zinc-700 block mb-1">{tr('Or Describe Your Meal:', 'या अपना भोजन बताएं:')}</label>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tr('e.g. 2 rotis with paneer bhurji and 1 cup dal...', 'जैसे 2 रोटी पनीर भुर्जी के साथ और 1 कटोरी दाल...')}
                rows={2}
                className="w-full bg-zinc-50 border border-zinc-200 focus:border-emerald-600 rounded-xl p-3 text-xs text-zinc-900 placeholder-zinc-400 focus:outline-none"
              />
            </div>

            {/* Quick Sample Prompts */}
            <div className="space-y-1.5">
              <span className="text-[11px] text-zinc-500">{tr('Quick Test Meals:', 'त्वरित परीक्षण भोजन:')}</span>
              <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                {SAMPLE_MEALS.map((sample, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setDescription(sample)}
                    className="text-[10px] bg-zinc-100 hover:bg-zinc-200 text-zinc-700 px-2.5 py-1 rounded-lg border border-zinc-200 text-left transition-colors"
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </div>

            {error && (
              <div className="flex items-center gap-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {/* Scan Action Button */}
            <button
              id="analyze-food-btn"
              type="button"
              onClick={handleAnalyzeFood}
              disabled={isScanning}
              className="w-full py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-98 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 disabled:opacity-50 transition-all cursor-pointer"
            >
              {isScanning ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>{tr('Analyzing food & calculating macros...', 'भोजन का विश्लेषण व मैक्रो गणना हो रही है...')}</span>
                </>
              ) : (
                <>
                  <Camera className="w-4 h-4" />
                  <span>{tr('Scan & Calculate Nutritional Macros', 'स्कैन करें व पोषण मैक्रो गणना करें')}</span>
                </>
              )}
            </button>
          </div>
        ) : (
          /* Scanned Result View */
          <div className="space-y-4">
            {/* AI Suitability Verdict — personalized to this user's health profile */}
            {slotLoading === category && (
              <div className="flex items-center justify-center gap-2 p-5 rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-700 text-xs font-bold">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>{tr(`Checking this meal for ${category}...`, `${MEAL_CATEGORY_LABEL_HI[category]} के हिसाब से जांच हो रही है...`)}</span>
              </div>
            )}
            {slotError && !advice && slotLoading !== category && (
              <div className="flex items-center justify-between gap-2 p-3 rounded-2xl border border-rose-200 bg-rose-50 text-rose-700 text-xs">
                <span>{slotError}</span>
                <button type="button" onClick={() => handleSelectSlot(category)} className="shrink-0 px-3 py-1.5 rounded-lg bg-white border border-rose-200 font-bold cursor-pointer">{tr('Try again', 'फिर कोशिश करें')}</button>
              </div>
            )}
            {advice?.suitability && (() => {
              const verdictStyles: Record<string, { label: string; classes: string; icon: string }> = {
                good: { label: tr('Good For You', 'आपके लिए अच्छा'), classes: 'bg-emerald-50 border-emerald-200 text-emerald-700', icon: '✅' },
                moderate: { label: tr('Okay In Moderation', 'सीमित मात्रा में ठीक है'), classes: 'bg-amber-50 border-amber-200 text-amber-700', icon: '⚠️' },
                avoid: { label: tr('Better To Avoid', 'बचना बेहतर है'), classes: 'bg-rose-50 border-rose-200 text-rose-700', icon: '⛔' },
              };
              const style = verdictStyles[advice.suitability] || verdictStyles.moderate;
              return (
                <div className={`p-3.5 rounded-2xl border ${style.classes} space-y-1`}>
                  <div className="flex items-center gap-2">
                    <span className="text-base leading-none">{style.icon}</span>
                    <span className="text-xs font-black uppercase tracking-wider">{style.label} · {tr(category, MEAL_CATEGORY_LABEL_HI[category])}</span>
                  </div>
                  {advice.suitabilityReason && (
                    <p className="text-[11px] leading-relaxed opacity-90">{advice.suitabilityReason}</p>
                  )}
                </div>
              );
            })()}

            {advice && <FoodInsights key={category} result={advice} tr={tr} />}

            <div className="p-4 rounded-2xl bg-zinc-50 border border-emerald-200 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-bold text-zinc-900">{scannedResult.name}</h4>
                  <p className="text-[11px] text-zinc-500">{scannedResult.servingSize || tr('1 standard portion', '1 मानक हिस्सा')}</p>
                </div>
                <div className="text-right">
                  <div className="text-xl font-black text-emerald-600">{scannedResult.calories} kcal</div>
                  <div className="text-[10px] text-zinc-500">{tr('Calculated', 'गणना की गई')}</div>
                </div>
              </div>

              {/* Macro Bar Grid */}
              <div className="grid grid-cols-4 gap-2 pt-2 border-t border-zinc-200 text-center">
                <div className="p-2 rounded-xl bg-white border border-zinc-200">
                  <div className="text-[10px] text-zinc-500">{tr('Protein', 'प्रोटीन')}</div>
                  <div className="text-sm font-bold text-zinc-900">{scannedResult.protein}g</div>
                </div>
                <div className="p-2 rounded-xl bg-white border border-zinc-200">
                  <div className="text-[10px] text-zinc-500">{tr('Carbs', 'कार्ब्स')}</div>
                  <div className="text-sm font-bold text-zinc-900">{scannedResult.carbs}g</div>
                </div>
                <div className="p-2 rounded-xl bg-white border border-zinc-200">
                  <div className="text-[10px] text-zinc-500">{tr('Fats', 'फैट्स')}</div>
                  <div className="text-sm font-bold text-zinc-900">{scannedResult.fats}g</div>
                </div>
                <div className="p-2 rounded-xl bg-white border border-zinc-200">
                  <div className="text-[10px] text-zinc-500">{tr('Fiber', 'फाइबर')}</div>
                  <div className="text-sm font-bold text-zinc-900">{scannedResult.fiber || 3}g</div>
                </div>
              </div>

              {scannedResult.healthNote && (
                <p className="text-[11px] text-emerald-700 italic bg-emerald-50 p-2 rounded-lg">
                  {tr('Clinical Note:', 'क्लिनिकल टिप्पणी:')} {scannedResult.healthNote}
                </p>
              )}
            </div>

            <AIResultNotice feature="food" />

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={clearResult}
                className="w-1/3 py-2.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-700 text-xs font-semibold"
              >
                {tr('Scan Another', 'दूसरा स्कैन करें')}
              </button>
              <button
                id="log-meal-confirm-btn"
                type="button"
                onClick={handleConfirmAndAdd}
                className="w-2/3 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-extrabold flex items-center justify-center gap-1.5 shadow-lg shadow-emerald-500/20"
              >
                <Check className="w-4 h-4" />
                <span>{tr('Log to', 'दर्ज करें')} {tr(category.toUpperCase(), (MEAL_CATEGORY_LABEL_HI[category] || category).toUpperCase())}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/** The scan's detailed breakdown in two tabs: "Decide" (score, what's good,
 *  what's bad, blood-sugar effect, portion tip, eat more / avoid) and
 *  "Change" (what to add, leave out or replace), all for one meal slot. */
const FoodInsights: React.FC<{ result: any; tr: (en: string, hi: string) => string }> = ({ result, tr }) => {
  const [tab, setTab] = useState<'decide' | 'swap'>('decide');
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);
  const good = list(result.goodPoints);
  const bad = list(result.badPoints);
  const eatMore = list(result.eatMore);
  const avoid = list(result.avoidFoods);
  const swaps: { from: string; to: string; why: string }[] = Array.isArray(result.swaps) ? result.swaps.filter((s: any) => s?.from && s?.to) : [];
  const itemList = (v: unknown): { item: string; why: string }[] => (Array.isArray(v) ? v.filter((x: any) => x?.item) : []);
  const addItems = itemList(result.addItems);
  const removeItems = itemList(result.removeItems);
  const changes = swaps.length + addItems.length + removeItems.length;
  const score = Math.max(0, Math.min(10, Math.round(Number(result.score) || 0)));
  if (!good.length && !bad.length && !changes && !score) return null;

  const scoreTone = score >= 7 ? '#059669' : score >= 4 ? '#d97706' : '#e11d48';
  const sugar = result.bloodSugarImpact as 'low' | 'medium' | 'high' | null;
  const sugarMeta = {
    low: { label: tr('Low sugar spike', 'शुगर कम बढ़ेगी'), cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    medium: { label: tr('Medium sugar spike', 'शुगर मध्यम बढ़ेगी'), cls: 'bg-amber-50 text-amber-700 border-amber-200' },
    high: { label: tr('High sugar spike', 'शुगर ज़्यादा बढ़ेगी'), cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  };
  const ring = 2 * Math.PI * 22;

  return (
    <div className="rounded-2xl border border-zinc-200 bg-white overflow-hidden">
      {/* score + sugar */}
      <div className="flex items-center gap-3 p-3.5 bg-gradient-to-r from-zinc-50 to-white">
        {score > 0 && (
          <div className="relative w-14 h-14 shrink-0">
            <svg viewBox="0 0 50 50" className="w-full h-full -rotate-90">
              <circle cx="25" cy="25" r="22" fill="none" stroke="#e4e4e7" strokeWidth="5" />
              <circle cx="25" cy="25" r="22" fill="none" stroke={scoreTone} strokeWidth="5" strokeLinecap="round" strokeDasharray={ring} strokeDashoffset={ring * (1 - score / 10)} style={{ transition: 'stroke-dashoffset 0.8s ease' }} />
            </svg>
            <span className="absolute inset-0 flex items-center justify-center text-base font-black" style={{ color: scoreTone }}>{score}<span className="text-[9px] text-zinc-400 font-bold">/10</span></span>
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="text-xs font-black text-zinc-900">{tr('Your meal score', 'आपके भोजन का स्कोर')}</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {sugar && sugarMeta[sugar] && <span className={`px-2 py-0.5 rounded-md border text-[10px] font-black ${sugarMeta[sugar].cls}`}>🩸 {sugarMeta[sugar].label}</span>}
          </div>
          {result.portionTip && <p className="mt-1 text-[11px] text-zinc-600 leading-snug">🍽️ {result.portionTip}</p>}
        </div>
      </div>

      {/* tabs */}
      <div className="px-3.5 pt-1">
        <div className="relative grid grid-cols-2 p-1 rounded-xl bg-zinc-100">
          <span className="absolute top-1 bottom-1 w-[calc(50%-4px)] rounded-lg bg-white shadow-sm transition-transform duration-300" style={{ transform: tab === 'swap' ? 'translateX(calc(100% + 0px))' : 'translateX(0)', left: 4 }} />
          {(['decide', 'swap'] as const).map((key) => (
            <button key={key} type="button" onClick={() => setTab(key)} className={`relative z-10 py-2 text-xs font-black cursor-pointer transition-colors ${tab === key ? 'text-emerald-700' : 'text-zinc-500'}`}>
              {key === 'decide' ? tr('✅ Decide', '✅ फ़ैसला') : tr(`🔄 Change${changes ? ` (${changes})` : ''}`, `🔄 बदलाव${changes ? ` (${changes})` : ''}`)}
            </button>
          ))}
        </div>
      </div>

      <div className="p-3.5 space-y-3">
        {tab === 'decide' ? (
          <>
            {good.length > 0 && <InsightList title={tr("What's good", 'क्या अच्छा है')} items={good} tone="good" />}
            {bad.length > 0 && <InsightList title={tr("What's bad", 'क्या बुरा है')} items={bad} tone="bad" />}
            {eatMore.length > 0 && <ChipRow title={tr('Eat more of', 'ये ज़्यादा खाएं')} items={eatMore} cls="bg-emerald-50 text-emerald-800 border-emerald-200" />}
            {avoid.length > 0 && <ChipRow title={tr('Avoid', 'इनसे बचें')} items={avoid} cls="bg-rose-50 text-rose-700 border-rose-200" />}
          </>
        ) : changes ? (
          <>
          {addItems.length > 0 && <ChangeList title={tr('➕ Add', '➕ साथ में खाएं')} items={addItems} cls="border-emerald-100 bg-emerald-50/60 text-emerald-800" />}
          {removeItems.length > 0 && <ChangeList title={tr('➖ Leave out or cut down', '➖ हटाएं या कम करें')} items={removeItems} cls="border-rose-100 bg-rose-50/60 text-rose-700" />}
          {swaps.length > 0 && <div className="text-[11px] font-black uppercase tracking-wider text-zinc-500">{tr('🔄 Swap', '🔄 इसकी जगह ये लें')}</div>}
          {swaps.map((s, i) => (
            <div key={i} className="p-3 rounded-xl border border-emerald-100 bg-gradient-to-r from-emerald-50/60 to-white">
              <div className="flex items-center gap-2 text-[12px] font-bold">
                <span className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 line-through decoration-rose-300 min-w-0 truncate">{s.from}</span>
                <span className="text-emerald-600 shrink-0">→</span>
                <span className="px-2 py-1 rounded-lg bg-emerald-100 text-emerald-800 min-w-0 truncate">{s.to}</span>
              </div>
              {s.why && <p className="mt-1.5 text-[11px] text-zinc-600 leading-snug">{s.why}</p>}
            </div>
          ))}
          </>
        ) : (
          <p className="text-xs font-semibold text-emerald-700">{tr('This meal is already a good pick — no changes needed.', 'यह भोजन पहले से अच्छा है — कुछ बदलने की ज़रूरत नहीं।')}</p>
        )}
      </div>
    </div>
  );
};

const ChangeList: React.FC<{ title: string; items: { item: string; why: string }[]; cls: string }> = ({ title, items, cls }) => (
  <div>
    <div className="text-[11px] font-black uppercase tracking-wider text-zinc-500">{title}</div>
    <div className="mt-1.5 space-y-1.5">
      {items.map((it, i) => (
        <div key={i} className={`p-2.5 rounded-xl border ${cls}`}>
          <div className="text-[12px] font-bold">{it.item}</div>
          {it.why && <p className="mt-0.5 text-[11px] text-zinc-600 leading-snug">{it.why}</p>}
        </div>
      ))}
    </div>
  </div>
);

const InsightList: React.FC<{ title: string; items: string[]; tone: 'good' | 'bad' }> = ({ title, items, tone }) => (
  <div>
    <div className={`text-[11px] font-black uppercase tracking-wider ${tone === 'good' ? 'text-emerald-700' : 'text-rose-600'}`}>{title}</div>
    <ul className="mt-1.5 space-y-1">
      {items.map((t, i) => (
        <li key={i} className="flex items-start gap-2 text-[12px] text-zinc-700 leading-snug">
          <span className={`mt-0.5 shrink-0 ${tone === 'good' ? 'text-emerald-600' : 'text-rose-500'}`}>{tone === 'good' ? '✓' : '✕'}</span>{t}
        </li>
      ))}
    </ul>
  </div>
);

const ChipRow: React.FC<{ title: string; items: string[]; cls: string }> = ({ title, items, cls }) => (
  <div>
    <div className="text-[11px] font-black uppercase tracking-wider text-zinc-500">{title}</div>
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {items.map((t, i) => <span key={i} className={`px-2 py-1 rounded-lg border text-[11px] font-bold ${cls}`}>{t}</span>)}
    </div>
  </div>
);
