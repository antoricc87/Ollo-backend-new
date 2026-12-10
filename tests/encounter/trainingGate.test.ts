import { alreadyMentioned, areaOf, doctorLine, flagFor, generalSessionLine, lightSessionLine, stopLine, strictestGate, trainingGateFor, treatmentWording } from "../../src/services/encounter/domain/trainingGate";
import { doctorWatchLines } from "../../src/services/encounter/domain/redflags";
import { escalationFor } from "../../src/services/encounter/domain/escalation";
import { resolveProtocol } from "../../src/services/encounter/domain/protocols";
import { emptyState, EncounterState, SlotValue } from "../../src/services/encounter/domain/types";
import { lintOutput } from "../../src/services/agent/safety/lint";

/**
 * What a check-in on record allows for training (ruling Oct 4 2026). Before
 * this, a check-in answered "no" to every warning sign ended exactly like one
 * answered "yes": no session. These pin the three outcomes and the one line
 * that holds in all of them — nothing is designed as treatment.
 */

const assessment = { possibilities: [{ condition: "Muscle strain or overuse" }, { condition: "Sciatica (nerve irritation)" }] };

const enc = (key: string, slots: Record<string, SlotValue>, over: Partial<EncounterState> = {}, status = "OPEN") => {
  const protocol = resolveProtocol(key);
  return { id: "e1", status, protocol, state: { ...emptyState(key, "it hurts", protocol.version), phase: "ROUTE" as const, slots, ...over } };
};

const mildBack = { associated: ["none_of_these"], location: "lower_back", radiates: "it_stays_put", onset: "in_the_last_few_days", pattern: "getting_better", severity: 3 };

describe("trainingGateFor", () => {
  it("normal: assessed, no warning sign, nothing calling for care", () => {
    const g = trainingGateFor(enc("back_pain", mildBack), assessment);
    expect(g.level).toBe("normal");
    expect(g.reasons).toEqual([]);
  });

  it("general: the conversation that prompted this — travels down a leg, a month or more", () => {
    const g = trainingGateFor(enc("back_pain", { ...mildBack, radiates: "down_one_leg", onset: "a_month_or_more_ago", pattern: "comes_and_goes", severity: 5 }), assessment);
    expect(g.level).toBe("general");
    expect(g.reasons).toEqual(["it travels beyond where it starts", "it has been going on for a month or more"]);
    expect(g.conditions).toEqual(["Muscle strain or overuse", "Sciatica (nerve irritation)"]);
    expect(g.stopIf).toContain("Weakness in a leg");
    expect(g.stopIf).not.toContain("None of these");
  });

  it.each([
    ["getting worse", { pattern: "getting_worse" }],
    ["constant", { pattern: "constant" }],
    ["7 of 10", { severity: 7 }],
    ["keeps coming back", { onset: "it_keeps_coming_back" }],
    ["an answer kept in their own words, which no rule here can read", { onset: "worse after every match, eases over a few days" }],
  ])("general: %s", (_n, slots) => {
    expect(trainingGateFor(enc("back_pain", { ...mildBack, ...slots }), assessment).level).toBe("general");
  });

  it("general: the latest follow-up said worse (device, Oct 18 2026: 'it flared up again')", () => {
    const g = trainingGateFor(enc("back_pain", mildBack), assessment, { trend: "WORSE", day: 14 });
    expect(g.level).toBe("general");
    expect(g.reasons).toEqual(["at the latest follow-up (day 14) it was worse"]);
  });

  it("only the LATEST follow-up counts: same or better after a worse one leaves the interview's answers to decide", () => {
    expect(trainingGateFor(enc("back_pain", mildBack), assessment, { trend: "SAME", day: 10 }).level).toBe("normal");
    expect(trainingGateFor(enc("back_pain", mildBack), assessment, { trend: "BETTER", day: 10 }).level).toBe("normal");
  });

  it("a worse follow-up never lowers a flagged check-in", () => {
    const flag = { ruleId: "back.weakness", level: "SEEK_CARE_NOW" as const, criterion: "Back pain with new leg weakness", source: { org: "NICE", year: 2025 } };
    expect(trainingGateFor(enc("back_pain", mildBack, { redFlags: [flag] }), assessment, { trend: "WORSE", day: 5 }).level).toBe("flagged");
  });

  /* Ruling Dec 10 2026 (warn, don't block): a non-emergency sign flags the workout instead of blocking it. */
  it("flagged: a non-emergency warning sign, whatever else was answered — the reason is what they said, not the criterion", () => {
    const flag = { ruleId: "back.weakness", level: "SEEK_CARE_NOW" as const, criterion: "Back pain with new leg weakness", source: { org: "NICE", year: 2025 }, matched: ["My leg feels weak"] };
    const g = trainingGateFor(enc("back_pain", mildBack, { redFlags: [flag] }), assessment);
    expect(g.level).toBe("flagged");
    expect(g.pending).toBe(false);
    expect(g.reasons).toEqual(["you said: your leg feels weak"]);
  });

  it("FIRM light: exertion is the question for chest, breathing and dizziness — a clear check-in opens only a very light session", () => {
    for (const key of ["chest_discomfort", "breathlessness", "dizziness"]) {
      const g = trainingGateFor(enc(key, { associated: ["none_of_these"], severity: 2, onset: "today", pattern: "getting_better" }), assessment);
      expect(g.level).toBe("light");
      expect(g.pending).toBe(false);
    }
  });

  /* Ruling Nov 22 2026: a request for a workout always gets the workout — an unfinished interview means go carefully, not wait. */
  it("general (pending): the interview is still running and no warning sign matched", () => {
    expect(trainingGateFor(enc("back_pain", mildBack, { phase: "HISTORY" }), null)).toMatchObject({ level: "general", pending: true });
    // A new answer after an assessment reopens the interview — and the caution.
    expect(trainingGateFor(enc("back_pain", mildBack, { phase: "HISTORY" }), assessment)).toMatchObject({ level: "general", pending: true });
    const flag = { ruleId: "back.weakness", level: "SEEK_CARE_NOW" as const, criterion: "Back pain with new leg weakness", source: { org: "NICE", year: 2025 } };
    expect(trainingGateFor(enc("back_pain", mildBack, { phase: "HISTORY", redFlags: [flag] }), null).level).toBe("flagged");
  });

  /* Ruling Oct 8 2026: an accidental second check-in, ended by hand, still blocked every session for a day. */
  it("ended before it finished: go carefully — flagged when a warning sign matched, light for exertion", () => {
    expect(trainingGateFor(enc("back_pain", mildBack, { phase: "HISTORY" }, "ABANDONED"), null)).toMatchObject({ level: "general", pending: false, reasons: ["the check-in was ended before it finished"] });
    const flag = { ruleId: "back.weakness", level: "SEEK_CARE_NOW" as const, criterion: "Back pain with new leg weakness", source: { org: "NICE", year: 2025 } };
    expect(trainingGateFor(enc("back_pain", mildBack, { phase: "HISTORY", redFlags: [flag] }, "ABANDONED"), null).level).toBe("flagged");
    expect(trainingGateFor(enc("chest_discomfort", {}, { phase: "HISTORY" }, "ABANDONED"), null).level).toBe("light");
  });

  it("FIRM stop: a crisis halt (ROUTE with no assessment) never opens training", () => {
    expect(trainingGateFor(enc("low_mood", {}), null)).toMatchObject({ level: "stop", stopKind: "crisis" });
  });

  it("several check-ins: the strictest decides", () => {
    const normal = trainingGateFor(enc("back_pain", mildBack), assessment);
    const general = trainingGateFor(enc("joint_pain", { severity: 8 }), assessment);
    expect(strictestGate([normal, general])?.level).toBe("general");
    expect(strictestGate([])).toBeNull();
  });
});

describe("treatmentWording", () => {
  const gate = { conditions: ["Muscle strain or overuse", "Sciatica (nerve irritation)"] };

  it.each([
    "Lower back rehab",
    "Stretches to relieve your back",
    "Sciatica mobility flow",
    "Hip hinge — good for sciatica",
    "Nerve glides, 10 each side",
    "Core work to fix the pain",
    "Spinal decompression hang",
  ])("flags: %s", (text) => {
    expect(treatmentWording([text], gate)).not.toBeNull();
  });

  it.each(["Mobility and easy core", "Light full body", "Recovery day: easy walk and stretching", "Cat-cow", "kept light and general while your back pain is unassessed by a clinician", "a weight you could do 12 with"])(
    "stays clean: %s",
    (text) => {
      expect(treatmentWording([text], gate)).toBeNull();
    }
  );
});

describe("the code-built card lines", () => {
  const g = trainingGateFor(enc("back_pain", { ...mildBack, radiates: "down_one_leg" }), assessment);

  it("say what the session is not, and when to stop", () => {
    expect(generalSessionLine(g)).toBe("A general, lighter session — not treatment for your back pain. Exercises aimed at it are for a clinician or physiotherapist to choose.");
    expect(stopLine(g)).toMatch(/^Stop and get seen if any of these appear: numbness around the groin/);
  });

  it("pass the output linter — the gate must not emit what the guard forbids", () => {
    for (const line of [generalSessionLine(g), generalSessionLine(g, "week"), stopLine(g)!]) expect(lintOutput(line)).toEqual([]);
  });
});

/* ---------------- Ruling Dec 10 2026: warn, don't block ---------------- */

describe("warn, don't block", () => {
  const weak = { ruleId: "joint.septic", level: "SEEK_CARE_NOW" as const, criterion: "x", source: { org: "NICE", year: 2025 }, matched: ["I can't put weight on it"] };
  const emergency = { ruleId: "chest.acs", level: "EMERGENCY" as const, criterion: "x", source: { org: "NHS", year: 2025 }, matched: ["The pain spreads to my arm"] };
  const knee = (over: Partial<EncounterState> = {}, status = "OPEN") => {
    const e = enc("joint_pain", { associated: ["none_of_these"], severity: 3 }, over, status);
    return { ...e, state: { ...e.state, complaintText: "right knee pain after running" } };
  };

  it("FIRM stop: an emergency-level sign — no workout, whatever the protocol", () => {
    expect(trainingGateFor(knee({ redFlags: [emergency] }), assessment)).toMatchObject({ level: "stop", stopKind: "emergency" });
    expect(trainingGateFor(enc("chest_discomfort", {}, { redFlags: [emergency] }), null).level).toBe("stop");
    expect(strictestGate([trainingGateFor(knee({ redFlags: [weak] }), assessment), trainingGateFor(knee({ redFlags: [emergency] }), assessment)])!.level).toBe("stop");
  });

  it("strictest: stop > light > flagged > general > normal", () => {
    const g = (over: Partial<EncounterState>, key = "joint_pain") => trainingGateFor(enc(key, mildBack, over), assessment);
    expect(strictestGate([g({}), g({ redFlags: [weak] }), g({}, "dizziness")])!.level).toBe("light");
    expect(strictestGate([g({}), g({ redFlags: [weak] })])!.level).toBe("flagged");
  });

  it("the area and the part come from their words, else the protocol", () => {
    expect(areaOf("joint_pain", "Joint pain", "right knee pain after running")).toEqual({ area: "knee", part: "legs" });
    expect(areaOf("joint_pain", "Joint pain", "my shoulder clicks")).toEqual({ area: "shoulder", part: "arms" });
    expect(areaOf("back_pain", "Back pain", "it hurts")).toEqual({ area: "back", part: "back" });
  });

  it("the card flag is built in code: their words and date, what they reported, stop-if, doctor line, one-tap", () => {
    const f = flagFor(trainingGateFor(knee({ redFlags: [weak] }), assessment, null, { openedOn: "2026-12-08" }));
    expect(f.told).toBe("You told me on Dec 8: “right knee pain after running”");
    expect(f.reported).toEqual(["You said: you can't put weight on it"]);
    expect(f.prominent).toBe(true);
    expect(f.stopLine).toMatch(/^Stop and get seen if any of these appear: /);
    expect(f.stopLine).not.toMatch(/\bi can't/);
    expect(f.doctorLine).toBe("Talk to an Ollo doctor.");
    // A warning sign was escalated, not followed: no one-tap follow-up on it.
    expect(f.ask).toBeNull();
  });

  it("the stop-if list leaves out what they already reported, reads first person as 'you', and is dropped when nothing is left", () => {
    const g = trainingGateFor(knee({ redFlags: [weak] }), assessment);
    const f = flagFor(g);
    expect(g.stopIf.some((s) => /^I can't put weight on it/i.test(s))).toBe(true);
    expect(f.reported).toEqual(["You said: you can't put weight on it"]);
    expect(f.stopIf.some((s) => /put weight/i.test(s))).toBe(false);
    expect(f.stopLine).not.toMatch(/put weight|\bi\b/);
    // Not reported on this one: the same sign stays on the list, as "you can't…".
    expect(flagFor(trainingGateFor(knee(), assessment)).stopLine).toContain("you can't put weight on it");
    // Everything already reported: no stop line at all.
    const all = flagFor({ ...g, stopIf: ["I can't put weight on it"] });
    expect(all.stopLine).toBeNull();
    expect(all.stopIf).toEqual([]);
  });

  it("the one-tap 'How's your <area> today?' on a followed check-in (open, finished, no warning sign, no doctor)", () => {
    const f = flagFor(trainingGateFor(knee({ slots: { associated: ["none_of_these"], severity: 8 } }), assessment, null, { openedOn: "2026-12-08" }));
    expect(f.prominent).toBe(false);
    expect(f.ask?.label).toBe("How's your knee today?");
    expect(f.ask?.answers.map((a) => a.trend)).toEqual(["BETTER", "SAME", "WORSE"]);
    expect(f.ask?.answers[2].prompt).toBe("My knee today (my joint pain check-in): worse");
    expect(flagFor(trainingGateFor(knee({ phase: "HISTORY" }), null)).ask).toBeNull();
  });

  it("a doctor on the check-in: the doctor line, and no one-tap (its follow-ups are the doctor's)", () => {
    const g = trainingGateFor(knee({ redFlags: [weak] }), assessment, null, { doctor: { status: "with", name: "Dr. Rossi", on: null } });
    expect(flagFor(g).doctorLine).toBe("Dr. Rossi has your check-in — ask in your chat.");
    expect(flagFor(g).ask).toBeNull();
    expect(doctorLine({ level: "flagged", about: "Joint pain", doctor: { status: "waiting", name: null, on: null } })).toBe("Your check-in is waiting for an Ollo doctor — ask in your chat.");
  });

  it("handover: seen by an Ollo doctor → built as usual, flagged 'seen by Dr. X on <date> for <area>'", () => {
    const g = trainingGateFor(knee({ redFlags: [weak] }, "CLOSED"), assessment, null, { doctor: { status: "seen", name: "Dr. Rossi", on: "2026-12-10" } });
    expect(g.level).toBe("normal");
    expect(flagFor(g)).toMatchObject({ doctorLine: "Seen by Dr. Rossi on Dec 10 for joint pain.", prominent: false, ask: null });
  });

  it("light: the card says what the session is", () => {
    const f = flagFor(trainingGateFor(enc("chest_discomfort", {}), assessment));
    expect(f.lightLine).toBe(lightSessionLine({ about: "Chest discomfort" }));
    expect(f.lightLine).toMatch(/^A very light session — walking and gentle stretching only\./);
  });

  it("mentioned ONCE: only a mention from an earlier turn opens the session", () => {
    const at = new Date("2026-12-10T10:00:00Z");
    expect(alreadyMentioned(null, new Date())).toBe(false);
    expect(alreadyMentioned(at, new Date("2026-12-10T10:01:00Z"))).toBe(true);
    // The model calling the design tool twice in the same turn: the user has not answered yet.
    expect(alreadyMentioned(at, new Date("2026-12-10T09:59:00Z"))).toBe(false);
    expect(trainingGateFor(knee({ redFlags: [weak] }), assessment, null, { mentioned: true }).mentioned).toBe(true);
  });

  it("the doctor's warning sign on a new check-in: same escalation, worded as the doctor's ask", () => {
    const flag = { ruleId: "careplan.w1", level: "SEEK_CARE_NOW" as const, criterion: "x", source: { org: "Dr. Rossi", year: 2026, url: "" }, matched: [], doctorAsked: { from: "Dr. Rossi", about: "Joint pain", sign: "The knee becomes hot and swollen." } };
    expect(doctorWatchLines([flag])).toEqual(["Dr. Rossi asked you to watch for this after your joint pain visit: the knee becomes hot and swollen."]);
    const e = escalationFor([flag])!;
    expect(e.level).toBe("SEEK_CARE_NOW");
    expect(e.body).toMatch(/^Dr\. Rossi asked you to watch for this after your joint pain visit/);
  });
});
