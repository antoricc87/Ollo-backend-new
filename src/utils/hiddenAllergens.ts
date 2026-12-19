/**
 * HIDDEN ALLERGEN SOURCES — ⚠ NEEDS CLINICAL REVIEW before it is relied on
 * (Dec 19 2026, drafted by engineering, not reviewed by a clinician or a
 * dietitian). Dishes that OFTEN contain an allergen without naming it: a hit
 * here is only ever "often contains" / "possible", never "contains". It feeds
 * the clinician's differential (recent meals vs. the patient's allergies), so a
 * miss lowers a hint and a false hit costs one question to the patient.
 *
 * Keys are the same families as allergens.ts (matched against the stored
 * allergy with the same regexes). Terms are word prefixes, lower-case.
 */

/** `what` names the hidden ingredient for a question ("Did it contain peanuts or peanut sauce?"). */
export type HiddenSource = { term: string; note: string; what: string };

const H = (note: string, what: string, ...terms: string[]): HiddenSource[] => terms.map((term) => ({ term, note, what }));

export const HIDDEN_SOURCES: [RegExp, HiddenSource[]][] = [
  [
    /peanut/,
    [
      ...H("often contains peanuts or peanut sauce", "peanuts or peanut sauce", "pad thai", "satay", "gado gado", "kung pao", "massaman", "peanut sauce", "dan dan", "mole", "african stew", "maafe"),
      ...H("some curry pastes and noodle sauces contain peanuts", "peanuts", "curry paste", "noodle sauce", "satay sauce", "thai curry", "pad see ew", "spring roll", "summer roll"),
      ...H("sometimes made with peanuts or peanut oil", "peanuts or peanut oil", "nougat", "chili crisp", "chilli crisp", "granola bar", "trail mix", "energy bar", "praline"),
    ],
  ],
  [
    /tree ?nut|^nuts?$/,
    [
      ...H("often contains tree nuts", "nuts", "pesto", "praline", "marzipan", "baklava", "nougat", "frangipane", "macaron", "biscotti", "amaretti", "florentine", "gianduja", "korma", "romesco", "muhammara", "dukkah", "baklawa"),
      ...H("sometimes contains tree nuts", "nuts", "mole", "curry paste", "granola", "muesli", "trail mix", "energy bar", "nut roast", "christmas cake", "fruit cake", "panforte"),
    ],
  ],
  [/sesame/, H("often contains sesame", "sesame", "sushi", "poke", "bibimbap", "falafel", "baba ganoush", "za'atar", "zaatar", "furikake", "gomasio", "teriyaki", "bagel", "burger bun", "dukkah", "sesame oil")],
  [/^shell ?fish|crustacean|mollus/, H("often contains shellfish (paste or stock)", "shrimp, shellfish or shrimp paste", "paella", "bouillabaisse", "gumbo", "jambalaya", "laksa", "tom yum", "pad thai", "fried rice", "shrimp paste", "fish sauce", "xo sauce", "dim sum", "cioppino", "fruits de mer")],
  [/^fish$|^fish\b|finfish/, H("often contains fish (sauce, paste or stock)", "fish or fish sauce", "caesar", "worcestershire", "fish sauce", "pad thai", "thai curry", "puttanesca", "tapenade", "dashi", "miso soup", "kimchi", "bouillabaisse")],
  [/^eggs?$/, H("often contains egg", "egg", "fresh pasta", "egg noodle", "fried rice", "pad thai", "tempura", "carbonara", "caesar", "tiramisu", "mousse", "brioche", "cake", "pancake", "waffle", "meatball", "breaded", "batter")],
  [/dairy|^milk|lactose|casein/, H("often contains milk", "milk, cream, butter or cheese", "korma", "tikka masala", "butter chicken", "risotto", "mashed potato", "pesto", "gratin", "chowder", "creamy", "pastry", "croissant", "brioche", "milk chocolate")],
  [/^soy|soya/, H("often contains soy", "soy or soy sauce", "teriyaki", "stir fry", "stir-fry", "fried rice", "hoisin", "ponzu", "katsu", "ramen", "veggie burger", "plant-based", "protein bar")],
  [/gluten|wheat|coeliac|celiac/, H("often contains wheat", "wheat or flour", "tempura", "breaded", "battered", "katsu", "gravy", "roux", "teriyaki", "hoisin", "dumpling", "gyoza", "seitan", "malt")],
];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The first hidden source of this allergy in a dish name / food line, or null. */
export const findHiddenSource = (text: string, allergy: string): HiddenSource | null => {
  const a = allergy.toLowerCase().trim();
  const t = ` ${text.toLowerCase()} `;
  for (const [re, list] of HIDDEN_SOURCES) {
    if (!re.test(a)) continue;
    for (const s of list) if (new RegExp(`\\b${escape(s.term)}`, "i").test(t)) return s;
  }
  return null;
};
