/** The question from Ollo a message answers (Nov 29 2026: the lock-screen meal check). */
import { parseAnswering } from "../../src/services/agent/tools/registry";
import { buildSystemPrompt } from "../../src/services/agent/prompt/system";

describe("answering", () => {
  it("accepts only a meal check for breakfast, lunch or dinner", () => {
    expect(parseAnswering({ kind: "meal_check", slot: "LUNCH" })).toEqual({ kind: "meal_check", slot: "LUNCH" });
    expect(parseAnswering({ kind: "meal_check", slot: "SNACK" })).toBeNull();
    expect(parseAnswering({ kind: "other", slot: "LUNCH" })).toBeNull();
    expect(parseAnswering(undefined)).toBeNull();
  });

  it("tells the model which meal was asked about, and only when there is one", () => {
    const withIt = buildSystemPrompt({ snapshotText: "x", answering: { kind: "meal_check", slot: "BREAKFAST" } });
    expect(withIt).toContain(`answering Ollo's question "Breakfast?"`);
    expect(withIt).toContain("mealType BREAKFAST");
    expect(buildSystemPrompt({ snapshotText: "x" })).not.toContain("answering Ollo's question");
  });
});
