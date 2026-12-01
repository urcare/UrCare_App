import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CoolMode } from './magicui/cool-mode';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { Heart, Check, X, Calendar, Target, BarChart3, Trophy } from 'lucide-react';
import { UserHealthProfile } from '../types';
import { toDateKey } from './DailyCalendar';
import { getActiveDates } from '../utils/supabase';
import { useLanguage } from '../context/LanguageContext';
import { iosWording } from './iosEdition';

interface StreakWidgetProps {
  profile: UserHealthProfile;
}

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAY_LABELS_HI = ['सोम', 'मंगल', 'बुध', 'गुरु', 'शुक्र', 'शनि', 'रवि'];

/** A day's worth of full plan completion is worth this many points. Every
 *  30-day streak milestone adds a one-time bonus on top. */
const POINTS_PER_DAY = 30;
const BONUS_PER_MONTH = 10;

const HEART_GREEN = '#008000';

/** Monday..Sunday of the current week, as Date objects at local midnight. */
function currentWeekDates(): Date[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const day = today.getDay(); // 0 = Sun ... 6 = Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const monday = new Date(today);
  monday.setDate(today.getDate() + diffToMonday);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    return d;
  });
}

/** Consecutive days of activity ending today — or ending yesterday if
 *  nothing has been logged yet today, so the streak isn't lost the moment
 *  the clock rolls over before the user opens the app. */
function computeStreak(markedDates: Set<string>): number {
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  if (!markedDates.has(toDateKey(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (markedDates.has(toDateKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/** The longest run of consecutive active days anywhere in the user's
 *  history (not just the streak currently running) — shown as "Your
 *  longest streak" in the expanded card. */
function computeLongestStreak(markedDates: Set<string>): number {
  if (markedDates.size === 0) return 0;
  const days = Array.from(markedDates)
    .map((key) => {
      const [y, m, d] = key.split('-').map(Number);
      return new Date(y, m - 1, d).getTime();
    })
    .sort((a, b) => a - b);

  let longest = 1;
  let current = 1;
  for (let i = 1; i < days.length; i++) {
    const diffDays = Math.round((days[i] - days[i - 1]) / 86400000);
    if (diffDays === 1) {
      current += 1;
      longest = Math.max(longest, current);
    } else if (diffDays > 1) {
      current = 1;
    }
  }
  return longest;
}

/** The streak glyph: a heart on fire, drawn as inline vector art (never a
 *  raster asset, so it can't 404 or go blurry at odd sizes) — a warm
 *  crimson-to-gold heart with a small flame lick rising from its notch. The
 *  heart itself is held completely still — no float, no breathing, no tilt.
 *  The only motion is a small flickering glow sitting right over the flame
 *  tip, so it reads as "the flame is burning" rather than the heart moving. */
const StreakHeartImage: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <div className="relative inline-flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
    <svg viewBox="0 0 48 48" className="relative pointer-events-none select-none" style={{ width: size, height: size }} aria-hidden="true">
      <defs>
        <linearGradient id="streakHeartGradient" x1="24" y1="41" x2="24" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9f1239" />
          <stop offset="45%" stopColor="#e11d48" />
          <stop offset="78%" stopColor="#f97316" />
          <stop offset="100%" stopColor="#fbbf24" />
        </linearGradient>
        <linearGradient id="streakFlameGradient" x1="24" y1="15" x2="24" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#f97316" />
          <stop offset="55%" stopColor="#fbbf24" />
          <stop offset="100%" stopColor="#fef9c3" />
        </linearGradient>
      </defs>
      {/* Heart body */}
      <path
        d="M24 41C24 41 6 29.5 6 15.5C6 8.6 11.2 4 17 4C20.3 4 22.7 5.9 24 8.6C25.3 5.9 27.7 4 31 4C36.8 4 42 8.6 42 15.5C42 29.5 24 41 24 41Z"
        fill="url(#streakHeartGradient)"
      />
      {/* A soft highlight for a little 3D gloss */}
      <path
        d="M13.5 12.5C15.3 9.7 18 8.3 20.6 9"
        stroke="rgba(255,255,255,0.55)"
        strokeWidth="2.2"
        strokeLinecap="round"
        fill="none"
      />
      {/* Flame lick rising from the heart's notch */}
      <path
        d="M24 2.4C25.6 5.1 27.6 7.6 27.6 10.5C27.6 12.8 26 14.5 24 14.5C22 14.5 20.4 12.8 20.4 10.5C20.4 7.6 22.4 5.1 24 2.4Z"
        fill="url(#streakFlameGradient)"
      />
    </svg>

    {/* Flickering flame glow, positioned over the flame tip at the heart's
        notch — an irregular multi-step flicker reads more like real fire
        than a smooth pulse would. */}
    <motion.div
      className="absolute rounded-full pointer-events-none"
      style={{
        width: size * 0.32,
        height: size * 0.4,
        left: '50%',
        top: '20%',
        transform: 'translate(-50%, -50%)',
        background: 'radial-gradient(circle, rgba(255,255,255,0.95) 0%, rgba(255,214,120,0.8) 45%, rgba(249,115,22,0) 75%)',
        mixBlendMode: 'plus-lighter',
        filter: 'blur(1px)',
      }}
      animate={{
        opacity: [0.55, 1, 0.7, 0.95, 0.5, 0.9, 0.6, 0.55],
        scale: [0.85, 1.08, 0.95, 1.1, 0.8, 1.02, 0.9, 0.85],
      }}
      transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
    />
  </div>
);

/** The compact trigger that sits next to the '⋮' module menu — just the
 *  heart glyph and the current streak count (0, 1, 2, 3...), which grows
 *  by one each real consecutive day the user is active in the app. No
 *  "Days" label, no week of numbers — tapping it opens the same full
 *  streak card below. */
const StreakBar: React.FC<{ streak: number; onOpen: () => void }> = ({ streak, onOpen }) => (
  // Magic UI Cool Mode: a little burst of hearts on every tap.
  <CoolMode options={{ particle: '❤️', size: 18, particleCount: 6, speedUp: 8 }}>
    <button
      type="button"
      onClick={onOpen}
      title="Streak"
      className={`streak-pill inline-flex items-center gap-1.5 pl-1 pr-3 py-1 rounded-full cursor-pointer active:scale-95 transition-transform ${streak > 0 ? 'is-active' : ''}`}
    >
      <span className="streak-pill-heart"><StreakHeartImage size={26} /></span>
      <span className="text-sm font-black tabular-nums">{streak}</span>
    </button>
  </CoolMode>
);

/** The heart + streak-count trigger next to the '⋮' module menu, and the
 *  full streak card it opens — unchanged data/behavior from before, just
 *  re-skinned with the uploaded heart asset per the brief. Rendered once
 *  outside the tab content, so it stays visible no matter which module you
 *  switch to. */
export const StreakWidget: React.FC<StreakWidgetProps> = ({ profile }) => {
  const { language } = useLanguage();
  const tr = (en: string, hi: string) => iosWording(language === 'hi' ? hi : en);
  const userId = profile.id || '';
  const [expanded, setExpanded] = useState(false);
  const [markedDates, setMarkedDates] = useState<Set<string>>(new Set());

  const refresh = useCallback(() => {
    if (!userId) return;
    getActiveDates(userId).then(setMarkedDates);
  }, [userId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Ticking a task anywhere in the app (the daily plan) fires this event —
  // without listening for it, this widget would only ever pick up the
  // change the next time it happens to remount, which reads as a very
  // delayed / stuck streak.
  useEffect(() => {
    window.addEventListener('urcare:daily-log-changed', refresh);
    return () => window.removeEventListener('urcare:daily-log-changed', refresh);
  }, [refresh]);

  const streak = useMemo(() => computeStreak(markedDates), [markedDates]);
  const longestStreak = useMemo(() => Math.max(computeLongestStreak(markedDates), streak), [markedDates, streak]);
  const totalActiveDays = markedDates.size;
  const weekDates = useMemo(() => currentWeekDates(), []);
  const today = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }, []);
  const todayKey = toDateKey(today);

  // Points: a full day of the plan is worth 30 — every 30-day streak
  // milestone adds a one-time 10-point bonus on top.
  const bonusPoints = Math.floor(streak / 30) * BONUS_PER_MONTH;
  const streakPoints = streak * POINTS_PER_DAY + bonusPoints;

  const close = () => setExpanded(false);

  return (
    <div className="relative inline-block">
      <StreakBar streak={streak} onOpen={() => setExpanded((v) => !v)} />

      {/* The full streak card — a centered modal over the whole page, with
          real data: current streak, all-time longest streak, this week's
          activity, and total active days. Unchanged from before, aside
          from the heart glyph now being the uploaded image.
          Portaled to <body>: the trigger now lives inside the sticky mobile
          header, which has a backdrop-blur — and backdrop-filter (like
          filter/transform/perspective) makes its own box the containing
          block for any `position: fixed` descendant. Left as a normal
          descendant, this modal would end up clipped to the header's own
          small box instead of covering the viewport; portaling it out from
          under that ancestor is the standard fix. */}
      {createPortal(
        <AnimatePresence>
        {expanded && (
          <>
            <motion.div
              className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm"
              onClick={close}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            />
            <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={close}>
              <motion.div
                onClick={(e) => e.stopPropagation()}
                initial={{ opacity: 0, y: 20, scale: 0.95 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: 0.97 }}
                transition={{ type: 'spring', damping: 26, stiffness: 300 }}
                className="relative w-full max-w-sm rounded-3xl bg-white shadow-2xl p-6 space-y-5 text-left"
              >
                <div className="w-10 h-1 rounded-full bg-zinc-200 mx-auto -mt-1" />
                <button
                  type="button"
                  onClick={close}
                  className="absolute top-4 right-4 p-1.5 rounded-full hover:bg-zinc-100 cursor-pointer"
                >
                  <X className="w-4 h-4 text-zinc-500" />
                </button>

                <div>
                  <h2 className="text-2xl font-black text-zinc-950">{tr('Your Streak', 'आपकी स्ट्रीक')}</h2>
                  <p className="text-xs text-zinc-500 mt-0.5">{tr('Small steps. A healthier you!', 'छोटे कदम। एक स्वस्थ आप!')}</p>
                </div>

                <div className="flex items-center gap-3.5">
                  <StreakHeartImage size={68} />
                  <div className="flex-1 min-w-0">
                    <div className="text-3xl font-black text-zinc-950 leading-none">{streak}</div>
                    <div className="text-xs font-bold text-zinc-500 mt-1">{tr('Day Streak', 'दिन की स्ट्रीक')}</div>
                    <p className="text-[11px] text-zinc-400 mt-1 leading-snug">
                      {streak > 0
                        ? tr('Great job! Keep going and stay consistent.', 'बढ़िया! ऐसे ही जारी रखें और निरंतर बने रहें।')
                        : tr('Complete a task today to start your streak!', 'स्ट्रीक शुरू करने के लिए आज एक काम पूरा करें!')}
                    </p>
                  </div>
                  <div className="shrink-0 w-[92px] flex flex-col items-center text-center gap-1 px-2.5 py-2.5 rounded-2xl bg-emerald-50 border border-emerald-100">
                    <Calendar className="w-4 h-4 text-emerald-600" />
                    <span className="text-[9px] font-bold text-emerald-700 leading-tight">{tr('Your longest streak', 'आपकी सबसे लंबी स्ट्रीक')}</span>
                    <span className="text-sm font-black text-emerald-700">{longestStreak} {tr('days', 'दिन')}</span>
                  </div>
                </div>

                <div className="flex items-center justify-between">
                  {weekDates.map((d) => {
                    const key = toDateKey(d);
                    const isToday = key === todayKey;
                    const isDone = markedDates.has(key);
                    return (
                      <div key={key} className="flex flex-col items-center gap-1.5">
                        <div className={`relative w-8 h-8 flex items-center justify-center ${isToday && !isDone ? 'ring-2 ring-emerald-400 rounded-full' : ''}`}>
                          <Heart
                            className="absolute inset-0 w-8 h-8"
                            fill={isDone ? HEART_GREEN : 'none'}
                            stroke={isDone ? HEART_GREEN : '#cbd5e1'}
                            strokeWidth={1.5}
                          />
                          {isDone && <Check className="relative w-3.5 h-3.5 text-white stroke-[3]" />}
                        </div>
                        <span className={`text-[10px] font-bold ${isToday ? 'text-emerald-600' : 'text-zinc-400'}`}>
                          {tr(WEEKDAY_LABELS[weekDates.indexOf(d)], WEEKDAY_LABELS_HI[weekDates.indexOf(d)])}
                        </span>
                      </div>
                    );
                  })}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="p-3.5 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-1">
                    <div className="w-7 h-7 rounded-xl bg-white border border-zinc-200 flex items-center justify-center">
                      <Target className="w-3.5 h-3.5 text-emerald-600" />
                    </div>
                    <div className="text-xs font-black text-zinc-900 mt-1.5">{tr('Streak Goal', 'स्ट्रीक लक्ष्य')}</div>
                    <p className="text-[10px] text-zinc-500 leading-snug">{tr('Build a healthier tomorrow, one day at a time.', 'एक-एक दिन करके एक स्वस्थ कल बनाएं।')}</p>
                  </div>
                  <div className="p-3.5 rounded-2xl bg-zinc-50 border border-zinc-100 space-y-1">
                    <div className="w-7 h-7 rounded-xl bg-white border border-zinc-200 flex items-center justify-center">
                      <BarChart3 className="w-3.5 h-3.5 text-emerald-600" />
                    </div>
                    <div className="text-xs font-black text-zinc-900 mt-1.5">{tr('Total Active Days', 'कुल सक्रिय दिन')}</div>
                    <div className="text-lg font-black text-emerald-600 leading-none mt-0.5">{totalActiveDays} {tr('days', 'दिन')}</div>
                    <p className="text-[10px] text-zinc-500 leading-snug">
                      {streakPoints > 0 ? tr(`${streakPoints} pts earned so far`, `अब तक ${streakPoints} पॉइंट्स मिले`) : tr("You're on the right track!", 'आप सही राह पर हैं!')}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={close}
                  className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-600 hover:to-teal-700 text-white font-black text-sm flex items-center justify-center gap-2 shadow-lg shadow-emerald-600/25 active:scale-98 transition-all cursor-pointer"
                >
                  <Trophy className="w-4 h-4" />
                  <span>{tr('Keep Going!', 'जारी रखें!')}</span>
                </button>
              </motion.div>
            </div>
          </>
        )}
        </AnimatePresence>,
        document.body
      )}
    </div>
  );
};
