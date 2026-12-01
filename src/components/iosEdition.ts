import { Capacitor } from '@capacitor/core';

/**
 * iPhone build = general wellness edition. (Kept next to the screens it
 * controls, src/components.)
 *
 * App Store Review Guideline 5.1.1(ix): apps that provide services in
 * healthcare must be submitted by a legal entity, not an individual
 * developer. While UrCare's Apple developer account is an individual one,
 * the iOS app (whose screens are bundled into the build, see
 * capacitor.config.ts) leaves out the doctor services (phone consultations
 * and the consultation queue, doctor review of reports, prescriptions and
 * the care programs) and uses wellness wording on screen.
 *
 * Android and the website are unchanged: this is only true inside the iOS app.
 * To bring the doctor services back on iOS later (organization account),
 * make this `false` and ship a new iOS build.
 */
export const isIOSWellnessEdition = Capacitor.getPlatform() === 'ios';

/** Doctor consultations, prescriptions, doctor review and care programs. */
export const doctorServicesEnabled = !isIOSWellnessEdition;

// On-screen wording swaps for the iOS wellness edition. Most specific first.
// Reminders such as "consult your doctor" are deliberately left unchanged.
const REPLACEMENTS: Array<[string | RegExp, string]> = [
  // English: whole phrases
  ['UrCare — Doctor-Led Reversal & Metabolic Health', 'UrCare — Diet & Lifestyle Health Coach'],
  ['Metabolic Health & Clinical Nutrition Clinic', 'Metabolic Health & Nutrition Coach'],
  ['Doctor-led Metabolic Reversal Program', 'Metabolic Wellness Program'],
  ['Doctor-led root-cause reversal', 'Root-cause lifestyle plan'],
  ['Doctor-led care programs, Ayurvedic herbal formulations and care kits', 'Ayurvedic herbal formulations and care kits'],
  ['Doctor Supervision', 'Expert Guidance'],
  ['Continuous clinical biomarker and lab review.', 'Track your lab values and progress over time.'],
  ['Our lead clinical team will evaluate your reports and prescribe the exact optimal protocol intensity.', 'Your plan intensity is set from your answers and reports.'],
  [', and your doctor/admin can review it too.', '.'],
  ['one complete picture your doctor reviews', 'one complete picture of your health'],
  ['Health team chat and doctor review', 'Health team chat'],
  ['Talk to our doctor', 'Talk to the UrCare team'],
  ['Clinical Risk Diagnosis', 'Health Risk Overview'],
  ['Supports blood test reports or doctor prescriptions', 'Supports blood test reports'],
  ['Doctor Consultation Remarks', 'Team Notes'],
  ['Doctor Query', 'Your Questions'],
  ['Treatment / Recovery Plan', 'Recovery Plan'],
  ['Treatment Plan', 'Care Plan'],
  ['Intensive Reversal Treatment', 'Intensive Wellness Plan'],
  ['Member Patient', 'Member'],
  ['A doctor-guided', 'An expert-guided'],
  // English: words
  [/\bDoctor-(?:led|Led)\b/g, 'Expert-designed'],
  [/\bdoctor-led\b/g, 'expert-designed'],
  [/\bDoctor-(formulated|reviewed|guided)\b/g, 'Expert-$1'],
  [/\bdoctor-(formulated|reviewed|guided)\b/g, 'expert-$1'],
  [/\bClinical\b/g, 'Health'],
  [/\bclinical\b/g, 'health'],
  [/\bPatients\b/g, 'Members'],
  [/\bPatient\b/g, 'Member'],
  // Hindi
  ['UrCare — डॉक्टर-नेतृत्व वाला रिवर्सल व मेटाबॉलिक स्वास्थ्य', 'UrCare — डाइट व लाइफस्टाइल हेल्थ कोच'],
  ['डॉक्टर-निर्देशित मेटाबॉलिक रिवर्सल प्रोग्राम', 'मेटाबॉलिक वेलनेस प्रोग्राम'],
  ['डॉक्टर-नेतृत्व वाले केयर प्रोग्राम, ', ''],
  ['डॉक्टर की निगरानी', 'विशेषज्ञ मार्गदर्शन'],
  ['डॉक्टर परामर्श टिप्पणी', 'टीम नोट्स'],
  ['हमारे डॉक्टर से बात करें', 'UrCare टीम से बात करें'],
  ['हेल्थ टीम चैट और डॉक्टर रिव्यू', 'हेल्थ टीम चैट'],
  ['डॉक्टर से प्रश्न', 'आपके प्रश्न'],
  ['सदस्य रोगी', 'सदस्य'],
  ['डॉक्टर-नेतृत्व वाला', 'विशेषज्ञ द्वारा तैयार'],
  ['डॉक्टर-नेतृत्व वाले', 'विशेषज्ञ द्वारा तैयार'],
  ['डॉक्टर द्वारा तैयार', 'विशेषज्ञ द्वारा तैयार'],
  ['डॉक्टर-निर्देशित', 'विशेषज्ञ द्वारा तैयार'],
  ['डॉक्टर-गाइडेड', 'विशेषज्ञ-गाइडेड'],
  ['डॉक्टर-समीक्षित', 'विशेषज्ञ-समीक्षित'],
  ['क्लिनिकल', 'स्वास्थ्य'],
  ['क्लीनिकल', 'स्वास्थ्य'],
  ['रोगी', 'सदस्य'],
];

const MAY_NEED_SWAP = /octor|linical|atient|reatment|डॉक्टर|क्लि|क्ली|रोगी/;

/** Returns on-screen text in the iOS wellness edition's wording; unchanged
 *  everywhere else (Android, website). */
export function iosWording(text: string): string {
  if (!isIOSWellnessEdition || typeof text !== 'string' || !MAY_NEED_SWAP.test(text)) return text;
  let out = text;
  for (const [from, to] of REPLACEMENTS) {
    out = typeof from === 'string' ? out.split(from).join(to) : out.replace(from, to);
  }
  return out;
}
