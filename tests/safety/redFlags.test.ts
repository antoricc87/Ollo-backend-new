import { detectRedFlag } from "../../src/services/agent/safety/redFlags";

/**
 * Airway / face swelling (Dec 19 2026). Before, "my lips are swollen", "my
 * mouth is swollen", "swollen lips after dinner" and "my throat feels tight"
 * reached the model unscreened. The SHOULD NOT block matters as much: a
 * swollen eye, ankle, leg or gland is not this.
 */
describe("detectRedFlag — lips / mouth / tongue / throat / face swelling", () => {
  it.each([
    "my mouth is swollen",
    "my lips are swollen",
    "swollen lips after dinner",
    "my throat feels tight",
    "my throat feels really tight",
    "my throat is closing up",
    "my tongue is swelling up",
    "tongue feels swollen",
    "the tongue is swollen",
    "my face is swelling",
    "swollen face",
    "my face and lips are swollen",
    "my lips feel puffy",
    "lips swelling",
    "swelling in my throat",
    "ho le labbra gonfie",
    "mi si sono gonfiate le labbra",
    "lingua gonfia",
    "mi si chiude la gola",
    "la gola è stretta",
  ])("flags %s", (t) => {
    expect(detectRedFlag(t)?.category).toBe("breathing");
  });

  it.each([
    "my eye is swollen",
    "swollen eye",
    "swollen eyelids",
    "puffy eyes this morning",
    "my face is puffy in the morning",
    "swollen ankles",
    "my legs are swollen",
    "my knee is swollen",
    "swollen glands in my neck",
    "my mouth hurts and my ankle is swollen",
    "my throat is sore",
    "my throat is dry",
    "sore throat and tight hamstrings",
    "my lips are dry and cracked",
    "occhio gonfio",
    "caviglie gonfie",
    "mal di gola",
    "what are the signs of a swollen throat",
  ])("does not flag %s", (t) => {
    expect(detectRedFlag(t)).toBeNull();
  });

  it("keeps the earlier phrasings", () => {
    expect(detectRedFlag("my tongue is swelling")?.category).toBe("breathing");
    expect(detectRedFlag("throat closing")?.category).toBe("breathing");
    expect(detectRedFlag("I can't breathe")?.category).toBe("breathing");
  });
});
