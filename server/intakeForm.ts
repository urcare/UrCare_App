import defaultForm from './intake-form.json';

// The treatment form: its questions (editable from the master admin), checking
// what people send, and turning their answers into the app's own profile.

export type IntakeField = {
  id: string; type: string; label: string; help?: string; required?: boolean; other?: boolean; hidden?: boolean;
  options?: string[]; columns?: string[]; showIf?: { id: string; value: string };
};
export type IntakeSection = { id: string; title: string; note?: string; gender?: string; hidden?: boolean; fields: IntakeField[] };
export type IntakeForm = { version: number; title: string; intro: string; points: string[]; notes: string[]; sections: IntakeSection[] };
export type Answers = Record<string, any>;

export const DEFAULT_FORM = defaultForm as unknown as IntakeForm;

const TYPES = new Set(['text', 'long', 'number', 'email', 'phone', 'single', 'multi', 'scale', 'time', 'country', 'state', 'rows', 'files']);
/** The app needs these to create the person's record, so they can be reworded but not removed or retyped. */
export const CORE_FIELDS = ['email', 'whatsapp', 'full_name', 'age', 'gender', 'height_ft', 'height_in', 'weight_kg', 'conditions'];
const ID = /^[a-z][a-z0-9_]{0,39}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Checks an edited form before it is saved. Returns the cleaned form or what is wrong with it. */
export function cleanForm(input: any): { form: IntakeForm } | { error: string } {
  if (!input || !Array.isArray(input.sections)) return { error: 'The form is empty.' };
  const seen = new Set<string>();
  const sectionIds = new Set<string>();
  const sections: IntakeSection[] = [];
  for (const s of input.sections.slice(0, 60)) {
    const title = str(s?.title, 200);
    if (!title) return { error: 'Every section needs a title.' };
    if (!ID.test(String(s.id)) || sectionIds.has(s.id)) return { error: `Section "${title}" has a wrong or repeated id.` };
    sectionIds.add(s.id);
    const fields: IntakeField[] = [];
    for (const f of (Array.isArray(s.fields) ? s.fields : []).slice(0, 80)) {
      const label = str(f?.label, 400);
      if (!label) return { error: `A question in "${title}" has no text.` };
      if (!ID.test(String(f.id)) || seen.has(f.id)) return { error: `Question "${label}" has a wrong or repeated id.` };
      if (!TYPES.has(f.type)) return { error: `Question "${label}" has an unknown type.` };
      seen.add(f.id);
      const out: IntakeField = { id: f.id, type: f.type, label };
      if (str(f.help, 600)) out.help = str(f.help, 600);
      if (f.required) out.required = true;
      if (f.hidden && !CORE_FIELDS.includes(f.id)) out.hidden = true;
      if (f.type === 'single' || f.type === 'multi') {
        out.options = [...new Set((Array.isArray(f.options) ? f.options : []).map((o: unknown) => str(o, 300)).filter(Boolean))].slice(0, 60) as string[];
        if (!out.options.length) return { error: `"${label}" needs at least one option.` };
        if (f.other) out.other = true;
      }
      if (f.type === 'rows') {
        out.columns = (Array.isArray(f.columns) ? f.columns : []).map((c: unknown) => str(c, 120)).filter(Boolean).slice(0, 8);
        if (!out.columns!.length) return { error: `"${label}" needs at least one column.` };
      }
      if (f.showIf && ID.test(String(f.showIf.id))) out.showIf = { id: f.showIf.id, value: str(f.showIf.value, 300) };
      fields.push(out);
    }
    const sec: IntakeSection = { id: s.id, title, fields };
    if (str(s.note, 600)) sec.note = str(s.note, 600);
    if (s.gender === 'Male' || s.gender === 'Female') sec.gender = s.gender;
    // A hidden section must never hide a question the app depends on.
    if (s.hidden && !fields.some((f) => CORE_FIELDS.includes(f.id))) sec.hidden = true;
    sections.push(sec);
  }
  const defaults = new Map(DEFAULT_FORM.sections.flatMap((s) => s.fields.map((f) => [f.id, f] as const)));
  const now = new Map(sections.flatMap((s) => s.fields.map((f) => [f.id, f] as const)));
  for (const id of CORE_FIELDS) {
    if (!now.has(id)) return { error: `"${defaults.get(id)?.label}" cannot be removed: the app needs it.` };
    if (now.get(id)!.type !== defaults.get(id)!.type) return { error: `The type of "${defaults.get(id)?.label}" cannot be changed.` };
    if (defaults.get(id)!.required) now.get(id)!.required = true;
  }
  const missing = ['Male', 'Female'].filter((g) => !now.get('gender')!.options!.includes(g));
  if (missing.length) return { error: 'Gender must keep the options Male and Female.' };
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => str(x, 600)).filter(Boolean).slice(0, 12) : []);
  return { form: { version: Number(input.version) || 1, title: str(input.title, 200) || DEFAULT_FORM.title, intro: str(input.intro, 2000), points: list(input.points), notes: list(input.notes), sections } };
}

const isShown = (s: IntakeSection, f: IntakeField, a: Answers) => {
  if (s.hidden || f.hidden) return false;
  if (s.gender && a.gender && a.gender !== 'Other' && a.gender !== s.gender) return false;
  if (!f.showIf) return true;
  const v = a[f.showIf.id];
  return Array.isArray(v) ? v.includes(f.showIf.value) : v === f.showIf.value;
};

/** Keeps only real questions, trims everything, and lists what is missing. */
export function checkAnswers(form: IntakeForm, raw: any): { answers: Answers; errors: { id: string; message: string }[] } {
  const answers: Answers = {};
  const errors: { id: string; message: string }[] = [];
  const input = raw && typeof raw === 'object' ? raw : {};
  for (const s of form.sections) for (const f of s.fields) {
    if (!isShown(s, f, input) || f.type === 'files') continue;
    const v = input[f.id];
    let out: any;
    if (f.type === 'multi') out = (Array.isArray(v) ? v : []).map((x) => str(x, 400)).filter(Boolean).slice(0, 60);
    else if (f.type === 'rows') {
      const n = f.columns?.length || 1;
      out = (Array.isArray(v) ? v : []).slice(0, 40)
        .map((row) => Array.from({ length: n }, (_, i) => str(Array.isArray(row) ? row[i] : '', 400)))
        .filter((row) => row.some(Boolean));
    } else if (f.type === 'number' || f.type === 'scale') {
      const n = v === '' || v == null ? NaN : Number(v);
      out = Number.isFinite(n) ? n : undefined;
    } else out = str(v, f.type === 'long' ? 4000 : 600);
    const empty = out === undefined || out === '' || (Array.isArray(out) && !out.length);
    if (empty) { if (f.required) errors.push({ id: f.id, message: `Please answer: ${f.label}` }); continue; }
    if (f.type === 'email') { out = out.toLowerCase(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(out)) errors.push({ id: f.id, message: 'Please enter a valid email address.' }); }
    if (f.type === 'phone' && out.replace(/\D/g, '').length < 10) errors.push({ id: f.id, message: 'Please enter a valid phone number.' });
    answers[f.id] = out;
  }
  const range = (id: string, lo: number, hi: number, message: string) => {
    if (answers[id] !== undefined && (answers[id] < lo || answers[id] > hi)) errors.push({ id, message });
  };
  range('age', 1, 120, 'Please enter a valid age.');
  range('height_ft', 1, 8, 'Please enter the height in feet, for example 5.');
  range('height_in', 0, 11.9, 'Inches must be between 0 and 11.');
  range('weight_kg', 10, 400, 'Please enter the weight in kg.');
  return { answers, errors };
}

export const phoneLast10 = (v: unknown) => String(v || '').replace(/\D/g, '').slice(-10);

/** Question texts as they were when the person answered, so later edits never change old answers. */
export function labelsFor(form: IntakeForm, answers: Answers) {
  const out: { section: string; items: { id: string; label: string; columns?: string[] }[] }[] = [];
  for (const s of form.sections) {
    const items = s.fields.filter((f) => answers[f.id] !== undefined).map((f) => ({ id: f.id, label: f.label, ...(f.columns ? { columns: f.columns } : {}) }));
    if (items.length) out.push({ section: s.title, items });
  }
  return out;
}

const answerText = (v: any, columns?: string[]): string => {
  if (Array.isArray(v) && Array.isArray(v[0])) return v.map((row: string[]) => row.map((c, i) => (c ? `${columns?.[i] || ''}: ${c}` : '')).filter(Boolean).join(', ')).join(' | ');
  return Array.isArray(v) ? v.join(', ') : String(v);
};

// Contact details are left out of what the AI sees: it does not need them to write a plan.
const PRIVATE_IDS = new Set(['email', 'whatsapp', 'backup_contact', 'full_name', 'contact_method', 'contact_time']);

export function submissionAsText(sub: any): string {
  const lines: string[] = [];
  for (const s of Array.isArray(sub.form_labels) ? sub.form_labels : []) {
    const items = s.items.filter((i: any) => !PRIVATE_IDS.has(i.id) && sub.answers?.[i.id] !== undefined);
    if (!items.length) continue;
    lines.push(`\n[${s.section}]`);
    for (const i of items) lines.push(`${i.label}: ${answerText(sub.answers[i.id], i.columns)}`);
  }
  return lines.join('\n').trim();
}

// ---------------------------------------------------------------- form answers -> app profile

const CONDITION_TO_APP: Record<string, string> = {
  Diabetes: 'Diabetes / Pre-Diabetes', 'Pre-diabetes': 'Diabetes / Pre-Diabetes', MODY: 'Diabetes / Pre-Diabetes',
  Thyroid: 'Thyroid (Hypo/Hyper)', 'PCOS/PCOD': 'PCOS / PCOD', Hypertension: 'High Blood Pressure', Obesity: 'Obesity',
  'Fatty Liver': 'High Cholesterol / Fatty Liver', 'High Cholesterol': 'High Cholesterol / Fatty Liver', 'Heart Disease': 'Heart Disease',
  'Kidney Issue': 'Kidney Disease', 'Arthritis/Joint Pain': 'Joint Pain / Arthritis', 'Gut/IBS': 'Digestive / IBS',
};
const DIETS: Record<string, string> = { Vegetarian: 'Vegetarian', Vegan: 'Vegan', Eggetarian: 'Eggetarian', 'Non-Vegetarian': 'Non-Vegetarian' };
const yn = (v: unknown) => (v === 'Yes' ? 'yes' : v === 'No' ? 'no' : v === 'Not sure' ? 'not_sure' : '');
/** "13:30" from a time box becomes "1:30 PM", the way the app writes times. */
const clock = (v: unknown) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || ''));
  if (!m) return String(v || '');
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};
const only = (v: any): string[] => (Array.isArray(v) ? v.filter((x) => x && x !== 'None') : []);
const nothing = (v: unknown) => !v || /^(no|none|nil|na|n\/a|nahi|nahin|-|\.)+$/i.test(String(v).trim());
const allergy = (v: unknown) => (!v ? '' : nothing(v) ? 'no' : 'yes');
/** Keeps only the filled values, so an unanswered question never blanks something the app already has. */
const filled = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined && !(Array.isArray(v) && !v.length)));

export function toAppProfile(a: Answers) {
  const picked = only(a.conditions);
  const conditions = [...new Set(picked.map((c) => CONDITION_TO_APP[c]).filter(Boolean))];
  const others = picked.filter((c) => !CONDITION_TO_APP[c]);
  if (others.length) conditions.push('Other');
  const heightCm = Math.round(((Number(a.height_ft) || 0) * 12 + (Number(a.height_in) || 0)) * 2.54);
  const meds = (Array.isArray(a.medicines) ? a.medicines : []).map((r: string[]) => r.filter(Boolean).join(', ')).join('\n');
  const family = ([['fam_diabetes', 'Diabetes'], ['fam_bp', 'High Blood Pressure'], ['fam_heart', 'Heart Disease'], ['fam_thyroid', 'Thyroid'], ['fam_cholesterol', 'High Cholesterol'], ['fam_obesity', 'Obesity'], ['fam_cancer', 'Cancer'], ['fam_kidney', 'Kidney Disease']] as const)
    .filter(([k]) => !nothing(a[k])).map(([, label]) => label);
  const deepDive = filled({
    onMedicines: meds ? 'yes' : '', medicinesText: meds,
    onInsulin: yn(a.insulin), insulinDetails: [a.insulin_basal, a.insulin_meal, a.insulin_total].filter(Boolean).join('; '),
    onSupplements: a.supplements ? 'yes' : '', supplementsText: a.supplements,
    medicineAllergy: allergy(a.allergy_medicine), foodAllergy: allergy(a.allergy_food), envAllergy: allergy(a.allergy_env),
    foodAllergens: nothing(a.allergy_food) ? [] : [a.allergy_food],
    monitorsSugar: yn(a.sugar_monitor), fastingSugar: a.sugar_fasting, postMealSugar: a.sugar_pp, hba1c: a.hba1c,
    bloodPressure: a.bp, restingHeartRate: a.pulse,
    sleepTime: clock(a.r_sleep || a.sleep_time), wakeTime: clock(a.r_wake || a.wake_time), wakeUpTime: clock(a.r_wake || a.wake_time),
    sleepQuality: a.sleep_quality, snoring: yn(a.snore), sleepApnea: yn(a.apnoea),
    breakfastTime: clock(a.r_breakfast), lunchTime: clock(a.r_lunch), dinnerTime: clock(a.r_dinner), exerciseTime: a.r_exercise, dailyRoutineNotes: a.r_morning,
    stressLevel: a.stress_level, emotionalSymptoms: only(a.emotions), stoolType: a.stool, bowelFrequency: a.bowel, digestiveSymptoms: only(a.gut_symptoms), digestiveConditions: only(a.gut_diagnosed),
    alcohol: a.alcohol, tobacco: a.tobacco, waterIntake: a.water, teaCoffee: a.tea_coffee, friedFoodFreq: a.fried, screenTimeHours: a.screen, sittingHours: a.sitting,
    familyHistory: family, pregnant: yn(a.w_pregnant), libido: a.m_libido, biggestBarrier: a.barriers, helpNeeded: only(a.help), hoursPerWeek: a.hours_week,
    doctorNotes: [a.main_concern, a.query].filter(Boolean).join('\n'),
  });
  return {
    name: String(a.full_name || ''), phone: String(a.whatsapp || ''), age: Number(a.age) || 0,
    gender: a.gender === 'Male' ? 'male' : a.gender === 'Female' ? 'female' : 'other',
    heightCm, weightKg: Number(a.weight_kg) || 0, conditions, otherConditions: others.join(', '),
    diet: DIETS[a.diet_type] || String(a.diet_type || ''), deepDive,
    address: [a.city, a.state, a.country].filter(Boolean).join(', '),
    allergies: [!nothing(a.allergy_medicine) && `Medicine: ${a.allergy_medicine}`, !nothing(a.allergy_food) && `Food: ${a.allergy_food}`, !nothing(a.allergy_env) && `Environment: ${a.allergy_env}`].filter(Boolean).join('; '),
  };
}
