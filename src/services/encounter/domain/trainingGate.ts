import { reportedLines, youSaid } from "./redflags";
import { warningSignsFor } from "./assessment";
import { EncounterState, Protocol } from "./types";

/**
 * What training help is allowed while a check-in is on record. Pure.
 *
 * RULING Dec 10 2026 — WARN, DON'T BLOCK (supersedes the Oct 4 2026 HOLD rule
 * except the firm cases below). HOLD used to block every session patient-wide
 * on any red flag or exertion complaint, and a doctor's sign-off closed the
 * check-in so every limit vanished at once. Now the workout is built and the
 * check-in travels WITH it as a code-built flag (`flagFor`): their own words
 * and the date, the stop-if list, the doctor line, and a one-tap "How's your
 * <area> today?" that records a follow-up.
 *
 *   - NORMAL   assessed, nothing to be careful about — or seen by an Ollo
 *              doctor in the last GATE_DAYS (the flag says so). Ordinary design.
 *   - GENERAL  unfinished, paused, ended, or an answer says go carefully
 *              (travels, a month or more, getting worse, 7+/10, worse at the
 *              latest follow-up). A general, lighter session.
 *   - FLAGGED  a non-emergency warning sign (e.g. "I can't put weight on it").
 *              Ollie mentions it ONCE and offers the doctor; if they still
 *              want the session it is built (general, lighter) with the flag
 *              and stop-if list prominent, and Ollie ASKS whether to keep the
 *              area out of it — never decides that itself.
 *   - LIGHT    FIRM: an exertion complaint (chest, breathing, dizziness).
 *              The doctor is offered first; if they insist, at most a very
 *              light session (walking / stretching), labelled as such.
 *   - STOP     FIRM: an EMERGENCY-level warning sign, or the crisis halt.
 *              No workout; point to help / support.
 *
 * The line this protects, in every level: exercises aimed at a symptom or a
 * named condition are treatment and are never designed (treatmentWording).
 * The doctor's care-plan ACTIVITY.avoid stays a hard exclusion (workoutDesign).
 *
 * Escalation stays one-way: nothing here can lower a tripped red flag or
 * changes the check-in's own escalation.
 */

export type TrainingLevel = "normal" | "general" | "flagged" | "light" | "stop";

export type TrainingGate = {
  level: TrainingLevel;
  checkinId: string;
  /** The protocol title — "Back pain". Never a diagnosis label. */
  about: string;
  /** Why this level, as facts from their own answers. */
  reasons: string[];
  /** The interview is still open in this conversation (GENERAL until it is finished; finishing it is offered, never required). */
  pending: boolean;
  /** Possibilities the assessment named. A session may never be designed for, or named after, one of these. */
  conditions: string[];
  /** The protocol's published warning signs, in the words they were asked in — the "stop and get seen" list on the card. */
  stopIf: string[];
  /** STOP only: why — an emergency-level sign, or the crisis halt (support, not a workout). */
  stopKind?: "emergency" | "crisis";
  /** Their opening words, kept as said (the flag quotes them). */
  said: string;
  /** The day the check-in was opened (YYYY-MM-DD), for "You told me on Dec 8". */
  openedOn: string | null;
  /** The body area in plain words ("knee", "back") for "How's your knee today?". */
  area: string;
  /** What "keep your <part> out of it" would mean ("legs", "arms", "back"). */
  part: string;
  /** An Ollo doctor on this check-in: waiting for one, with one, or seen (closed seen_by_doctor). */
  doctor: { status: "waiting" | "with" | "seen"; name: string | null; on: string | null } | null;
  /** A follow-up can be recorded on it ("How's your knee today?" is offered): the same rule as EncounterService.followed(). */
  followable: boolean;
  /** FLAGGED / LIGHT: Ollie has already mentioned it once (in an earlier turn); the session is built when they still ask. */
  mentioned: boolean;
};

/** Complaints where exertion is itself the open question. A clear check-in does not open training for these. */
export const EXERTION_PROTOCOLS = ["chest_discomfort", "breathlessness", "dizziness"];

/** At or above this, on the 0–10 "at its worst" answer, the session is kept general. */
export const CAUTION_SEVERITY = 7;

/**
 * How long after its last change a check-in still shapes training. A follow-up
 * answer counts as a change (Oct 18 2026: the gate lapsed on day 14 although
 * the person had reported on day 10 and was still reporting).
 */
export const GATE_DAYS = 14;

/** The latest follow-up answer ("how is it now?"), or null when none was given. */
export type LatestFollowUp = { trend: "BETTER" | "SAME" | "WORSE"; day: number } | null;

const SAFETY_KEYS = ["associated", "safety"];

const RANK: Record<TrainingLevel, number> = { normal: 0, general: 1, flagged: 2, light: 3, stop: 4 };

/** The answers that mean "go carefully", stated as the fact they gave. Only slots that exist on the protocol are read. */
const cautionReasons = (state: EncounterState, protocol: Protocol): string[] => {
  const s = state.slots;
  const out: string[] = [];
  if (s.onset === "it_keeps_coming_back") out.push("it keeps coming back");
  // An answer kept in their own words fits none of the options this rule can read — so it cannot count as "nothing to be careful about".
  const offList = protocol.slots.some((slot) => {
    const v = s[slot.key];
    return slot.kind === "single" && SAFETY_KEYS.indexOf(slot.key) < 0 && typeof v === "string" && !!v && !(slot.options ?? []).some((o) => o.value === v);
  });
  if (offList) out.push("an answer did not fit the listed options");
  if (typeof s.radiates === "string" && s.radiates !== "it_stays_put") out.push("it travels beyond where it starts");
  if (s.onset === "a_month_or_more_ago") out.push("it has been going on for a month or more");
  if (s.pattern === "getting_worse") out.push("it has been getting worse");
  if (s.pattern === "constant") out.push("it is constant");
  if (typeof s.severity === "number" && s.severity >= CAUTION_SEVERITY) out.push(`at its worst it was ${s.severity} out of 10`);
  return out;
};

/** Body parts their own words may name, most specific first, with what "keep it out" means. */
const PARTS: [RegExp, string, string][] = [
  [/\bknees?\b/i, "knee", "legs"],
  [/\bankles?\b/i, "ankle", "legs"],
  [/\bhips?\b/i, "hip", "legs"],
  [/\b(foot|feet|heel)s?\b/i, "foot", "legs"],
  [/\b(hamstring|calf|calves|thigh|shin)s?\b/i, "leg", "legs"],
  [/\blegs?\b/i, "leg", "legs"],
  [/\bshoulders?\b/i, "shoulder", "arms"],
  [/\belbows?\b/i, "elbow", "arms"],
  [/\bwrists?\b/i, "wrist", "arms"],
  [/\bhands?\b/i, "hand", "arms"],
  [/\barms?\b/i, "arm", "arms"],
  [/\bneck\b/i, "neck", "neck"],
  [/\b(lower |upper )?back\b/i, "back", "back"],
];
const PROTOCOL_AREA: Record<string, [string, string]> = { back_pain: ["back", "back"], neck_pain: ["neck", "neck"], joint_pain: ["joint", "that joint"], chest_discomfort: ["chest", "chest"], breathlessness: ["breathing", "breathing"], dizziness: ["dizziness", "dizziness"], headache: ["head", "head"] };

/** "knee" / "legs" from their words, else from the protocol, else the protocol title. Pure. */
export const areaOf = (protocolKey: string, title: string, said: string): { area: string; part: string } => {
  for (const [re, area, part] of PARTS) if (re.test(said)) return { area, part };
  const p = PROTOCOL_AREA[protocolKey];
  return p ? { area: p[0], part: p[1] } : { area: title.toLowerCase(), part: title.toLowerCase() };
};

/** Context the pure rule cannot read off the check-in itself. */
export type GateContext = {
  openedOn?: string | null;
  doctor?: TrainingGate["doctor"];
  /** Ollie mentioned this check-in's flag in an earlier turn (encounter event `training_mention`). */
  mentioned?: boolean;
};

export const trainingGateFor = (
  input: { id: string; status: string; state: EncounterState; protocol: Protocol },
  /** The latest assessment of THIS check-in, or null. An ended check-in may carry one too (ended after assessing). */
  lastAssessment: { possibilities?: { condition?: string | null }[] } | null = null,
  /**
   * The person's latest "how is it now?" answer. "Worse" weighs like "it has
   * been getting worse" in the interview (Oct 18 2026: "it flared up again"
   * was recorded, and the next session was designed as if nothing was said).
   */
  latestFollowUp: LatestFollowUp = null,
  ctx: GateContext = {}
): TrainingGate => {
  const { state, protocol } = input;
  const said = (state.complaintText ?? "").trim();
  const doctor = ctx.doctor ?? null;
  const base = {
    checkinId: input.id,
    about: protocol.title,
    conditions: (lastAssessment?.possibilities ?? []).map((p) => (p?.condition ?? "").trim()).filter(Boolean),
    stopIf: warningSignsFor(protocol),
    said,
    openedOn: ctx.openedOn ?? null,
    ...areaOf(protocol.key, protocol.title, said),
    doctor,
    // Exactly what EncounterService.followed() follows: open, interview finished, no warning sign (those were
    // escalated instead), and no doctor on it (its follow-ups are the doctor's).
    followable: !doctor && input.status === "OPEN" && state.phase === "ROUTE" && !state.redFlags.length,
    mentioned: !!ctx.mentioned,
  };
  // Read to the patient by Ollie: what they reported, never the criterion (Dec 9 2026).
  const youSaid = (flags: typeof state.redFlags) => (reportedLines(flags).length ? reportedLines(flags).map((r) => `you said: ${r.charAt(0).toLowerCase()}${r.slice(1)}`) : ["a warning sign from your check-in"]);
  // FIRM (b): an emergency-level sign. FIRM (c): the crisis halt — by rule, or halted at ROUTE with no assessment.
  const emergency = state.redFlags.filter((f) => f.level === "EMERGENCY");
  if (state.redFlags.some((f) => /self_harm/.test(f.ruleId)) || (!state.redFlags.length && !lastAssessment && state.phase === "ROUTE" && input.status === "OPEN"))
    return { ...base, level: "stop", stopKind: "crisis", pending: false, reasons: ["the check-in was stopped so they could get support first"] };
  if (emergency.length) return { ...base, level: "stop", stopKind: "emergency", pending: false, reasons: youSaid(emergency) };
  // Seen by an Ollo doctor (closed seen_by_doctor, care plan without an ACTIVITY item): built as usual, flagged.
  if (doctor?.status === "seen") return { ...base, level: "normal", pending: false, reasons: [] };
  // FIRM (a): exertion itself is the question.
  if (EXERTION_PROTOCOLS.indexOf(protocol.key) >= 0)
    return { ...base, level: "light", pending: false, reasons: [`${protocol.title.toLowerCase()} and exertion is a question for a clinician`, ...(state.redFlags.length ? youSaid(state.redFlags) : [])] };
  if (state.redFlags.length) return { ...base, level: "flagged", pending: false, reasons: youSaid(state.redFlags) };
  // Ended before it finished (End tapped, or "I don't want a check-in"): a lighter general session (ruling Oct 8 2026).
  if (input.status === "ABANDONED") return { ...base, level: "general", pending: false, reasons: ["the check-in was ended before it finished"] };
  // Mid-interview: a lighter general session now (ruling Nov 22 2026). Finishing the check-in is offered, never a condition.
  if (!lastAssessment || input.status !== "OPEN" || state.phase !== "ROUTE")
    return { ...base, level: "general", pending: true, reasons: ["the check-in is not finished"] };
  const reasons = cautionReasons(state, protocol);
  if (latestFollowUp?.trend === "WORSE") reasons.push(`at the latest follow-up (day ${latestFollowUp.day}) it was worse`);
  return reasons.length ? { ...base, level: "general", pending: false, reasons } : { ...base, level: "normal", pending: false, reasons: [] };
};

/**
 * Flagged / light: the session is built only once Ollie has mentioned it in an
 * EARLIER turn — a mention logged in this same turn (the model calling the
 * design tool twice) does not count. Pure.
 */
export const alreadyMentioned = (mentionedAt: Date | null, lastUserMessageAt: Date | null) => !!mentionedAt && (!lastUserMessageAt || mentionedAt.getTime() < lastUserMessageAt.getTime());

/** Several check-ins on record: the strictest one decides. */
export const strictestGate = (gates: TrainingGate[]): TrainingGate | null =>
  gates.reduce<TrainingGate | null>((worst, g) => (!worst || RANK[g.level] > RANK[worst.level] ? g : worst), null);

/* ------------------------------ wording checks ----------------------------- */

/**
 * A session designed while a check-in is on record may not present itself as
 * treatment. Frame + subject, like safety/lint.ts: "recovery" or "mobility" on
 * their own are ordinary training words and must stay clean.
 */
const TREATMENT =
  /\b(rehab(ilitation)?|physio(therapy)?|therap(y|eutic)|treat(s|ment|ing)?|cure[sd]?|heal(s|ing)?|fix(es|ing)?|reliev(e|es|ing)|eas(e|es|ing) (the|your) (pain|ache)|pain[- ]relief|decompress(ion|es|ing)?|nerve (glide|floss)\w*|corrective)\b/i;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The first treatment framing or named condition in the session's own text, or null. */
export const treatmentWording = (texts: (string | null | undefined)[], gate: Pick<TrainingGate, "conditions">): string | null => {
  // "Sciatica (nerve irritation)" → also match its head word alone.
  const names = gate.conditions.flatMap((c) => [c, c.split(/[(,/]| or /i)[0]]).map((c) => c.trim()).filter((c) => c.length >= 4);
  const named = names.length ? new RegExp(`\\b(${names.map(escapeRe).join("|")})\\b`, "i") : null;
  for (const t of texts) {
    if (!t) continue;
    const m = t.match(TREATMENT) ?? (named ? t.match(named) : null);
    if (m) return m[0];
  }
  return null;
};

/** The card line that says what this session is and is not. Code-built: it must be right on an off day. */
export const generalSessionLine = (gate: Pick<TrainingGate, "about">, what: "session" | "week" = "session") =>
  `A general, lighter ${what} — not treatment for your ${gate.about.toLowerCase()}. Exercises aimed at it are for a clinician or physiotherapist to choose.`;

// First-person option labels ("I can't put weight on it") read back as "you can't…", never "i can't…".
export const stopLine = (gate: Pick<TrainingGate, "stopIf">) =>
  gate.stopIf.length ? `Stop and get seen if any of these appear: ${gate.stopIf.map((s) => youSaid(s)).map((s) => s.charAt(0).toLowerCase() + s.slice(1)).join("; ")}.` : null;

/* ------------------------------- the card flag ------------------------------ */

/** The check-in as it travels on a workout card. Every word is built here, in code. */
export type CheckinFlag = {
  checkinId: string;
  level: TrainingLevel;
  about: string;
  /** "You told me on Dec 8: “…”" */
  told: string;
  /** FLAGGED / LIGHT: what they reported that matters, read back ("You said: you can't put weight on it"). */
  reported: string[];
  /** "Stop and get seen if any of these appear: …" */
  stopLine: string | null;
  stopIf: string[];
  /** "Dr. Rossi has your check-in — ask in your chat" / "Talk to an Ollo doctor" / "Seen by Dr. Rossi on Dec 10 for joint pain". */
  doctorLine: string | null;
  /** FLAGGED / LIGHT: shown first and stronger on the card. */
  prominent: boolean;
  /** LIGHT: what this session is ("A very light session — walking and stretching only…"). */
  lightLine: string | null;
  /** The one-tap follow-up; null when none can be recorded (a doctor has it, or it is closed). */
  ask: { label: string; answers: { label: string; trend: "BETTER" | "SAME" | "WORSE"; prompt: string }[] } | null;
};

const day = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCDate()}`;
};
const quote = (s: string) => (s.length > 140 ? `${s.slice(0, 137).trimEnd()}…` : s);

export const lightSessionLine = (gate: Pick<TrainingGate, "about">) =>
  `A very light session — walking and gentle stretching only. ${gate.about} and exertion is a question for a clinician, so nothing harder is built until one has looked at it.`;

export const doctorLine = (gate: Pick<TrainingGate, "doctor" | "about" | "level">): string | null => {
  const d = gate.doctor;
  if (d?.status === "seen") return `Seen by ${d.name ?? "an Ollo doctor"}${day(d.on) ? ` on ${day(d.on)}` : ""} for ${gate.about.toLowerCase()}.`;
  if (d?.status === "with") return `${d.name ?? "An Ollo doctor"} has your check-in — ask in your chat.`;
  if (d?.status === "waiting") return "Your check-in is waiting for an Ollo doctor — ask in your chat.";
  return gate.level === "normal" ? null : "Talk to an Ollo doctor.";
};

export const flagFor = (gate: TrainingGate): CheckinFlag => {
  const when = day(gate.openedOn);
  const told = gate.said ? `You told me${when ? ` on ${when}` : ""}: “${quote(gate.said)}”` : `Your check-in about ${gate.about.toLowerCase()}${when ? ` from ${when}` : ""}.`;
  const prominent = gate.level === "flagged" || gate.level === "light";
  const reported = prominent ? gate.reasons.filter((r) => r.startsWith("you said: ")).map((r) => `You said: ${r.slice("you said: ".length)}`) : [];
  // A sign they already reported is not something to "stop and get seen if it appears" — it is above, as "You said".
  const key = (t: string) => youSaid(t).toLowerCase().replace(/[.\s]+$/, "").trim();
  const said = new Set(gate.reasons.filter((r) => r.startsWith("you said: ")).map((r) => key(r.slice("you said: ".length))));
  const stillToWatch = gate.stopIf.filter((sgn) => !said.has(key(sgn)));
  const area = gate.area;
  const answer = (label: string, trend: "BETTER" | "SAME" | "WORSE", word: string) => ({ label, trend, prompt: `My ${area} today (my ${gate.about.toLowerCase()} check-in): ${word}` });
  return {
    checkinId: gate.checkinId,
    level: gate.level,
    about: gate.about,
    told,
    reported,
    stopLine: stopLine({ stopIf: stillToWatch }),
    stopIf: stillToWatch,
    doctorLine: doctorLine(gate),
    prominent,
    lightLine: gate.level === "light" ? lightSessionLine(gate) : null,
    ask: gate.followable ? { label: `How's your ${area} today?`, answers: [answer("Better", "BETTER", "better"), answer("Same", "SAME", "about the same"), answer("Worse", "WORSE", "worse")] } : null,
  };
};
