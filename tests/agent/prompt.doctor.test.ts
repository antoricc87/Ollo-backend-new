import { buildSystemPrompt } from "../../src/services/agent/prompt/system";

describe("Ollie's prompt when an Ollo doctor has a check-in from the conversation", () => {
  it("adds the section, naming the doctor and pointing to the doctor's conversation", () => {
    const p = buildSystemPrompt({ snapshotText: "S", doctor: [{ about: "Abdominal pain", doctor: "Dr. Rossi", status: "with" }] });
    expect(p).toContain("## An Ollo doctor has one of their check-ins (in this or another conversation)");
    expect(p).toContain("Abdominal pain: Dr. Rossi has it");
    expect(p).toContain("do not offer to book or to ask a doctor");
  });
  it("mentions the visit summary only once the visit is finished", () => {
    expect(buildSystemPrompt({ snapshotText: "S", doctor: [{ about: "Headache", doctor: "Dr. Rossi", status: "with" }] })).not.toContain("visit summary,");
    expect(buildSystemPrompt({ snapshotText: "S", doctor: [{ about: "Headache", doctor: "Dr. Rossi", status: "done" }] })).toContain("or the visit summary,");
  });
  it("absent otherwise, and on a job-triggered run", () => {
    expect(buildSystemPrompt({ snapshotText: "S" })).not.toContain("An Ollo doctor has");
    expect(buildSystemPrompt({ snapshotText: "S", proactive: "x", doctor: [{ about: "H", doctor: null, status: "waiting" }] })).not.toContain("An Ollo doctor has");
  });
});
