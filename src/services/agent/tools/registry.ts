import { z, ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { ToolSpec } from "../llm/types";
import type { ClientContext } from "../context/snapshot";

/**
 * Typed tool registry. A tool is a zod-validated function over the existing
 * service layer. Tools never contain an LLM (analyzeMeal is the one service
 * that does, and it is called as a service). `risk` decides how the loop
 * treats the call:
 *   read     — runs immediately
 *   memory   — runs immediately, audited as a memory write
 *   write    — returns a proposal card; committed only after the user confirms
 *              (write tools land in slice 3)
 */

export type Card = { type: string; title?: string; data: unknown };

export type ToolContext = {
  patientId: string; // the authenticated patient — never from the model
  threadId: string | null;
  timeZone: string;
  today: string; // local YYYY-MM-DD
  /** Resolve a model-supplied subjectId (self or one of the patient's sub-accounts). */
  resolveSubject: (subjectId?: string | null) => Promise<{ id: string; name: string; isSelf: boolean }>;
  /** Phone-side data sent with this turn (HealthKit); null when not a user turn. */
  client?: ClientContext | null;
  /**
   * The person's own last messages in this thread, verbatim, newest last (R2, Oct 2026). A tool's
   * arguments are the model's summary of them, and a summary loses what a designer needs ("I played
   * soccer today", "at the end of the week") — tools that design from free text read these too.
   */
  userWords?: string[];
  /** A scheduled run (nobody is there to answer a question): designers decide instead of asking. */
  proactive?: boolean;
  /** The question from Ollo this turn answers (e.g. the lock-screen meal check) — see `Answering`. */
  answering?: Answering | null;
};

/**
 * What the person's message is an answer to, when Ollo asked first outside a
 * chat (Nov 29 2026: the missed-meal card — "Lunch?" → "pasta with peas").
 * Shared: the router loads the area, the prompt says what was asked, and the
 * tool that records the answer reads it (log_meal: the meal type).
 */
export type Answering = { kind: "meal_check"; slot: "BREAKFAST" | "LUNCH" | "DINNER" };

export const parseAnswering = (raw: unknown): Answering | null => {
  const a = raw as { kind?: unknown; slot?: unknown } | null;
  if (a?.kind === "meal_check" && (a.slot === "BREAKFAST" || a.slot === "LUNCH" || a.slot === "DINNER")) return { kind: "meal_check", slot: a.slot };
  return null;
};

/** The request as the model summarised it, plus their own words — what a designer should read. */
export const withTheirWords = (request: string | null | undefined, ctx: Pick<ToolContext, "userWords">): string | null => {
  const words = (ctx.userWords ?? []).filter((w) => w.trim());
  if (!words.length) return request ?? null;
  return `${request?.trim() ? `${request.trim()}\n` : ""}Their own words, newest last: ${words.map((w) => `"${w.slice(0, 600)}"`).join(" / ")}`;
};

export type ToolOutcome = {
  /** What the model sees. Keep it compact and factual. */
  result: unknown;
  /** Typed UI cards to render alongside the answer. */
  cards?: Card[];
  /**
   * Fixed copy that REPLACES the model's reply for this turn, and skips the
   * output classifier — there is nothing to judge in a string the code wrote.
   * For the one case where the words are not the model's to choose: the crisis
   * script when someone discloses self-harm mid-check-in (Sep 16 2026, after a
   * run where the model attributed the advice to the NHS, which publishes no
   * such criterion here). Use it only for copy assembled in the domain layer.
   */
  pinnedAnswer?: string;
  /**
   * What this read returned, as one plain statement built by code: the
   * person's own data with its date and the source's range, no adjectives.
   * Shown only when the output check rejects every wording of the model's
   * answer (`factsFallback`), so the reply of last resort is what was read
   * rather than a refusal. Never model-written, never advice.
   */
  facts?: string;
  /**
   * R3 "Ask" (docs/ollie-request-handling-plan.md, Oct 2026): the ONE way a tool asks something back.
   * The tool builds the question in code (`text`) and says how to carry on once it is answered
   * (`resumeWith`); the loop handles it the same for every tool — Ollie asks exactly it, at most one
   * question per turn, and on a proactive run (nobody to answer) the likeliest reading is taken instead.
   */
  question?: { text: string; resumeWith: string };
  /**
   * A write the card's own button performs ("Log it"). Prepared here from the
   * exact numbers the card shows; the loop stores it as a pending proposal
   * WITHOUT a proposal card and stamps its id on `cards[card]` as
   * `data.proposalId`, so one tap confirms it (POST /proposals/:id/confirm).
   * Before this (Sep 28 2026) the button sent a chat message, the model
   * re-analysed the food, a second card appeared and the user confirmed again
   * — two taps, and the logged numbers could differ from the card's.
   */
  prepared?: { toolName: string; input: unknown; proposal: Proposal; card?: number };
};

/** What a write tool prepares for the user to confirm. */
export type Proposal = {
  title: string; // "Log dinner"
  summary: string; // one line, shown to the model and the user
  preview: unknown; // tool-specific payload the card renders (and may edit)
};

export type ToolDef<S extends ZodTypeAny = ZodTypeAny> = {
  name: string;
  description: string;
  schema: S;
  /**
   * read      runs immediately
   * memory    runs immediately, audited as a memory write
   * generate  runs immediately; produces content (may call the LLM as a service)
   * write     `run` only PREPARES a proposal; `commit` performs it after the
   *           user confirms in the app (proposals.store.ts)
   */
  risk: "read" | "memory" | "generate" | "write";
  run: (ctx: ToolContext, input: z.infer<S>) => Promise<ToolOutcome & { proposal?: Proposal }>;
  commit?: (ctx: ToolContext, input: z.infer<S>, preview: unknown) => Promise<ToolOutcome>;
  /**
   * What this tool's cards are. "lookup" = data the model read to answer
   * (default for risk "read"); "result" = the thing the user acts on or asked
   * for (default otherwise). The loop shows lookup cards only in a turn that
   * produced no result card — the model checking today's intake before a
   * suggestion must not put a nutrition card above it (Sep 28 2026).
   */
  cardRole?: "lookup" | "result";
  /** Apply user edits to a stored preview before commit (e.g. portion sizes). Must validate. */
  applyPreviewEdits?: (preview: unknown, edits: unknown) => unknown;
  /**
   * Reverse what `commit` did, given its stored input and result (Oct 7 2026).
   * Returns one line saying what was removed. Lets the hands-free path save a
   * meal or workout at once and offer "say undo" instead of a confirmation.
   */
  undo?: (ctx: ToolContext, input: z.infer<S>, result: unknown) => Promise<{ undone: string }>;
};

export const cardRoleOf = (tool: ToolDef | null) => tool?.cardRole ?? (tool?.risk === "read" ? "lookup" : "result");

export const defineTool = <S extends ZodTypeAny>(def: ToolDef<S>): ToolDef<S> => {
  if (def.risk === "write" && !def.commit) throw new Error(`write tool ${def.name} needs commit()`);
  return def;
};

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();

  register(...defs: ToolDef[]) {
    for (const d of defs) {
      if (this.tools.has(d.name)) throw new Error(`duplicate tool ${d.name}`);
      this.tools.set(d.name, d);
    }
    return this;
  }

  get(name: string) {
    return this.tools.get(name) ?? null;
  }

  names() {
    return Array.from(this.tools.keys());
  }

  /** Tool specs in registration order (stable, so the prompt prefix caches); `only` = the turn's packs. */
  specs(only?: Set<string>): ToolSpec[] {
    return Array.from(this.tools.values()).filter((t) => !only || only.has(t.name)).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: jsonSchemaFor(t.schema),
    }));
  }

  /** Validate + run. Errors are returned as data so the model can recover. */
  async execute(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolOutcome & { ok: boolean; error?: string; proposal?: Proposal; input?: unknown }> {
    const tool = this.get(name);
    if (!tool) return { ok: false, error: `unknown tool ${name}`, result: { error: `unknown tool ${name}` } };
    const parsed = tool.schema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const error = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      return { ok: false, error, result: { error: `invalid input — ${error}` } };
    }
    try {
      const out = await tool.run(ctx, parsed.data);
      return { ok: true, input: parsed.data, ...out };
    } catch (e: any) {
      const error = e?.message ?? String(e);
      console.error(`agent tool ${name} failed`, e);
      return { ok: false, error, result: { error: `tool failed — ${error}` } };
    }
  }
}

const jsonSchemaFor = (schema: ZodTypeAny) => {
  // `as any`: zod-to-json-schema 3.25's generic recursion trips TS2589 on our nested schemas.
  const js = zodToJsonSchema(schema as any, { $refStrategy: "none", target: "openApi3" }) as Record<string, unknown>;
  delete js.$schema;
  return js;
};

/* ----------------------------- shared schemas ---------------------------- */

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const dayString = z
  .string()
  .regex(DAY_RE, "use YYYY-MM-DD")
  .describe("Local calendar day, YYYY-MM-DD");

export const dateRange = z.object({
  from: dayString.optional().describe("Start day (inclusive). Defaults to `to`."),
  to: dayString.optional().describe("End day (inclusive). Defaults to today."),
});

export const subjectField = z
  .string()
  .optional()
  .describe("Sub-account id to act for someone else in the family. Omit for the user themself.");

/** Clamp a requested range to at most `maxDays`, ending today by default. */
export const clampRange = (r: { from?: string; to?: string }, today: string, maxDays = 31) => {
  const to = r.to && r.to <= today ? r.to : today;
  const minFrom = shiftDay(to, -(maxDays - 1));
  const from = r.from ? (r.from < minFrom ? minFrom : r.from > to ? to : r.from) : to;
  return { from, to, next: shiftDay(to, 1), clamped: !!r.from && r.from < minFrom };
};

/** Validate an (edited) input for a tool without running it. */
export const validateInput = (tool: ToolDef, rawInput: unknown) => tool.schema.safeParse(rawInput ?? {});

export const shiftDay = (day: string, delta: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
};
