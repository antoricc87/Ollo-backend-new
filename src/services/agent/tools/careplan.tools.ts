import { z } from "zod";
import { CarePlanService } from "../../careplan/carePlan.service";
import { activeAdvice, isActionable } from "../../careplan/carePlan.domain";
import { defineTool } from "./registry";

/**
 * get_care_plan (Dec 10 2026) — the next steps their Ollo doctor gave them at a
 * recent visit, read-only. Meal plans and workouts already apply the
 * NUTRITION advice and the ACTIVITY restrictions in code (a restriction is a
 * hard limit); this tool lets Ollie say so and answer questions about them.
 */
export const getCarePlan = defineTool({
  name: "get_care_plan",
  description:
    "The next steps their Ollo doctor gave them at recent visits (last 90 days): nutrition advice and activity restrictions in force, warning signs to watch for, follow-ups, referrals, tests and medications, each with whether they confirmed it. Use before a meal plan or workout when they mention a recent visit, and when they ask what the doctor told them. Read-only: nothing is applied from here.",
  schema: z.object({}),
  risk: "read",
  async run(ctx) {
    const now = new Date();
    const records = await CarePlanService.recentRecords(ctx.patientId, now);
    const advice = activeAdvice(records, now);
    const visits = records.map((r) => ({
      consultId: r.consultId,
      from: r.clinicianName ? `Dr. ${r.clinicianName.trim().split(/\s+/).slice(-1)[0]}` : "Your doctor",
      signedOn: r.signedAt.toISOString().slice(0, 10),
      steps: r.items.filter(isActionable).map((i) => ({ ...i, answer: r.done.has(i.id) ? "confirmed" : r.dismissed.has(i.id) ? "not now" : "not answered yet" })),
    }));
    return {
      result: {
        visits,
        nutritionInForce: advice.nutrition,
        activityRestrictions: advice.restrictions,
        warningSigns: advice.warningSigns.map((w) => ({ from: w.from, text: w.text })),
        note:
          "These are their doctor's words, not yours: quote them, never add to or reinterpret them, never give medication advice. Meal plans and workouts already follow nutritionInForce and never include anything an activity restriction says to avoid — say so when you make one. If they describe something on the warningSigns list, start a check-in. If a follow-up has come and they say it is not better or worse, offer to start a check-in; a doctor request from it goes back to the same doctor. Confirming a step happens on the visit's Next steps in the app — point them there.",
      },
    };
  },
});
