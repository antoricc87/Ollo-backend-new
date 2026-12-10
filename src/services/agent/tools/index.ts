import { ToolRegistry } from "./registry";
import { getPlan, updatePlanTargets } from "./plan.tools";
import { getFavorites, getLoggingGaps, getMeals, getNutritionSummary } from "./nutrition.tools";
import { getActivity } from "./activity.tools";
import { getVitals } from "./vitals.tools";
import { getLabs } from "./labs.tools";
import { getRecords } from "./records.tools";
import { getCareTeam, listSubaccounts } from "./care.tools";
import { getInsurance } from "./insurance.tools";
import { getCarePlan } from "./careplan.tools";
import { forgetMemory, recallMemory, remember } from "./memory.tools";
import { bookAppointment, logMeal, logVital, messageCareTeam } from "./write.tools";
import { buildGroceryList, generateMealPlan, generateRecipe } from "./generation.tools";
import { getWorkouts, logWorkout } from "./workout.tools";
import { suggestMeal } from "./suggest.tools";
import { portionCheck } from "./portion.tools";
import { getMealPlan, saveMealPlan } from "./mealplan.tools";
import { editWorkout, editWorkoutPlan, generateWorkout, generateWorkoutPlan, moveWorkout, saveWorkoutPlan, updateTrainingProfile } from "./workoutplan.tools";
import { askFollowup, assessCheckin, continueAfterEscalation, endCheckin, getCheckins, recheckCheckin, recordCheckin, recordCheckinRoute, recordFollowup, resumeCheckin, startCheckin } from "./checkin.tools";
import { deleteFavorite, saveFavorite } from "./favorite.tools";
import { getWeekReview } from "./review.tools";
import { undoLastLog } from "./undo.tools";

/**
 * Everything the agent can do: read tools, memory tools, generation tools
 * (structured-output services, nothing persisted) and confirm-gated write
 * tools (proposal → user confirms in the app → commit). There is deliberately
 * no tool for diagnosis, medication or supplement advice — see prompt/system.ts.
 */
import { loadTools } from "./packs.tools";

export const registry = new ToolRegistry().register(
  getPlan,
  getMeals,
  getNutritionSummary,
  getLoggingGaps,
  getFavorites,
  getActivity,
  getWorkouts,
  getWeekReview,
  getVitals,
  getLabs,
  getRecords,
  getCareTeam,
  getInsurance,
  getCarePlan,
  listSubaccounts,
  startCheckin,
  recordCheckin,
  resumeCheckin,
  continueAfterEscalation,
  endCheckin,
  assessCheckin,
  getCheckins,
  askFollowup,
  recordFollowup,
  recheckCheckin,
  recordCheckinRoute,
  remember,
  recallMemory,
  forgetMemory,
  suggestMeal,
  portionCheck,
  generateMealPlan,
  getMealPlan,
  saveMealPlan,
  generateRecipe,
  buildGroceryList,
  logMeal,
  saveFavorite,
  deleteFavorite,
  logVital,
  messageCareTeam,
  bookAppointment,
  updatePlanTargets,
  logWorkout,
  generateWorkout,
  generateWorkoutPlan,
  editWorkout,
  editWorkoutPlan,
  saveWorkoutPlan,
  updateTrainingProfile,
  moveWorkout,
  undoLastLog,
  loadTools
);

export { ToolRegistry } from "./registry";
export type { Card, Proposal, ToolContext, ToolOutcome } from "./registry";
