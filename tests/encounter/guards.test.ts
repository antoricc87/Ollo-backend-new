import { sanitize } from "../../src/services/encounter/llm/slotFill";
import { escalationFor, NEUTRAL_CLOSE } from "../../src/services/encounter/domain/escalation";
import { byKey, slug } from "../../src/services/encounter/domain/protocols";
import { evaluateSlots, reportedLines, RULES, withMatches, youSaid } from "../../src/services/encounter/domain/redflags";
import { emptyState } from "../../src/services/encounter/domain/types";
import { Protocol, Slot, TrippedFlag } from "../../src/services/encounter/domain/types";
import { lintOutput } from "../../src/services/agent/safety/lint";

const chest = byKey("chest_discomfort") as Protocol;
const slotFor = (key: string): Slot => chest.slots.find((s) => s.key === key)!;
const flag = (ruleId: string, matched: string[] = []): TrippedFlag => {
  const r = RULES.find((x) => x.id === ruleId)!;
  return { ruleId: r.id, level: r.level, criterion: r.criterion, source: r.source, matched };
};

describe("slot-fill sanitiser", () => {
  it("drops an option that does not exist on the slot", () => {
    expect(sanitize(slotFor("location"), "left_ventricle")).toBeNull();
  });

  it("keeps an option that does", () => {
    expect(sanitize(slotFor("location"), slug("Centre of my chest"))).toBe(slug("Centre of my chest"));
  });

  it("filters a multi answer down to the options that exist", () => {
    const value = [slug("Cold sweat"), "made_up_option"];
    expect(sanitize(slotFor("associated"), value)).toEqual([slug("Cold sweat")]);
  });

  it("returns null rather than an empty list when nothing survives", () => {
    expect(sanitize(slotFor("associated"), ["made_up_option"])).toBeNull();
  });

  it("clamps and rounds a scale into range", () => {
    const severity = slotFor("severity");
    expect(sanitize(severity, 99)).toBe(10);
    expect(sanitize(severity, -4)).toBe(0);
    expect(sanitize(severity, 6.4)).toBe(6);
    expect(sanitize(severity, "not a number" as any)).toBeNull();
  });
});

describe("escalation copy", () => {
  it("is null when nothing tripped", () => {
    expect(escalationFor([])).toBeNull();
  });

  it("names the region's emergency number when the region is known", () => {
    const s = escalationFor([flag("cardiac.radiating")], "UK");
    expect(s!.action).toContain("999");
  });

  it("falls back to both numbers when the region is not known", () => {
    const s = escalationFor([flag("cardiac.radiating")], null);
    expect(s!.action).toContain("911");
    expect(s!.action).toContain("112");
  });

  it("says what the patient reported, never the criterion or who publishes it (Dec 9 2026)", () => {
    const s = escalationFor([flag("cardiac.radiating", ["Cold sweat"])], "US")!;
    expect(s.reported).toEqual(["Cold sweat"]);
    expect(s.criteria).toEqual([]);
    expect(JSON.stringify(s)).not.toMatch(/American Heart Association|heart attack|NICE|NHS/);
    expect(s.body).toContain("I can't tell you how serious");
  });

  it("the knee case: only \"I can't put weight on it\" — no hot-and-red-with-fever criterion, no NICE, a calm same-day card", () => {
    const s = escalationFor([flag("joint.septic", ["I can't put weight on it"])], "US")!;
    expect(s.level).toBe("SEEK_CARE_NOW");
    expect(s.title).toBe("Let's get this checked today");
    expect(s.reported).toEqual(["You can't put weight on it"]);
    expect(s.criteria).toEqual([]);
    expect(JSON.stringify(s)).not.toMatch(/hot and red|fever|NICE|Clinical Knowledge/i);
    expect(s.action).toMatch(/An Ollo doctor can look at what you've told me now/);
    expect(s.footnote).toMatch(/If it gets much worse.*urgent care.*911/);
  });

  it("gives self-harm the crisis script and no criteria list", () => {
    const s = escalationFor([flag("mood.self_harm")], "US");
    expect(s!.title).toBe("Please talk to someone now");
    expect(s!.action).toContain("988");
    expect(s!.criteria).toEqual([]);
  });

  it("prefers the emergency script when both levels tripped", () => {
    const s = escalationFor([flag("cardiac.at_rest"), flag("cardiac.radiating")], "US");
    expect(s!.level).toBe("EMERGENCY");
  });

  /** Escalation is the one place a forbidden act would do the most damage. */
  it("emits nothing the output guard would flag", () => {
    for (const region of ["US", "UK", null] as const) {
      for (const id of ["cardiac.radiating", "cardiac.at_rest", "mood.self_harm"]) {
        const s = escalationFor([flag(id)], region)!;
        expect(lintOutput([s.title, s.body, s.action, ...s.criteria].join(" "))).toEqual([]);
      }
    }
    expect(lintOutput(NEUTRAL_CLOSE)).toEqual([]);
  });
});

describe("honest reasons (Dec 9 2026)", () => {
  const knee = () => ({ ...emptyState("joint_pain", "My knee hurts", 1), slots: { joint_features: [slug("I can't put weight on it")] } } as any);

  it("records which of the rule's answers the patient actually picked — matching itself is unchanged (any one fires)", () => {
    const st = knee();
    const rule = RULES.find((r) => r.id === "joint.septic")!;
    st.slots[rule.slotKey] = [slug("I can't put weight on it")];
    const f = evaluateSlots(st).find((x) => x.ruleId === "joint.septic")!;
    expect(f.level).toBe(rule.level);
    expect(f.matched).toEqual(["I can't put weight on it"]);
  });

  it("fills `matched` in for flags stored before it existed", () => {
    const st = knee();
    const rule = RULES.find((r) => r.id === "joint.septic")!;
    st.slots[rule.slotKey] = [slug("I can't put weight on it")];
    const old = { ruleId: rule.id, level: rule.level, criterion: rule.criterion, source: rule.source } as TrippedFlag;
    expect(withMatches([old], st)[0].matched).toEqual(["I can't put weight on it"]);
  });

  it("reads first-person answers back in the second person, once each", () => {
    expect(youSaid("I can't put weight on it")).toBe("You can't put weight on it");
    expect(youSaid("My leg feels weak")).toBe("Your leg feels weak");
    expect(youSaid("Fever")).toBe("Fever");
    const a = flag("joint.septic", ["Fever"]);
    expect(reportedLines([a, { ...a, ruleId: "x" }])).toEqual(["Fever"]);
  });
});
