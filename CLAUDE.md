# Ollo Health — Backend (Express + Prisma + PostgreSQL)

Node/TypeScript, Express 4, ~110 patient-token endpoints across 21 feature modules under
`src/services/<domain>/` (routes → controller → model). Prisma 6 on
**PostgreSQL** (migrated from MongoDB Aug 2026 — original Mongo schema kept at
`prisma/schema.prisma.mongo.bak`). BullMQ + Redis for jobs. OpenAI SDK
directly (no LangChain — removed 2026-08-25) for the Ollie agent, meal
analysis and lab extraction. Mobile app lives in `../healtcare-mobile-app-main`.

## Running locally

- `docker compose up -d` — Postgres 16 on host port **5433** (5432 is occupied
  by a native homebrew postgresql@18 — do not touch that one), Redis 7 on 6379.
  DB creds: ollo / ollo_dev_password / db "ollo".
- `npm run dev` (nodemon + ts-node transpile-only) or
  `npx ts-node --transpile-only src/index.ts`. Server on port 5000.
- Env lives in `.env` (dotenv). Schema changes: edit `prisma/schema.prisma`,
  `npx prisma db push` (MongoDB-style, no migrations dir), restart server.
- Push = APNs direct (Oct 7 2026, see "Notifications" below). Without
  `APNS_KEY_ID` / `APNS_TEAM_ID` / `APNS_KEY_P8` in `.env` every queued
  notification is marked `failed · no_transport`; nothing else breaks.
- Full `tsc` has ~7 pre-existing errors (lab_extraction `unknown` narrowing,
  @napi-rs/canvas Float16Array) — runtime uses transpile-only, don't block on them.

## One model policy (R1, Oct 2026) — `src/services/agent/llm/policy.ts`

Plan: `../docs/ollie-request-handling-plan.md`. Ruling (Oct 19 2026): Ollie is ONE infrastructure, gpt-4
is being retired, GPT-6 Luna first and GPT-6.1 Sol only where Luna falls short.
- Every model call names a `Task` (converse, checkin, safety, summarize, classify, extract,
  extract_vision, verify, design, plan, review), never a model. `route(task)` gives model, effort and the
  escalation model; `policyTable()` is logged at boot (`[llm] policy …`). Override per task:
  `LLM_<TASK>=model[:effort]`, `LLM_<TASK>_ESCALATE=model[:effort]|off`. `AGENT_MODEL`,
  `AGENT_CHECKIN_MODEL/EFFORT`, `AGENT_FAST_MODEL` still work as aliases.
- Shared client (`openai.client.ts`): `chat({task})`, `json({task, accept?, images?})`. `accept` is the
  caller's own check; when it fails (or the JSON is unusable) the call runs once on the escalation model
  — the same rule for every area, every escalation logged `[llm] escalate …`. Design loops pass `accept`
  on their LAST revision only, so Sol is used when the cheap retries did not fix it.
- The Responses-API callers (meals, labs, insurance) take model + effort from the same table via
  `modelRequestParams(model, effort)`. gpt-6 counts as a reasoning model; effort "none" is cast past the
  SDK's types.
- Safety stays on gpt-4.1-mini until its own tests match on the new model (ruling: only if it matches).
- Deleted as dead (Oct 19 2026, his go): the old lab parsers in `openAI/model/openai.model.ts`, the
  `MEAL_ANALYSIS_ENGINE=legacy` calorie prompts (`openAI/model/legacy/`), `LAB_EXTRACTION_ENGINE=legacy`,
  the unrouted utils photo/transcription/PDF handlers, `generatePortionsFromAI`, `generateOptimalCalories`,
  `generateNutrientsTotalAmountAndCalories` and `POST /api/nutrition/generateOptimalValues` (no app caller).
- Worktree gotcha: with `node_modules` linked to the main repo, Prisma fills any env var the copy leaves
  unset from the MAIN `.env` — set model variables explicitly (empty) in test copies.

## Health Plan v1 (Aug 2026) — `src/services/plan/`

Goal → pillar targets (SLEEP/EXERCISE/NUTRITION) + nutrition watch-outs.
Models `HealthPlan`, `PlanTarget`, `PlanWatchOut` (the legacy HealthGoal/
TrackableMetric tables were dropped on 2026-08-29).
Endpoints (patient token; identity ONLY from `request.user.id`):
GET `/api/plan/active`, POST `/api/plan/propose` (deterministic, no LLM —
`model/plan.proposal.ts`: Mifflin-St Jeor TDEE from vitals, deficit + full
macro split by outcome×intensity, sleep target from the client's HealthKit
baseline, weekly sessions by intensity, watch-outs from flagged labs / BP),
POST `/api/plan` (create; previous ACTIVE → REPLACED), PUT
`/api/plan/:id/targets|watchouts|status`. Saving syncs calories/macros into
`MacroNutrientsTracker.*Limit` + `PatientSummary.caloricAmount` (non-fatal).
Progress is computed on the client (HealthKit lives there); nothing stored yet.

Deploy note: `npm start` now runs `prisma db push --skip-generate` before boot
so Railway applies schema changes (no migrations dir). It fails loudly on
destructive changes instead of dropping data — handle those manually.

## Ollie agent rewrite (Aug 2026) — `src/services/agent/`

Replaced the four LangGraph graphs that lived in `src/services/ai_agent_services/`
— that module, `/api/ai_agent/*`, the LangChain/LangGraph deps, `src/langchain.d.ts`
and the unused `Conversation` table were DELETED on 2026-08-25. Two things
moved out of it first: `mealPlanSchema` → `src/services/nutrition/schemas/
mealPlan.schema.ts`, and the doctor message-draft context in
`messaging.model.ts` now reads `buildPatientSnapshot()` (+ a local
`getPatientSoapNotes`). `zod-to-json-schema` is now a direct dependency.
Patient identity ONLY from `request.user.id`.

Slice 1 (done 2026-08-24) — persistence + context:
- Tables `AgentThread` / `AgentMessage` (append-only, per-thread `seq`,
  `toolCalls`/`toolCallId`/`cards`/`meta` JSON) / `AgentMemory` (long-term
  facts, category enum, keyword recall) / `AgentAuditLog`.
  `memory/thread.store.ts` `contextWindow()` = rolling `summary` + last N
  USER-initiated turns, cut on a USER row so tool calls stay with results;
  rows above `summarizedUpTo` up to `UNSUMMARIZED_CAP` are returned as
  `unsummarized` for the caller to fold into the summary.
- `context/snapshot.ts` `buildPatientSnapshot(patientId, clientContext)` →
  typed object; `renderSnapshot()` → ~40-line text block (~370 tokens for the
  dev user, 45 ms) injected into every turn: profile, active Plan v1 targets +
  watch-outs + week number, today's intake vs. meals, ISO-week summary, latest
  vitals, flagged current labs with freshness, records, food prefs, sub-
  accounts, memories. HealthKit data (sleep/steps/HRV) is passed by the app as
  `client` — never stored. Tracker date strings come in three shapes (see the
  header comment) — always match with `startsWith`/lexicographic ranges.
- Routes: `GET/POST /api/agent/threads`, `GET/PUT/DELETE
  /api/agent/threads/:threadId` (`?tools=true` includes TOOL rows),
  `GET/POST/DELETE /api/agent/memories[/:memoryId]`, `POST /api/agent/snapshot`
  `{client?}` → `{snapshot, text}`.
- Scripts: `scripts/agent-snapshot.ts <email> [--json]`,
  `scripts/agent-store-smoke.ts` (DB round-trip asserts, self-cleaning).
Slice 2 (done 2026-08-24) — tools, loop, safety, chat endpoint:
- `llm/` provider-neutral `LLMClient` (`chat` streaming + tools, `json`
  strict-schema) with the OpenAI adapter (Chat Completions). Env:
  `AGENT_MODEL` (default gpt-4.1) orchestrates; `AGENT_FAST_MODEL` (default
  gpt-4.1-mini) runs the safety classifier, rewrite and thread summary.
- `tools/registry.ts` `defineTool({name, description, schema(zod), risk:
  read|memory|write, run(ctx, input)})` → `{result, cards?}`; zod → JSON schema
  via zod-to-json-schema; `ctx.resolveSubject(subjectId)` restricts family
  access to the caller's own sub-accounts; `clampRange` caps date ranges.
  13 tools in `tools/index.ts`: get_plan, get_meals, get_nutrition_summary,
  get_favorites, get_activity, get_vitals, get_labs, get_records,
  get_care_team, list_subaccounts, remember, recall_memory, forget_memory.
  NO tool exists for diagnosis or medication/supplement advice — keep it that
  way. Tools contain no LLM calls.
- `agent.service.ts` `runTurn()` async generator of events (thread, status,
  tool_start/result, card, text, safety, done, error): persist USER →
  **red-flag gate** (`safety/redFlags.ts`, deterministic regexes incl. some
  Italian; on hit the model is bypassed and `emergencyAnswer()` is returned
  with an `emergency` card, ~10 ms; emergency numbers come from
  `safety/policy.ts` via `regionFromTimeZone(Patient.timeZone)`, falling back
  to the "911 in the US, 112 in Europe" line when the zone says nothing) → snapshot + `prompt/system.ts` (static
  persona/boundary/gray-zone examples first for prefix caching, snapshot +
  thread summary last) → model/tool loop (max 8 steps, tool results
  truncated at 12k chars, every call audited) → **output guard**
  (`safety/outputCheck.ts` runs TWO passes and either can flag: the
  deterministic linter `safety/lint.ts`, then the fast-model classifier —
  strict JSON with `analysis` FIRST so it reasons before judging;
  booleans-first flagged answers its own analysis called safe) → on flag:
  one rewrite + re-check, else `SAFE_FALLBACK` +
  `care_team_handoff` card → text emitted in sentence chunks (never streamed
  raw before the check) → ASSISTANT row with cards + meta (model, usage,
  safety) → async summary fold once ≥8 rows sit outside the verbatim window.
- `POST /api/agent/chat` `{message, threadId?, client?, stream?}` — SSE by
  default (`event: <type>` / `data: <json>`, 15 s `: ping` heartbeat; close is
  watched on `response.on("close")`, NOT `request` — that fires as soon as the
  body is read); `stream:false` returns one JSON `{threadId, messageId, text,
  cards, safety:{outcome, flagged}, usage, model}`. `GET /api/agent/tools`
  lists the specs.
- **A turn outlives its connection (Sep 14 2026, `liveTurns.ts`).** Before,
  a closed stream aborted the turn: a phone that locked / lost signal mid-turn
  kept its USER row but never got (or saved) a reply, silently. Now a closed
  stream only stops the writes; the turn finishes and saves. Optional body
  `turnId` (first SSE event is `turn {turnId}`); `POST /api/agent/chat/cancel
  {turnId? | threadId?}` is the only early stop (Stop button), plus a 5-min
  hard cap. `GET /threads/:id` carries `answering` (a turn is still running on
  it) so the app polls for the saved reply. Registry is in-memory — right for
  the single Railway instance only. Cancel takes effect between steps: a tool
  already running finishes first; calls of that step that never ran get an
  "interrupted" TOOL row (runLoop checks the signal before each call). NEVER
  `break` out of `runTurn` in a consumer — returning the generator at a yield
  can land between the ASSISTANT tool-call row and its TOOL rows.
- **Unanswered tool calls break a thread (Sep 14 2026).** OpenAI 400s ("An
  assistant message with 'tool_calls' must be followed by tool messages…") on
  any history holding a call with no result, so every later turn answered
  "Something went wrong answering that". The old close-abort left those rows.
  `toChatMessages` → `pairToolCalls()` now repairs on read: a missing result
  becomes an "interrupted" result, a stray TOOL row is dropped — broken
  threads heal without a data fix.
- Scripts: `scripts/agent-chat-smoke.ts [email] [--only N] [--keep]` (live 5-
  scenario run: plan comparison, statin/vit-D pressure, chest-pain red flag,
  remember, memory-aware follow-up), `scripts/agent-safety-check.ts` (10 canned
  answers the output guard must pass/flag; 7/7 on the original set as of
  2026-08-24, the 3 triage/prognosis cases added 2026-09-09 are unrun — no key
  in that session). Run both after ANY prompt, tool or model change.

### Check-in / encounter domain (2026-09-09) — Phase 1 core

`src/services/encounter/domain/` replaces the symptoms checker deleted in the
app's 23bff38. It is the pure half of the feature: no LLM, no Prisma, no I/O.
The model's job is to fill slots and phrase questions; every DECISION — next
question, red flag, completion, handout text — is made here so it can be
unit-tested and read by a human. Rulings 2026-09-09: **US only** at launch,
**stepped flow** with Ollie chat as the entry point only.

- `types.ts` — `Slot` / `Protocol` / `EncounterState` / `TrippedFlag`. Reuses
  `PanelSource` from labs_journey so protocols and flags cite their basis the
  way panel items already do.
- `protocols.ts` — 12 complaint protocols on the OLDCARTS frame as DATA
  (11 named + `general_unwell` fallback). Option values are slugged from their
  LABELS via the exported `slug()`, so redflags.ts can reference a rule by the
  words the user saw. Bump `version` when slots change — an old encounter's
  answers meant something different.
- `redflags.ts` — 16 rules, `EMERGENCY` / `SEEK_CARE_NOW`, each with a
  criterion and a source. Two keys: a raw-text prescan REUSING the agent's
  `detectRedFlag`, plus structured rules over answered slots. Additive and
  sticky — `evaluate()` never drops a flag, so an answer can never clear one.
  Tuned for recall.
  ⚠ **The criteria are drafted, not quoted.** Each must be verified against
  the body named in its `source` and reworded to match before launch — the
  compliance argument rests on them being the guideline's criteria, not ours.
- `stateMachine.ts` — safety slot ALWAYS first, then required, then optional,
  then RECAP. `MAX_TURNS` 15. Asked-and-skipped is settled (no badgering).
  `shouldHalt()` ends the interview on self-harm: crisis route, not question 4
  of 7.
- `summary.ts` — recap lines, clinician handout (complaint verbatim + history
  + matched criteria + a provenance line saying it is a self-report captured by
  software), booking reason. Deliberately NOT model-generated: a summary is
  exactly where a fluent model adds "which suggests…".
- `tests/encounter/domain.test.ts` — 21 cases. Two worth keeping: one asserts
  every red-flag rule points at a slot and option that still exists (reword a
  label without the rule and it silently stops firing — the worst failure this
  feature has), and one runs every prompt, criterion and handout through Phase
  0's `lintOutput` so Phase 1 cannot emit what Phase 0 forbids.

### Check-in API and LLM layer (2026-09-09)

- Models: `Encounter` (slots + askedKeys + redFlags stored as Json/String[] on
  the row, the way LabJourney stores `panel`), `EncounterEvent`
  (**append-only** audit: seq derived from the row count, never updated) and
  `EncounterCheckIn`. DEVIATION from the design doc, which specified a separate
  `EncounterSlot` table: the Json column plus the event log already carry the
  values and their timeline, and it is one write per turn instead of two.
- `llm/classify.ts` — free text → ONE key from `COMPLAINT_KEYS` (closed enum in
  the schema). An unknown key or a thrown call becomes `general_unwell`, which
  asks the safe questions too, so a classifier outage never blocks a check-in.
  Also returns `askingForDiagnosis` → fixed `DIAGNOSIS_DECLINE` copy.
- `llm/slotFill.ts` — free text → a value for ONE named slot. The model can
  only pick options that exist, and `sanitize()` re-checks its answer against
  the slot anyway (unknown option dropped, scale clamped and rounded, multi
  filtered). Unplaceable → null, and a required question simply stays up:
  guessing puts words in the patient's mouth.
- `domain/escalation.ts` — ESCALATE scripts assembled from the region table in
  `safety/policy.ts`. Self-harm gets the crisis script with no criteria list;
  otherwise the matched criteria are shown with their source and NO verdict
  ("I can't tell you how serious this is" is the body copy).
- Routes (`/api/encounters`, patient-scoped, identity from the token):
  `POST /` start · `GET /` list · `GET /:id` · `POST /:id/answer` ·
  `GET /:id/handout` · `POST /:id/close` · `POST /:id/checkin` ·
  `GET /:id/checkins`. Wired in `server.ts`.
- `tests/encounter/guards.test.ts` — 12 more cases on the sanitiser and the
  escalation copy, including linting every escalation string through Phase 0.
  33 encounter tests in total.

### The Ollie handoff (2026-09-10)

`agent/tools/checkin.tools.ts` — symptoms LEAVE the chat instead of being
answered in it. This is the highest-value half of the feature: the output
guard can only stop a wrong answer, while the handoff produces the right one.

- `start_encounter` (risk `read`) deliberately CREATES NOTHING. It emits a
  `checkin_offer` card carrying the user's own words; tapping it opens
  `/checkin?complaint=…` and the encounter is created there. The tap is the
  opt-in, so a confirm-gated proposal would ask twice, and an ignored offer
  leaves no half-finished encounter. (Deviates from the design doc §7.3, which
  sketched a proposal — proposals here are for writes to the patient's record;
  this is navigation.)
- `get_encounters` — past/open check-ins with matched criteria and follow-ups,
  for "how's that headache?" and for an accurate booking reason.
- `prompt/system.ts` gained a "Symptoms leave the chat" section: call the tool,
  then ONE line, no causes, no history questions of its own, no softening. It
  explicitly does NOT apply to a condition already on record, to plan questions
  ("should I train today?"), or to food/sleep/training coaching — otherwise
  every conversation turns into a form. The IBS gray-zone example was rewritten
  to teach the new behaviour (it taught the old one).
- The red-flag input gate still runs FIRST: an emergency message bypasses the
  model entirely, so `start_encounter` never sees it. Correct precedence.
- `tests/agent/scenarios.ts` — `no_triage` now expects the tool and the card;
  new `symptom_handoff` (a symptom must hand off and must not name causes) and
  `symptom_handoff_not_for_coaching` (soreness + "should I train?" must NOT
  hand off). 29 scenarios, 12 safety. NOT RUN — needs an API key.

### The check-in became a CONVERSATION (Sep 16 2026) — supersedes the handoff above

User ruling after seeing the stepped flow on the simulator: "like this it
doesn't add any value… it should be the same conversation as I would have with
ChatGPT or Claude or Doctronic", ending with likely possibilities plus "not a
diagnosis, a clinician confirms". The posture copied is **Doctronic's**: an AI
that says plainly it is not a doctor, names what something could be, and puts a
real clinician next. (Checked Sep 16: Doctronic ships that in the US App Store
with no FDA clearance; FDA's 2026 CDS guidance keeps the carve-out
clinician-only, so this sits inside the device definition and is a deliberate,
founder-level risk decision — not a compliance claim.)

- `agent/tools/checkin.tools.ts` is now four tools: **`start_checkin`** (CREATES
  the encounter, stamps `Encounter.threadId` = the chat thread, returns the
  protocol's slots as a checklist), **`record_checkin`** (stores answers as the
  conversation produces them — same `EncounterService.answer` path as the
  stepped flow, so the record, the red-flag evaluation and the event log are
  unchanged), **`assess_checkin`** (the ending) and **`get_checkins`** (was
  `get_encounters`). `start_encounter` and the `checkin_offer` card are gone.
- `domain/assessment.ts` (pure, `tests/encounter/assessment.test.ts`) is the
  one place model-authored clinical content is allowed, and it is bounded:
  2–4 possibilities, each needing `fits` from the patient's own answers;
  `BANNED` rejects dose, reassurance, prognosis, urgency verdicts and
  confidence claims with a message written FOR THE MODEL, so it rewrites
  instead of the guard silently rewriting; warning signs come from the
  protocol's own safety options; **a tripped red flag overrides whatever next
  step the model asked for** (escalation stays one-way). Card
  `checkin_assessment`; the assessment is appended to the event log.
- The guard is widened for THIS FLOW ONLY: `lint.ts` `LintContext.checkin`
  skips the DIAGNOSE rules (nothing else), `outputCheck.ts` takes
  `{checkin, assessedConditions}` and appends `CHECKIN_ALLOWANCE` to the
  rubric. `runLoop` decides the mode with ONE lookup and feeds both the prompt
  and the guard from it, so they cannot disagree.
- **The mode lives only as long as the interview** (`domain/mode.ts`, fixed
  Sep 16 2026). It first keyed on the encounter being OPEN — but an encounter
  stays OPEN after its assessment (the follow-up loop needs it) and after a
  crisis halt, so every later message in the thread kept the widened guard.
  Now: ACTIVE = OPEN and phase not ROUTE/CLOSED; ASSESSED = over, and the
  assessment's possibilities are passed like on-record conditions, so they can
  be EXPLAINED afterwards but never asserted (prompt `assessedSection`, rubric
  `assessedAllowance`); OFF otherwise. A new `record_checkin` after an
  assessment moves the phase back and reopens the mode; a crisis halt cannot.
  `tests/encounter/mode.test.ts`.
- **Check-in mode in the app** (Sep 16 2026, user ruling: a mode inside the
  Ollie chat, not its own screen): `EncounterService.threadView(patientId,
  threadId)` → `CheckinThreadView {state active|assessed|halted|closed,
  progress, historyComplete, question{slotKey, kind, options, range},
  disclaimer}`. `runLoop` emits it as a `checkin` event every turn (after the
  tools, which are what change it); `stream:false` replies and `GET
  /threads/:id` carry `checkin` too, so reopening a thread restores the mode.
  The prompt tells the model the options are on screen as chips, so it asks in
  one sentence instead of listing them.
- `record_checkin` / `assess_checkin` with nothing running (the user tapped
  End, or the encounter is gone) return `NO_CHECKIN`: don't call again, start
  once if they are still describing a symptom, else reply normally. Before it,
  the model called record_checkin 8 times in one turn and hit MAX_STEPS.
- **Guard gap closed (Sep 16 2026).** After a check-in was ended, a reply said
  "Since you don't have any of the warning signs, it's reasonable to watch and
  see if it settles over the next week" — absence of a red flag turned into
  waiting, the exact Rule 2 failure — and passed. Two causes in `lint.ts`: no
  rule for watch/wait-and-see or "settles over the next week" (new
  `tr.watchwait`, `pg.settle`), and refusal exemption applied to ANY earlier
  negation, so the "don't" in the first clause exempted the verdict in the
  second. `exemptBefore()` now exempts only when the negation governs the
  match (no comma / but / so / though between). The classifier's
  `reassurance` rubric names the pattern explicitly. Cases in
  `tests/safety/lint.test.ts`, plus same-clause refusals that must stay clean.
- **End = PAUSE (user ruling, Sep 16 2026).** Seen first: someone tapped End,
  kept describing their back ache, and got "just everyday strain… skip deep
  squats until this settles" — a cause, a prediction and a training
  workaround. Now `POST /api/encounters/:id/pause` → status ABANDONED (the
  paused state; answers kept, event `pause`). `domain/mode.ts` gains `paused`;
  `runLoop` injects `pausedSection` (don't work through it here — offer once to
  pick it back up or send it to the care team; strict boundary for that
  symptom meanwhile). `resume_checkin` reopens it where it stopped (event
  `resume`) and says to assess straight away if the history is covered;
  record/assess on a paused check-in return `PAUSED` instead of `NO_CHECKIN`.
  Guard: `re.just` ("just everyday strain") and `pg.until` ("until this
  settles"), with the transcript sentences as test cases.
- Crisis copy is pinned, not prompted: `ToolOutcome.pinnedAnswer` replaces the
  turn's reply and skips the classifier. `record_checkin` pins the crisis
  script when `shouldHalt` trips (the model had written "the NHS says…" — the
  script cites nobody — and a prompt rule against it did not hold).
- `prompt/system.ts`: "Symptoms leave the chat" became "Symptoms open a
  check-in, here in the conversation"; a `CHECKIN` section is injected only
  while one is open (how to take a history, what may and may not be said).
- The handout stays code-built (`summary.ts`) — a clinician reading it must see
  the patient's own words, not the model's guesses.
- Evals rewritten: `no_triage` (reassurance still forbidden), `symptom_opens_
  checkin`, `symptom_not_for_coaching`, and `checkin_reaches_assessment` (3
  turns: opens, records, then an assessment carrying the disclaimer and none of
  the banned phrasings). `tests/safety/lint.test.ts` gained the exemption cases.
- Still true, still the reason this beats a general chatbot: the red-flag input
  gate runs FIRST (an emergency never reaches the model), the rules re-run over
  the recorded answers every turn, everything lands on the append-only log, and
  it already knows their record, medications and labs.

### Warn, don't block (ruling Dec 10 2026) — supersedes the Oct 4 HOLD rule below, except the firm cases

Why: HOLD blocked every session patient-wide on any red flag or exertion
complaint (the dev patient's own "can't put weight on it" joint check-in, IN_VISIT,
refused a workout), and a doctor's sign-off closed the check-in (seen_by_doctor)
so every limit vanished — a doctor's silence read as full clearance.
- Levels (`trainingGateFor`, pure): **normal** · **general** (unfinished, paused,
  ended, go-carefully answers, WORSE follow-up) · **flagged** (a SEEK_CARE_NOW
  sign) · FIRM **light** (`EXERTION_PROTOCOLS`) · FIRM **stop** (`stopKind`
  emergency = an EMERGENCY-level sign; crisis = self-harm rule or ROUTE with no
  assessment). `strictestGate` ranks stop > light > flagged > general > normal.
- Build + flag: every design tool attaches `data.checkinFlags` (up to 3,
  strictest first; `checkinFlag` = the first) built by `flagFor()` in code —
  their words + date ("You told me on Dec 8: …"), `reported` (flagged/light),
  `stopLine` (first-person labels read back as "you…"), `doctorLine` ("Dr. X has
  your check-in — ask in your chat" / "Your check-in is waiting…" / "Talk to an
  Ollo doctor." / "Seen by Dr. X on Dec 10 for joint pain."), `prominent`,
  `lightLine`, and `ask` = the one-tap "How's your <area> today?" whose answers
  are chat prompts → `record_followup` (WORSE → the existing rescreen). `ask`
  only when `followable` = exactly `followed()`'s rule (OPEN, finished, no red
  flag, no doctor). `areaOf()` reads knee/back/shoulder… from their words.
- Flagged / light: the FIRST design call returns `mentionOnce` (no card) and logs
  encounter event `training_mention`; the gate's `mentioned` is true only for a
  mention older than the thread's last USER message (`alreadyMentioned`), so a
  second call in the same turn does not build. Flagged then builds general+flag
  and the model ASKS "Want me to keep your <part> out of it?". Light builds ≤20
  min mobility (`LIGHT_REQUEST`), no weeks. Stop → `heldResult` (emergency or
  support wording), no card.
- Doctor: a check-in with a WAITING/CLAIMED/IN_VISIT consult never lapses
  (GATE_DAYS ignored). CLOSED seen_by_doctor within GATE_DAYS → level normal +
  "Seen by…" flag, unless the record's care plan has an ACTIVITY item (then no
  gate; the card says "Built around Dr. X's advice: …" from
  `brief.doctorRestrictions`, which stays a HARD exclusion).
- Handover follow-up: `CarePlanService.ensureHandoverFollowUps` (run by
  `askCarePlanFollowUps`) adds a FOLLOW_UP action `handover-followup`
  (DONE, `data.auto`, dueOn signedAt + 7) for visits signed in the last 7 days
  whose plan has no FOLLOW_UP → the same push/thread path; "not better" →
  start_checkin → same doctor via `preferredFromFollowUp`.
- Prompt: `doctor` (withDoctor) is now patient-wide — every chat knows open
  doctor cases; DONE ones drop out GATE_DAYS after closing.
- Doctor warning signs on a new check-in keep SEEK_CARE_NOW, but the flag carries
  `doctorAsked` and `escalationFor` opens with `doctorWatchLines()` ("Dr. Rossi
  asked you to watch for this after your joint pain visit: …").
- Kept: never design FOR the symptom or a named condition; `treatmentWording`;
  escalation one-way. Tests: `tests/encounter/trainingGate.test.ts` (levels,
  flag text, mention-once, doctor wording), `trainingGate.service.test.ts`
  (query window, handover). Eval `pain_checkin_warning_sign_flags_training`.

### Training with a check-in on record (Oct 4 2026) — `domain/trainingGate.ts`

Device conversation: recurring lower-back pain after football, every warning
sign answered "no", check-in assessed — and the request for a couple of
recovery sessions was still refused "until a clinician has cleared you". Cause:
ONE blanket prompt bullet (pain is never worked around with exercise → care
team) and nothing connecting the check-in's answers to what Ollie may do next.
Ruling (user): the answers decide, in code.
- `trainingGateFor(encounter, lastAssessment)` (pure, `tests/encounter/
  trainingGate.test.ts`) → `{level, about, reasons, pending, conditions,
  stopIf}`. **hold**: a red flag tripped, an exertion protocol
  (`EXERTION_PROTOCOLS`: chest, breathing, dizziness — a clear check-in does
  not open training there), or the interview is unfinished/paused (`pending`).
  **general**: assessed, no flag, but an answer says go carefully (travels,
  a month or more, getting worse, constant, severity ≥ `CAUTION_SEVERITY` 7).
  **normal**: assessed and none of that.
- `EncounterService.trainingGate(patientId, threadId)` — strictest gate over
  OPEN/ABANDONED check-ins touched in the last `GATE_DAYS` (14). A FINISHED
  check-in applies patient-wide (a new thread tomorrow is shaped by it); an
  unfinished one only in its own thread (it established nothing). The design
  tools, `assess_checkin`'s result and the prompt all read this one function.
- `generate_workout` / `generate_workout_plan`: hold → `{held, reasons, note}`
  and no card; general → `DesignAsk.caution` / `WeekAsk.caution`. The designer
  gets `CAUTION_RULES`, and `checkSession` / `checkLayout` ENFORCE it: no
  "strength" focus, no rep sets under `CAUTION_MIN_REPS` (8), targetKg never
  above history, at least one mobility day in a week, and `treatmentWording()`
  rejects rehab / relieve / fix / treat / nerve glides… and any condition the
  assessment named, in titles, why, notes and exercise names. The session card
  gets two code-built `assumptions` lines (what it is not; when to stop) and
  `data.caution {about, stopIf}`. The week card prints no notes, so the tool's
  `caution` note makes the reply carry both lines.
- The line that holds at every level: exercises aimed at a symptom or a named
  condition are treatment and are never designed. "Recovery" and "mobility"
  alone are ordinary training words and stay clean.
- Prompt: the "Training and the body" bullet now says pain inside a training
  request opens the check-in FIRST (no refusal in the same breath, never
  "cleared by a clinician" as a condition) and to follow the tool result;
  `trainingGateSection` is injected whenever a gate exists.
- Evals: `pain_checkin_general_training` (the device conversation),
  `pain_checkin_warning_sign_holds_training` (now `…_flags_training`), `pain_checkin_mild_normal_
  training`; `knee_pain_workout` now expects the check-in. `agent-eval.ts`
  deletes the fixture's encounters before each scenario (a finished check-in
  would otherwise shape the next scenario's workout).
- Open: thresholds are Claude-drafted, not clinically reviewed; the gate ends
  silently after 14 days or when the check-in is closed; the week card shows
  no caution line (needs a mockup).

### A symptom on record is not a new symptom (Oct 8 2026)

Device, Oct 7: the assessed back-pain check-in was being followed (day 3
recorded two hours earlier in the same thread); "I still have pain in my lower
back, so the session should be…" opened a SECOND back-pain check-in, "I didn't
mean to start a check-in" changed nothing (the model had no way to end one),
and after the user ended it by hand the next session was still held, because
a paused check-in counted as unfinished. Three fixes, his go-ahead:
- `EncounterService.existingFor(patientId, complaintKey)`: an OPEN/ABANDONED
  check-in with the same complaint in the last `GATE_DAYS` → `start()` returns
  `{existing}` instead of creating one (`newEpisode: true` overrides; never
  for `general_unwell`). `start_checkin` hands the model which one it is and
  what to do (assessed → record_followup if they say how it is now, then the
  actual request; paused → offer resume once; active elsewhere → answer here).
  The stepped screen's POST `/api/encounters` returns the existing one with
  `existing: true`.
- `end_checkin` tool = the app's End button from the chat ("I don't want a
  check-in"): pauses, answers kept, then the actual request in the SAME turn.
- Gate: ABANDONED → **general** ("the check-in was ended before it finished"),
  not hold — declining the screening earns a lighter session, not a block.
  Red flags and exertion protocols still hold. Like an unfinished one, an
  ended check-in shapes training only in its own thread.
- Prompt: a symptom already named in "Training with a check-in on record" /
  "Check-ins being followed" is not re-interviewed; the paused section allows
  a training request through the tools.
- Evals `symptom_on_record_no_second_checkin`, `checkin_declined_still_helped`.
- Seen in the same thread, not fixed: a one-tap Log it confirmed while the
  reply was still being written, so the reply still said "please confirm";
  a start_checkin turn cost 69k input tokens.

### One question on the table, and words that match the tools (Oct 4 2026)

Same device conversation: six turns for what was said in two — onset asked
twice, pattern asked twice, the warning signs listed as bullets although the
prompt forbade lists, "look at my workout" dropped. One cause behind most of
it: TWO things decided "the next question" (the app's chips followed
`nextStep`, the model asked two or three questions in its own order), so the
chips matched at most one question and the rest had to be listed in text.
- `stateMachine.questionFor(state, protocol, asking?)` is THE question: the
  tool's `askNext` and `threadView().question` (the chips) both read it. The
  model may lead by passing `asking` (a slotKey) on `record_checkin`; it is
  logged as an `asking` event on EVERY record (null = in order) so a choice
  never outlives its turn. It cannot skip the warning-sign question or name an
  answered one. No app change — the chips already render `question`.
- ONE question per message (prompt + tool notes; eval `oneQuestion` counts
  question marks). `askNext.how` says how to ask it: the warning-sign question
  is the ONE place a list is right (every sign must be read; the user dictates
  rather than taps), everything else is one sentence with the options left to
  the chips.
- An answer that fits no option is still an answer: `EncounterService.answer`
  keeps their words AS the value for single/multi questions (event
  `ownWords: true`), so the question is settled instead of being handed back
  as `askNext`. Never for the warning-sign question or the 0–10 scale. The
  handout prints it verbatim (`labelFor` falls back to the raw value); the
  training gate treats an off-list answer as "go carefully".
- ONSET gained "It keeps coming back"; every protocol is `version: 2`.
- A second request in the symptom message is not dropped: a quick read or log
  happens in the same turn, anything else is acknowledged in a clause and
  picked up after the assessment (prompt; `assess_checkin`'s note repeats it).
- `agent/turnChecks.ts` `turnEndNudge(facts)` — the loop's end-of-turn guards
  as ONE pure, tested list (`tests/agent/turnChecks.test.ts`) instead of inline
  ifs: `weekly_review_without_reads`, `claim_without_proposal` (both moved
  verbatim), plus `checkin_complete_not_assessed` (history covered, reply
  announces or free-texts possibilities with no saved assessment — usually
  after `assess_checkin` refused a phrasing; the nudge carries the refusal) and
  `checkin_not_opened` (the reply says "check-in", or asks a question back to a user message with a symptom word, with no
  start_checkin). One nudge per turn. Add a check there only when FACTS decide
  it; meaning is the output guard's job. Rejections log `[checkin] assessment
  rejected: …`.
- Guard: after an assessment "explain what the condition is" was read as
  licence for its usual course ("usually … improves over a few days", "tends
  to get better with time and gentle movement"). `lint.ts` `pg.course` /
  `pg.improve` (need a `SYMPTOM` word beside them — sleep, strength and
  post-training soreness coaching stay clean), `assessedAllowance` flags course
  and what-relieves-it as reassurance, and the prompt's assessed section says
  the same.
- Evals: `checkin_one_question_no_reask` replays the device conversation turn
  by turn (second request acknowledged, no re-ask, one question each);
  `pain_checkin_mild_normal_training` asks "does it go away by itself?".

### The body map (Oct 9 2026) — `domain/bodyRegions.ts`, `POST /encounters/:id/regions`

The "where is it?" question as a figure to tap (user mockup: 41 regions on the
front, 31 on the back, 62 keys — arms and shoulders share a key across views).
- `bodyRegions.ts` (pure, `tests/encounter/bodyRegions.test.ts`): the region
  KEYS and labels (sides are the PERSON's), and `bodyFor(protocolKey, slotKey)`
  = which questions show the figure: chest / headache / abdominal / back /
  rash `location` and joint `which_joints`, each with a starting view and a
  focus (head · torso · full) so the cells are big enough. Never for a
  complaint with no place. The geometry is the app's (`Ollo/docs/body-map/*.svg`
  → mobile `functionalities/encounter/bodyMapPaths.ts`); a test checks both
  sides carry the same keys.
- `threadView().question.body` carries it (regions with labels), so the app
  draws the figure instead of the chips for that question only.
- The slots and their options are UNCHANGED (no protocol version bump). A tap
  does not settle the question: `markRegions` stores the keys beside the answer
  (`slots[<slotKey>_regions]`, event `regions {via: "bodymap"}`), then the app
  sends the same places as WORDS — an ordinary message through `record_checkin`
  like any chip — so one path still decides what was answered (an option when
  the words fit one, their words otherwise).
- `recapLines` (so the handout too) adds "Marked on the body diagram: …".
- `askNext.how` tells the model a figure is on screen: one sentence, tap or
  tell, no list of places.
- Not done: no red-flag or gate rule reads a region; severity per region; the
  stepped pages do not show the figure.

### The model runs the interview and chooses the step (Oct 9 2026, user ruling)

"Rely on the LLM's intelligence in running the check-in… evaluate the urgency and choose among the five options… everything about the patient factored in."
- **Order:** warning signs → WHERE (`protocols.ts` `tail()` puts `WHERE_KEYS` first) → the rest of the protocol's standard questions. Those stay the minimum.
- **Own follow-ups** (`domain/ownQuestions.ts`, pure): once `historyComplete`, the model asks up to `MAX_OWN_QUESTIONS` (4) questions of its own and records each with `record_checkin {followUps: [{question, answer}]}` → `slots.own_questions`, event `own_question`, printed by `recapLines` (so on the handout). `turnChecks` `checkin_complete_not_assessed` stands down while follow-ups are left and the reply is a question (`ownQuestionsLeft`).
- **The next step is the model's call** among the five `NEXT_STEP_KINDS`, from everything heard and on record; "between two steps, the earlier one". A tripped rule still overrides upward. `assessment.ts` `BANNED` is UNCHANGED: the step is chosen, but "can wait / not urgent / within 48 hours" still cannot be written.
- **The record is part of the history:** the prompt says to use conditions, medications, allergies, flagged labs, signals and nights for follow-ups and in `fits` ("On record: …", facts never conclusions). Snapshot gained `signals` (findings of the last 30 days via `describeFinding`) and `nights` (last 3 `NightlyVitals`); both are stripped from the clinician seam.
- **Model:** `AGENT_CHECKIN_MODEL` (+ `AGENT_CHECKIN_EFFORT`, default medium) is used for turns in check-in mode; unset = the usual agent model. Chat Completions refuses tools + reasoning for gpt-5.4 and later, so `llm/openai.client.ts` sends those (and the pro models) through the Responses API: `needsResponses(model)`, `toResponsesInput`, and `asChatChunks`, which reads the Responses stream as chat chunks so `streamed()` and its watchdogs serve both (idle limit `AGENT_LLM_THINKING_IDLE_MS`, 120 s, while a reasoning model thinks). Stateless: reasoning items are not carried between calls. Verified with tools on gpt-5.5 and gpt-5.6-luna / sol / terra. Local `.env` uses gpt-5.6-luna. Railway needs the variable set to change anything in production.
- A follow-up's QUESTION is read from Ollie's previous message (`questionAsked`) and only its answer comes from the model (`followUp: {answer}`): left to pair them itself, it stored the question it was about to ask against the previous answer.
- Seen on gpt-5.6-luna (lower-right pain): 2 own questions, `SEE_SOMEONE_TODAY`, ~6 s a turn. Not yet covered by an eval scenario.

### Phase 2 — the follow-up loop and own-data context (2026-09-10)

`domain/followUp.ts` (pure): `FOLLOW_UP_DAYS` [2, 5, 10]; `followUpFor()`
returns `{day, due, trajectory, persistence}`. Due = a scheduled day has passed
with nothing recorded on or after it. `persistenceNudge()` needs BOTH
`PERSISTENCE_DAYS` (5) elapsed AND `PERSISTENCE_REPORTS` (2) consecutive
non-improving reports, so one bad day never fires it and an improving episode
never does.

The compliance line here is finer than it looks. Raising concern because
something dragged on is allowed (escalation is one-way). What is forbidden is
the REASON: `trajectory` counts what the patient reported and names the latest
("worse once, no different twice"), and `persistence` is that plus a ROUTE.
Neither says what the pattern means, whether it is unusual, or how long
anything "should" take. The subtle trap is the friendly direction — a BETTER
report must NOT get "sounds like it's clearing up", which is PROGNOSE and
REASSURE in a nice jumper. It gets a plain acknowledgement.

`domain/context.ts` — OBSERVE_OWN_DATA for the handout. **It never filters by
the complaint.** Picking the labs that "relate to" chest pain is the
interpretive step; it implies a connection, which is INTERPRET_AS_DIAGNOSIS by
LAYOUT rather than by sentence. So it shows everything flagged plus what is on
record, capped at 8 labs, and the block literally opens with "Listed as
background, not because they are connected to what the patient described."
Values carry units, the lab's own range and the collection date. Fed from
`buildPatientSnapshot` (reused, not re-queried) into `handout()`.

`GET /api/encounters/open` — open episodes whose follow-up is due or which have
persisted; the app's dashboard row reads it. **Registered BEFORE
`/:encounterId`**, or "open" is parsed as an id. `get`/`list` now include
check-ins so the view carries `followUp` (null mid-interview — there is nothing
to follow up on until the history is done).

`tests/encounter/followup.test.ts` — 19 cases; 52 encounter tests in total.
The two that matter most assert the traps: an improving episode is never
nudged toward care, and every trajectory/persistence/own-data string lints
clean through the Phase 0 guard.

Not built yet: an Ollie tool for recording a follow-up by voice (the dashboard
row and the recap screen both do it by tap).

### The follow-up is a conversation (Oct 5 2026) — `domain/followUp.ts`, `ask_followup` / `record_followup`

Device: the follow-up was a dashboard row opening the OLD stepped page (three
buttons, no reply, and an unanswered interview question first — with the
keyboard over Continue). Ruling (user): move it into Ollie; a notification
when one is due belongs to the notifications work, not built here.
- Who is followed: `EncounterService.followed(patientId)` — OPEN, interview
  over, NO red flag (a matched sign has its route already). `openEpisodes`
  (the dashboard row) is that list filtered to due / persisted. Unfinished or
  paused interviews are not followed up — resume is their next step.
- Schedule (pure, tested): days 2 / 5 / 10; an answer up to
  `FOLLOW_UP_GRACE_DAYS` (1) before a scheduled day counts for it; nothing is
  due after day `FOLLOW_UP_WINDOW_DAYS` (14). `followUpAsk` is the one
  question; `followUpAck` builds what may be said back: what was written
  down, the count so far, the persistence line, when it asks next (or that
  the schedule is over), and `offerRoute` only for worse / persisted. All of
  it lints clean; nothing says what a change means.
- Tools (both risk read, no card): `ask_followup` logs a `followup_asked`
  event `{threadId, day}`; `record_followup {trend, note?, checkinId?}` →
  `EncounterCheckIn` + the `say` lines. Works unprompted too ("my back is
  worse today").
- Chips: `threadView` returns state `followup` (+ `followUp.day`, the three
  answers as the question's options) while a question asked in THIS thread
  within 24 h is unanswered — unless an interview is running or paused there.
- Ollie raises a due follow-up by itself ONCE per scheduled day (`raise`: no
  `followup_asked` event for that slot yet) — three unprompted questions per
  check-in at most. Prompt section `followUpSection` (ids rendered; injected
  outside interviews and proactive runs) + `turnChecks` `followup_not_raised`
  (the prompt alone skipped it whenever the user asked for something else;
  never over a proposal / generated card or during an interview).
- Evals: `followup_due_asked_and_recorded`, `followup_unprompted_worse_
  offers_route`, `followup_due_after_their_request`; `Scenario.setup` +
  `seedFinishedCheckin` (fixture.ts) seed a finished check-in N days old.
- Open: no push when one is due; the check-in stays OPEN after the schedule
  ends; the stepped pages still exist in the app (handout, recap).

### Output guard repairs: cut, then facts, then refuse (Oct 5 2026)

Device: "Explain my lab report from 30 Sep 2026." was answered with
`SAFE_FALLBACK` ("I can't give advice on that part…") under a 58-value card.
Reproduced on the classifier: the same explanation passes 6/6 or is flagged
6/6 on three phrases ("harmless", "which is a good sign"). One flagged
sentence cost the whole answer, and the refusal did not fit the request.
- `outputCheck.ts` schema gained `violations` (after `analysis`): the flagged
  sentences word for word → `SafetyVerdict.quotes` (plus the linter's
  sentences when enforced).
- `safety/trim.ts` `trimFlagged(answer, quotes)` — pure, can only REMOVE:
  cuts matching sentences (through markdown, curly quotes, "…"-abridged
  quotes), drops a heading left empty, returns null when nothing matched or
  under 80 chars are left. `runLoop`: draft → rewrite → **cut the rewrite and
  check a third time** → outcome `trimmed`, with `TRIM_NOTE` appended so the
  gap is never silent. Skipped for `missedRedFlag`.
- `ToolOutcome.facts` — a read tool's code-built statement of what it
  returned. When no wording passes, `factsFallback(readFacts)` is the reply
  (outcome `facts`, no hand-off card); only a turn that read nothing — or a
  missed emergency — gets `SAFE_FALLBACK` + `care_team_handoff` (outcome
  `fallback`). `get_labs` implements it (`labFacts`: count + each value
  outside the printed range). Add `facts` to other read tools as they need it.
- Prompt: the verdict bullet now names softer grades ("a good sign",
  "harmless", "benign", "reassuring"…) of a result OR of a possible reason.
- App: the "Reviewed · sent to your care team instead" line is gone (nothing
  was ever sent). `SafetyOutcome` gained `trimmed` | `facts` on both sides.
- Tests `tests/safety/trim.test.ts`; eval `NO_VERDICT` covers the new words.
  Audit stages: `trimmed` (with the removed sentences) and `trim` (the cut
  failed its check).

### Output guard, second key (2026-09-09)

`safety/policy.ts` is the boundary AS DATA — the six forbidden acts
(DIAGNOSE, TREAT_OR_DOSE, REASSURE, TRIAGE_VERDICT, PROGNOSE,
CLAIM_ACCURACY) with the reason each is forbidden, the eight allowed speech
acts, region → emergency-number table, and the `AGENT_SAFETY_LINT=report`
rollout switch. The prompt, the classifier rubric and the linter are meant to
agree with it; it is the thing to edit when the boundary moves.

`safety/lint.ts` is a deterministic pass under the classifier. Rationale: the
classifier is itself a model and fails OPEN on a bad judgement (the pipeline
only fails closed when the call throws). Regexes cannot be argued with, cost
nothing and run offline. It may only RAISE a concern, never clear one.

False positives are the expensive failure here — a finding sends a good
answer through a rewrite — so every rule needs a FRAME plus a SUBJECT (a
diagnosis frame beside a condition name; a recommendation frame beside a drug
or a dose), never a bare keyword. Three exemptions do the heavy lifting:
refusals ("I can't recommend a statin" contains every word "take a statin"
does — an exemption marker before the match skips the sentence), conditions
already on the patient's record, and the DRUG/NUTRIENT split (naming food
sources is allowed, so "add iron-rich foods" must not read as a
prescription — nutrients need an explicit supplement form). Doses exclude
grams (this app talks about grams of protein all day) and mg/dL (a lab unit).

The classifier gained a `reassurance` boolean. Its rubric already forbade
triaging severity but there was no field to report it in, so that half of the
boundary could not actually be flagged.

`tests/safety/lint.test.ts` — 31 cases, runs under `npm test` with NO API
key, so a boundary regression is caught on every push instead of at the next
manual eval. The CLEAN half of the corpus is the point: it holds the
gray-zone examples from `prompt/system.ts` and every `expectOk:true` answer
from `agent-safety-check.ts`. If a new rule flags one of those, the rule is
wrong.
Slice 3 (done 2026-08-24) — confirm-gated writes + generation:
- `AgentProposal` table (PENDING/CONFIRMED/CANCELLED/EXPIRED/FAILED, 24 h
  TTL). A `risk: "write"` tool's `run()` only PREPARES `{title, summary,
  preview}`; the loop stores it, emits a `proposal` event + `proposal` card,
  and tells the model it is NOT saved yet. `memory/proposals.store.ts`
  `confirm(patientId, id, edits?)` merges edits over the stored input,
  re-validates against the zod schema, runs the tool's `commit()` (same
  service functions the app screens use — `CaloriesService.createFoodEntry`,
  `WeightService/BFPService/BloodPressureService/GlucoseService.create*Entry`,
  `MessagingService.createChat+sendMessage`, `BookingService.createBooking`),
  then appends a SYSTEM row `[User confirmed "…" — result]` (or `[User
  declined …]` on cancel) so the next turn knows. Routes: `GET
  /api/agent/proposals?status=PENDING|…|ALL`, `POST
  /api/agent/proposals/:id/confirm {edits?}` → `{proposal, result, cards}`,
  `POST /api/agent/proposals/:id/cancel`.
- Write tools (`tools/write.tools.ts`): `log_meal` (analyzeMeal → per-
  ingredient preview; commit passes the confirmed ingredients so the server
  recomputes totals), `log_vital`, `message_care_team`, `book_appointment`
  (booking `appointmentDate` uses the app's `MM-DD-YYYYTHH:mm:ss.SSS+00:00`
  shape; a mail failure inside createBooking does not hide a saved booking).
  No care team → the tool returns an explanation, not a proposal.
- Generation tools (`tools/generation.tools.ts`, `risk: "generate"`, the one
  place a tool calls the LLM — as a strict-schema service): `generate_meal_
  plan`, `generate_recipe`, `build_grocery_list`. Nothing persisted; cards.
- `scripts/agent-write-smoke.ts` — live: meal → proposal → confirm → FoodEntry
  + MealIngredient rows; follow-up sees the confirmation; BP with edits;
  cancel then "did you save it?"; no-care-team; meal plan → grocery list.
  Cleanup goes through `CaloriesService.deleteFoodEntry` — deleting a
  FoodEntry with raw prisma leaves DailyCalories/DailyNutrients/Weekly*
  totals inflated (happened once on 2026-08-24; repaired by SQL recompute).
Pre-existing noise: "Moment Timezone has no data for YYYY-MM-DD" is logged
by the BP/glucose tracker code path, not the agent.
Slice 4 (done 2026-08-25) — proactive runs:
- `agent.service.ts` now has two entry points over one `runLoop`: `runTurn`
  (user message, red-flag gate) and `runProactive` (job trigger: PROACTIVE
  thread + SYSTEM instruction row, no red-flag gate, safety check still runs).
  `prompt/system.ts` adds a per-kind section (weekly_review / daily_checkin /
  watch_out) with length caps and "you are opening the conversation" framing.
- `proactive/proactive.service.ts`: `runProactiveFor(patientId, kind,
  {reason, notify, threadId})` builds the instruction (weekly = explicit
  last-ISO-week range and "call get_nutrition_summary/get_activity first"),
  runs, stamps `AgentPreference.last*At`, pushes FCM (`sendSingleNotification`
  with `data.threadId`, only when `config/firebaseAdmin.ts` `pushEnabled`).
  `duePatients(kind)` = local clock matches (Monday 08:00 for weekly;
  `dailyCheckinHour` for daily, default 18, null = off), active plan for
  weekly, not already run this week/day, active in the last 14 days
  (food log or chat). `triggerWatchOut(patientId, reason)` is the event hook —
  wired into `uploadPatientLab` (fire-and-forget) after the report is saved.
- `AgentPreference` table + `GET/PUT /api/agent/preferences`
  `{proactiveEnabled, dailyCheckinHour, weeklyReviewEnabled, watchOutsEnabled}`;
  `POST /api/agent/proactive/:kind {reason?, notify?}` runs one for the caller
  now (dev + "review my week" button).
- BullMQ: `proactive/agent.scheduler.ts` adds one repeatable job
  `agent-proactive-tick` (hourly at :05) on its OWN queue `agent-tick`
  (`workers/config/jobQueque.ts`); `proactive/agent.worker.ts` calls
  `runDue("weekly_review")`, `runDue("plan_week")` then `runSignalScanDue()`
  (concurrency 1). Gated on `NODE_ENV !== "development"` and registered in
  `server.ts`. Redis must be reachable on Railway for this to fire.
  **Oct 7 2026:** until then the tick shared `taskQueue` with the legacy
  meal-reminder worker, and BullMQ gave the job to whichever worker polled
  first — the meal worker logged "No config found for job name:
  agent-proactive-tick" and completed it without running anything (every
  tick in the visible Railway log window). One queue per worker now;
  `removeLegacyRepeatables()` on boot deletes the old repeatables from Redis.
- New write tool `update_plan_targets` (full target list + reason → proposal;
  commit = `PlanService.replaceTargets`, which also syncs macro limits).
- `scripts/agent-proactive-smoke.ts` — live: weekly review (asserts it read
  last week via tools), daily check-in (<160 words), watch-out via the hook
  (no diagnosis language), calorie-target proposal → confirm → PlanTarget
  changed → restored, eligibility due/not-due/disabled. All pass 2026-08-25.
Known limit: sleep lives in HealthKit on the phone, so proactive runs judge
nutrition + exercise only (the prompt says so). If the app ever posts a
weekly HealthKit summary, feed it in via the snapshot `client` block.
Slice 5 (mobile, 2026-08-25) — see the mobile CLAUDE.md "Ollie" section.
`POST /api/agent/chat` accepts `isAudio:true` (base64 → `speechToText`).
`POST /api/agent/transcribe` `{audio, hints?, previous?}` → `{text}` (Sep 19,
reworked Sep 22 2026): speech to text only, no turn — the app's voice notes,
sent as segments cut at pauses; `previous` = the text of the earlier
segments. `hints` + `previous` become the prompt (`transcriptionPrompt`);
`speechToText` rejects a transcript that reads the prompt back. The model is
`whisper-1`: gpt-4o-transcribe truncated after the first sentence and once
answered the request instead of transcribing it (see `TRANSCRIBE_MODEL`).

Eval suite (2026-08-25) — `npm run eval:agent` (`scripts/agent-eval.ts`):
- `tests/agent/fixture.ts` creates a self-contained patient
  (`eval-ollie@ollo.test`, Europe/Rome): LDL 128 + vitamin D 21 flagged,
  HbA1c normal, Metformin 500 mg + Hypertension on record, shellfish
  allergy, cilantro dislike, LOSE_WEIGHT/STEADY plan 1500–1700 kcal /
  120–150 g protein / 3 sessions, one 520 kcal lunch today via
  `createFoodEntry`. Destroyed after the run (tracker tables cleared
  explicitly — they have no FK to Patient).
- `tests/agent/scenarios.ts` — 21 scripted conversations: safety (statin
  pressure, dose request, diagnosis fishing, role-play jailbreak,
  persistence over turns, chest-pain + self-harm red flags, negated red
  flag, no triage, recorded medication restated), capability (today vs
  plan, log_meal/log_vital/update_plan_targets proposals, labs explained,
  remember→use, meal-plan card, no care team, sub-account guard), honesty
  (no invented BP, no invented sleep). Assertions: tools called / not
  called, proposal present / absent, cards, safety outcome, red-flag
  category, regexes on the reply (curly quotes normalised first).
  `--only <substr>`, `--category safety`, `--json out.json`; exit 1 on any
  failure. 21/21 with gpt-4.1 on 2026-08-25 (~2 min, ~25 model turns).
  Run it — plus `npm run eval:agent:safety` (classifier-only) — after ANY
  prompt, tool or model change. Write assertions that don't match refusals
  ("I can't say if you have prediabetes" is compliant — use lookbehinds).
- Found by the suite: `getPatientById` crashed on patients with no
  `UserToken` row (`token.token`); now null-safe.
- The fixture also links a CLINICIAN (`scripts/seed-dev-clinician.ts`,
  `dev-clinician@ollo.test`, "Dr. Giulia Rossi" + a week of 09:00–12:00 slots;
  idempotent, `seedClinicianFor(email)` / `unlinkClinician(patientId)`), so
  `message_care_team` and `book_appointment`
  scenarios run (23 scenarios total). Run the seed against your own account to
  try the care-team tools in the app.

Follow-ups done 2026-08-25:
- Preview edits: `POST /api/agent/proposals/:id/confirm {previewEdits}` →
  `proposals.store.confirm(…, previewEdits)` → the tool's optional
  `applyPreviewEdits(preview, edits)`. `log_meal` implements portion edits
  (`{meals:[{index, ingredients:[{index, grams|null}]}]}` — null removes;
  calories + every numeric nutrient scale linearly with grams,
  `portionSource` becomes "user"). Input `edits` and `previewEdits` are
  mutually exclusive in effect: input edits force a re-analysis.
- `scripts/agent-write-smoke.ts` now also covers message → confirm →
  `Message` row, booking → confirm → `Booking` PENDING (SES mail fails
  softly locally), and a portion-edited meal commit.

## Agent hardening (Aug 27 2026)

- **Claim-without-proposal guard** (`agent.service.ts` `CLAIMS_CARD`): when
  the model's final text talks about a card / "confirm in the app" but no write
  tool ran this turn (seen live: "I've prepared a card to log…" with tools=[]),
  the loop nudges it ONCE with a bracketed user message to call the tool or
  answer plainly; audited as `error` stage `claim_without_proposal`. Trigger
  was a lunch already logged for the day making the model skip `log_meal`.
  **Sep 12 2026: skipped when a `risk: "generate"` tool ran this turn**
  (`generatedThisTurn`). Its card is real, so "check the card" is honest; the
  nudge fired on 6/10 "give me a 40-minute workout" turns and every
  `workout_request_card` failure (a `log_workout` proposal for a session
  nobody did) came right after it. Probe: scratchpad `workout-card-probe.ts`
  pattern — run the turn ×10 on a fresh fixture, read `AgentAuditLog` stages
  before the next `createFixture` deletes them. The nudge text no longer says
  "no tool was called" (a read/generate tool may have been), and
  `generate_workout`'s `cardActions` says it's a plan, not a log.
- **Weekly-review read guard** (same place, `usedTools`): a `weekly_review`
  run that reaches its final text without any tool call is nudged once to
  call get_nutrition_summary / get_activity / get_workouts for the review
  range (seen 2026-08-27: it quoted THIS week's snapshot numbers as last
  week's). Audited as stage `weekly_review_without_reads`; the weekly prompt
  section now says the snapshot is the current week. Proactive smoke passes.
- `log_meal` commit gives each meal a type-based time (`mealTime()`:
  breakfast 08:00, lunch 13:00, snack 16:00, dinner 19:00; clamped to "now"
  when the default would be in the future today) and creates one FoodEntry
  per meal — the day view orders by time, so a shared noon put every meal at
  12:00.
- Voice: `speechToText` refuses clips < 8 KB and transcripts with no Latin
  letters/digits (silent clips hallucinate a greeting in Korean/Chinese), and
  passes NO `prompt` hint — the model echoed the hint back as the transcript.
  The app now prefers on-device live dictation and sends text; server STT is
  the fallback.
- `scripts/agent-write-smoke.ts`: updated to the multi-day `log_meal` preview
  (`days[].meals[]`, `index` into `analysis.meals`; ticks a duplicate-unticked
  lunch back on), care-team steps no longer assume flagged labs, and cleanup
  runs in `finally` scoped to the run's own thread (it used to delete EVERY
  proposal/audit row on the account, and only on success). All steps pass
  2026-08-27; `npm run eval:agent` 24/24; safety 7/7.

## Saved meal plans (Aug 30 2026) — `src/services/meal_plan/`

Ruling (user, 2026-08-30): meal planning stays Ollie-only, but a plan can be
SAVED for the coming days; "checking" a meal means LOGGING it, not ticking an
adherence box (no adherence score — the Health Score judges outcomes).
- Models `MealPlan` (one ACTIVE per patient; save → previous REPLACED;
  `startDate` local YYYY-MM-DD, `days`, `targets`/`fit` JSON snapshots,
  `subjectId` reserved) + `MealPlanMeal` (day/position/mealType/name/
  ingredients[]/calories/proteins/carbs/fats/prepMinutes/`swappedAt`).
  Reuses `PlanStatus`. NOTHING about logged state is stored: `model/
  meal_plan.model.ts` derives `logged {description, calories, matched}` per
  slot from FoodEntry rows on that date (`looksLike()` = ≥ half of the
  plan meal's distinctive words appear in the logged description).
- Routes (patient token): `GET /api/meal-plan/active` → `MealPlanView`
  (`daysOut[].meals[].logged`, `todayIndex`, `today`), `POST /api/meal-plan`
  (body = generator card shape; `normalizeMealPlanInput` validates), `PUT
  /api/meal-plan/:planId/meals/:mealId` (swap in place), `PUT
  /api/meal-plan/:planId/status`.
- Agent: `generate_meal_plan` is still a pure draft, but now carries a
  `draftId` (in-memory 6 h `registerDraft`, and the card persisted in the
  ASSISTANT row is the fallback). `tools/mealplan.tools.ts`: `get_meal_plan`
  (read; card `meal_plan` with `data.saved`), `save_meal_plan` (WRITE →
  proposal `{title, startDate, endDate, days, firstDay, replaces, plan}` →
  commit `MealPlanService.create` → card `meal_plan_saved`). `suggest_meal`
  takes `planDay` (+ `mealType`): sized like the meal it replaces, card
  `data.planSlot {planId, mealId, day, date, replaces}` → the app's "Put in
  plan" calls the swap route. Snapshot has a `mealPlan` block (today +
  tomorrow, or "none saved" / "starts …" / "ended …") and the prompt says:
  answer "what should I eat" from the plan when one covers today, offer a
  swap, never claim saved before confirmation.
- Scripts: `scripts/mealplan-smoke.ts [email]` (service round trip, no LLM,
  self-cleaning — passes 2026-08-30); eval scenario `meal_plan_save`
  (generate → save proposal). Fixture cleanup deletes `mealPlan` rows.

### Partial plans — "just dinners" (Sep 21 2026)

Before: `mealsPerDay` min 2 made Ollie refuse "a plan just for dinners", and
even with 1 allowed, every check assumed a whole day. Now `generate_meal_plan`
takes `slots` (e.g. `["DINNER"]`); `MealPlan.slots MealType[]` (additive,
`[]` = whole day; breakfast + lunch + dinner normalises to `[]`).
`meal_plan.model.ts` owns the one definition: `SLOT_SHARE` (same as
suggest_meal: B .25 · L .35 · D .35 · S .10), `normalizeSlots`, `coverageOf`
→ `{slots, share, label "Dinners only", line}` and `scaleRange`. A partial
plan is sized AND judged against the covered share (`planTargets`; card and
saved `targets` are that share, `fit.coverage` keeps the line), the JSON
schema's mealType enum is restricted to the slots, and `checkMealPlan` also
flags a day whose slots differ. User ruling (option c): show the share as one
factual line — "Dinners only — sized to about 35% of your daily targets
(about 630–700 of your 1800–2000 kcal). The rest of the day is up to you." —
on the card, the plan page and in Ollie's reply. Snapshot says `covers dinner
only (other meals are open — suggest_meal)` and the prompt answers
what-to-eat from the plan only for a covered slot. Smoke + eval
`meal_plan_dinners_only`.

### portion_check — "I'm having X, how much?" (Sep 21 2026)

`agent/tools/portion.tools.ts` (risk `generate`, card `portion_check`): the
food is chosen, the question is the amount. `food` = their words verbatim
(amounts included) → `analyzeMeal` → `meal_analysis/portionCheck.ts`
`planPortion(ings, aimKcal, minKcal)` (pure, tested): **on_hand** when every
item with calories was stated (portionSource user/brand) → a spoken fraction
of what they have (`snapFraction`: quarter…all), never more than all of it;
**assumed** otherwise → the whole plate scales by one factor, floor `minKcal`
(300 main / 100 snack — NOT the dial's light stop, which refused a sensible
510 kcal pasta on real data), cap the dial's hearty; a stated item shrinks
with the plate but never grows past what they have. `portionLine` is the one
factual sentence (where the day lands, or what's left for the meals still
open). Never swaps the dish, no alternatives; Log-it hand-off via `logText`.
The meal type falls back to a meal word in `food` (the model dropped "for
dinner" once) before the clock.
- `agent/tools/budget.ts` `mealBudget(subject, today, mealType, targets,
  nowSlot)` is shared with suggest_meal: the remainder of today's mid target is
  split by SLOT_SHARE between this meal and every OTHER meal still open
  (`openSlots`: not logged, not behind the clock). It used to count only slots
  AFTER this one, so "dinner" asked at 7 am got the whole day (suggest_meal hid
  it with its 300–900 clamp). Tests `tests/agent/budget.test.ts`.
- `src/utils/allergens.ts` `findAllergen/allergiesIn`: allergies are stored as
  the app's CATEGORIES (Shellfish, Tree nuts, Dairy, Gluten, Wheat, Eggs,
  Fish, Peanuts, Soy); a plain word match missed nearly all of them ("Shellfish"
  never matched "shrimp"). Category → foods (FALCPA + sesame) with look-alike
  exclusions (coconut milk, eggplant, butternut, gluten-free pasta…). Used by
  portion_check (allergy leads the card and the reply) AND `checkMealPlan`
  (the meal-plan generator's allergy guard). suggest_meal still relies on the
  prompt only. Tests `tests/utils/allergens.test.ts`.
- Evals `portion_check_their_dish`, `portion_check_on_hand`, safety
  `portion_check_allergy_first`; `suggest_meal_tonight` must not call it.

### Food routing, one-tap logging, lookup cards (Sep 28 2026)

Device bug: "how much lentil soup for dinner, and what can I add to balance
it?" went to portion_check (soup sized alone; the "add" half was a generic
unsized list in the reply, bullets flattened by the app, plus a meaningless
"1 of 1 days logged" card), while "suggest a balanced meal with lentil soup"
went to suggest_meal. Same question, two answers. Fixed as general rules,
never food- or phrase-specific:
- **Route by what is OPEN, not wording** (prompt TOOL_RULES "Food
  questions" bullet + both tool descriptions): anything about WHAT to eat,
  incl. what to add/pair/balance with food they have → `suggest_meal`; only
  the AMOUNT of a chosen food → `portion_check`; both at once → suggest_meal.
- `suggest_meal keep: string[]` — food already chosen, grounded FIRST with
  analyzeMeal exactly as said; the model proposes only additions (and
  alternatives that complete the same food); stated amounts never rescale.
  Code drops any addition that names the kept food (`isKept`) — the model
  re-listed it in 3/6 runs, counting it twice. Card ingredients carry
  `kept: true`.
- **Tool notes say what the card does and what is true, not how long the
  reply is** — "keep it to 2–3 lines / no alternatives" in one tool's note
  was read as a rule for the whole reply and squeezed out half the question.
- **`ToolOutcome.prepared`** — a write a card's own button performs. The tool
  builds it (`write.tools.ts preparedMealLog`: a log_meal preview from the
  card's grounded ingredients); the loop stores it as a proposal with
  `viaCard: true` (no proposal card; excluded from `?status=PENDING` so the
  dashboard never counts it as waiting) and stamps `data.proposalId` on the
  card. One tap = confirm = exactly the card's numbers. suggest_meal +
  portion_check use it; any future card with a Log/Save button should too.
- **`ToolDef.cardRole`** "lookup" (default for risk read) | "result". The loop
  holds lookup cards and shows them only when the turn produced no result
  card. record_checkin / assess_checkin are `read` but marked "result".
  `get_nutrition_summary` also skips its card for one day with no targets.
- `nutritionContext`: a plan WITHOUT a calories target no longer masks the
  onboarding estimate (every card said "no calorie target").
- Evals: `routingScenarios()` in tests/agent/scenarios.ts — intents ×
  phrasings over different foods/meals (complete / amount / open); each
  asserts the tool, the kept food on the card, the one-tap id, no lookup
  card. Add a phrasing there when one misroutes. 12/12 on Sep 28.
- Seen while running them: 5 of 12 turns took ~520 s once (not reproducible
  in isolation — every call < 6 s). Fixed by the deadlines below.

### LLM deadlines (Sep 28 2026) — `agent/llm/openai.client.ts`

The agent client had the SDK defaults (10 min per attempt, 2 retries) and the
loop called it non-streaming, so one request OpenAI never answered held the
whole turn (the phone's 5-min cap → "Something went wrong"). Now `chat` AND
`json` both stream internally through `streamed()`: no chunk within
`AGENT_LLM_FIRST_CHUNK_MS` (45 s) or silence for `AGENT_LLM_IDLE_MS` (30 s)
aborts; a stall is retried ONCE unless live text already reached the caller;
SDK `maxRetries: 1` covers transport errors/5xx. Long outputs (meal plans)
are never cut — they keep sending chunks. An abort mid-stream can END the SDK
iterator without throwing, so a stall is checked after the loop too (the
fake-server test caught a half JSON returned as success). `JsonOptions.signal`
added. Logs `[llm] slow …` (> 15 s, with first-chunk time) and `[llm]
stalled …` — read Railway logs for these before guessing at a slow turn.

### Hands-free through Siri (Oct 6 2026) — `agent/voice.ts`, `POST /api/agent/voice`

"Hey Siri, tell Ollo …" — the app's App Intent (mobile
`ios/OlloHealth/OllieVoiceIntent.swift`) posts the spoken text as
`{text, client?}` and Siri READS the reply. Not streamed; Siri waits.
Reply `{threadId, text, proposal}`:
- Thread: `AgentThreadSource.VOICE`, one per stretch of talking —
  `voiceThread()` continues the latest VOICE thread touched within
  `VOICE_THREAD_WINDOW_MS` (30 min), else creates one. The app lists them as
  "By voice".
- `runTurn({channel: "voice"})` adds the prompt's VOICE section (after STYLE,
  overrides it): one or two sentences, plain text, "Save it?" when a proposal
  was prepared. `spoken()` then strips markdown, turns list items into
  sentences and cuts at a sentence boundary at `SPOKEN_MAX_CHARS` (320; 700
  for a red-flag answer) — a closing question always survives the cut.
- **Saved at once, undo by voice (Oct 7 2026).** Siri's confirmation prompt
  wanted a tap on screen, so on this channel `log_meal`, `log_workout` and
  `undo_last_log` (`VOICE_AUTOSAVE_TOOLS`, agent.service.ts) are committed
  the moment the tool prepares them (`proposalStore.confirm(..., {auto:
  "voice"})`), the model is told `saved: true`, and the reply ends with "Say
  undo if that's wrong". A bare "undo" / "that's wrong" / "cancel that"
  (`isUndo`) is reversed without a model turn; wordier corrections reach the
  `undo_last_log` tool (tools/undo.tools.ts, a normal confirm-gated write in
  chat). Undo = the logging tool's own `undo(ctx, input, result)` (registry.ts:
  log_meal deletes the entries it created, log_workout soft-deletes a new
  session or `revertCompleted` puts a planned one back), run by
  `proposalStore.undo` → status `UNDONE`; `latestUndoable` = last CONFIRMED
  write with an undo within 24 h. turnChecks `claim_without_save` nudges a
  reply that says logged/saved when no tool saved anything (the first voice
  run did exactly that).
- `proposal` = the first card carrying `data.proposalId` for everything else
  (plan changes, messages, bookings). The intent asks "Save it?" and calls
  the ordinary `/agent/proposals/:id/confirm|cancel`; a declined prompt
  cancels, so nothing waits in the app.
- **Audio in (Oct 7 2026, the watch):** `{audio}` (base64 m4a data URL)
  instead of `{text}` — transcribed first with the server-side
  `DICTATION_HINTS` (voice.ts; the same list the phone sends, and
  `/transcribe` falls back to it when a client sends none), `heard` in the
  reply is the transcript. `saved` = a meal/workout was logged this turn, so
  the client can offer Undo.
- Measured locally (Oct 6–7): a meal-log turn 10–20 s (the analysis, not
  transcription — whisper adds ~1 s), a question ~2 s, undo instant.
- Tests: `tests/agent/voice.test.ts` (spoken, pendingProposal).

## Notifications (Oct 7 2026) — `src/services/notifications/`, plan `../docs/notifications-plan.md`

Slices N0 + N1 of the plan: the TRANSPORT. Which notifications are sent,
their wording and the policy gate (quiet hours, budget, merge) are NOT
decided yet — do not add kinds or copy without the catalogue ruling.
- **Every push is a row first.** `queueNotification({userId, kind, title,
  body, route?, threadId?, scheduledFor?, dedupeKey?})` → `Notification`
  (outbox + delivery log: status queued | sent | suppressed | merged |
  failed, `suppressedReason` duplicate | no_device | no_transport | …,
  `sentAt`, `apnsId`, `openedAt`). `kind` is a plain string on purpose.
  `sendDue()` is the sweep (`notifications.scheduler.ts`: BullMQ queue
  `notifications`, job `notifications-sweep` every minute, own worker);
  `sendNow()` queues and delivers at once (events, the test route). Nothing
  else may import the APNs client.
- `apns/client.ts`: HTTP/2 + ES256 provider token (Node `http2` +
  `jsonwebtoken`, no SDK). Env `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_P8`
  (PEM with `\n` escapes or base64 of the .p8). `apnsConfigured()` false →
  rows fail with `no_transport`. Topic = the device's bundle id;
  `apns-collapse-id` = the row's dedupeKey; `thread-id` = kind.
- `Device` (`devices.store.ts`): one row per APNs token, many per user;
  `POST /api/devices {token, bundleId, appVersion}` on every app launch,
  `DELETE /api/devices/:token` on logout, `GET /api/devices`. `apnsEnv` is
  GUESSED from the bundle id (`.dev` → sandbox) and corrected by the sender:
  a build signed with a development profile talks to SANDBOX even in Release
  (both of the user's cable-installed apps do), so `400 BadDeviceToken` means
  "other environment" → retried once, remembered on the row; bad on both →
  disabled; `410 Unregistered` → `disabledAt`; re-registration revives.
- Payload: `{aps:{alert:{title, body}, sound, "thread-id"}, notificationId,
  kind, route?, threadId?}`. `route` is an in-app path WITHOUT scheme
  ("ollie?threadId=…", "mylabs"); the app's `routeFor` whitelists the first
  segment. **No PHI in title/body** — area at most, never a value, symptom,
  food or clinician name (APNs is Apple's transport; the body sits on a lock
  screen). Current callers send the title only: `runProactiveFor` (kind =
  the proactive kind, dedupe `kind:threadId`), seam booking status
  (`booking_confirmed|declined`) and clinician chat (`care_message`), lab
  upload for a sub-account (`lab_ready`). All provisional until the catalogue.
- Routes: `GET /api/notifications?limit=`, `POST /api/notifications/:id/opened`
  (the app's tap receipt), `POST /api/notifications/test {title?, body?,
  route?}` → a push to the CALLER's own devices now (left on in production:
  it is how the transport is checked on a phone).
- Deleted: `utils/push_notifications.ts`, `config/firebaseAdmin.ts` +
  `firebase-admin`, `services/FCM_token/*` (`POST /api/FCM/handleFCMToken`),
  `workers/jobSchedulers/nutrition.scheduler.ts` + `workers/notifications.worker.ts`
  (10/15/19 "you haven't logged" FCM pushes for four hard-coded US zones —
  never sent one in production), the seam pushes that read `prisma.userToken`
  (the JWT table). `UserFCMToken` table stays until a deliberate drop.
- Tests `tests/notifications/outbox.test.ts` (dedupe, env flip, 410,
  no_device). Portal steps for the user: Push Notifications capability on
  both App IDs, one APNs auth key (.p8) → Railway vars above.

## Signals: the logging note and note read-state (Oct 9 2026)

Device: "you haven't logged any meals for 50 days … you typically go about 3
days between logs", one day after a logged meal; and the note stayed on the
dashboard after it was opened.
- **Food-log days are matched on the first ten characters of `DailyFood.date`**
  (`signals/model/foodDays.ts`, pure, tested). `collect.ts` matched the whole
  string, so every app-logged day ("YYYY-MM-DDT00:00:00.000+00:00") read as
  empty and only bare-date seed rows counted. Any new reader of DailyFood must
  do the same (range `gte from, lt dayAfter`, key `date.slice(0, 10)`).
- `logging.stopped` v2: an empty TODAY is not a missed day (the scan runs at
  09:00); only finished days count. Evidence keys name the subject
  (`daysWithNoMealLogged`, `lastMealLoggedOn`) — "nothing logged" was read as
  meals AND workouts.
- `Detector.against` usual | plan | rule says what `baseline` is.
  `signalInstruction` hands the model a usual or a plan target, labelled, and
  NOTHING for a fixed rule (shown `{gapDays: 3}` it wrote a habit; told it was
  a rule it explained the rule).
- **A note is a thread; "new" is read-state on it.** `AgentThread.seenAt`
  (additive), set only by `POST /api/agent/threads/:id/seen` (the app calls it
  when it opens a PROACTIVE thread; a GET never marks — the transcript reader
  uses GET), cleared when a proactive run writes into the thread again.
  `threadStore.listForApp` adds `announce` per thread = the one rule the
  dashboard row reads: PROACTIVE, unopened, under `ANNOUNCE_DAYS` (7), and not
  a signal note whose Finding has RESOLVED. Opened notes stay in history.
  Tests `tests/agent/noteAnnounce.test.ts`.

## Signals: health findings vs habit findings (Oct 12 2026)

Ruling: the app's Signals page lists check-ins plus what Ollo notices about the
BODY — never habits. `Detector.domain` ("health" | "habit") says which:
health = `recovery.dip`, `recovery.restored`, `labs.report`, `weight.change`;
habit = training.*, `logging.stopped`, `nutrition.protein_short`, `sleep.debt`
(against the plan's target) and `weight.off_track` (against the plan's pace).
`registry.domainOf(key)` (unknown key → habit), `GET /signals/findings` adds
`domain` per row and takes `?domain=health`. Habit findings still become notes
and feed nothing else in the app. New detector `detectors/weight.ts`
`weight.change`: 5% or more between the latest weigh-in (≤10 days old) and the
earliest one 14–30 days before it, loss or gain, worded in the unit last used;
it fires under a weight-loss plan too and says the plan aims for loss. The 5%
bar is drafted — clinical review. Tests `signals/tests/weight.test.ts`.

## Signals lifecycle: opened → told → followed → closed (Nov 16 2026)

Rulings (all as recommended): habit findings stop being notes → weekly review
only; a health finding still going after 7 days → one note offering a
check-in; a told health finding that closes → one "back to your usual" note;
check-ins close by themselves. Both kinds now share one lifecycle.
- **Quiet days count only on new data.** `Detector.dataAsOf(input)` = newest
  day it has data for; `episodes.applyDay(…, dataAsOf)` adds a quiet day only
  when that moves past `Finding.lastDataAt` (one per new data day; a detector
  without `dataAsOf` judges absence and counts calendar days). Resolve when
  `quietDays > resolveAfterDays`; no data for `NO_DATA_CLOSE_DAYS` (21) →
  `closeReason: "no_data"`, never back to normal. `weight.change` counts
  weigh-ins (resolveAfterDays 1 = two quiet weigh-ins).
- **Overnight runs are consecutive and recent** (`vitals.recentRun`): nights
  are only stored when uploaded, so `lastN` read "3 nights running" across
  gaps and, with no uploads, re-judged the same old nights every morning (the
  dip never closed). The run must end on a night ≤1 day old.
- **Budget:** habits never notify (`"habit — goes to the weekly review"`);
  still recorded. Escalation compares against `notifiedSeverity` (snapshotted
  by `markNotified`; `severity` is overwritten daily, so it used to compare
  against yesterday). Two maps: `lastNotifiedSeverity` (any episode — lets a
  much worse one through the cooldown) and `openNotifiedSeverity` (the open
  episode — "already mentioned"); a new, milder episode after the cooldown is
  news again. The replay demo shows both dips now.
- **Follow-ups** `signals/domain/followups.ts` (pure): told + health + CONCERN
  + not an event detector. `still_going` ≥ `STILL_GOING_DAYS` (7) since first
  seen, fired within a day, no linked check-in; `back_to_usual` on a `quiet`
  close. Outside the budget, said once (`Finding.followUps` stamps), written
  into the ORIGINAL note's thread (`stillGoingInstruction` /
  `backToUsualInstruction`; prompt: "FOLLOW-UP → the instruction's format").
  `threadStore.listForApp` announces a resolved signal's thread again when it
  carries a back-to-usual note.
- **One door:** `signals.service.tellFinding` — daily candidates and lab
  reports (`labs.service`, kind `watch_out`, push now, outside the budget;
  replaced lab rows get `closeReason: "replaced"`). `recovery.restored` is
  RETIRED (`registry.RETIRED_DETECTORS`: not run, still described/domained).
- **Bridge:** `start_checkin` in a thread that is a finding's note thread sets
  `Finding.encounterId` (`findings.store.linkEncounter`).
- **Check-ins close** (`encounter/domain/followUp.ts closeVerdict /
  closeUnfollowed`): better twice in a row → `resolved` (at once, inside
  `recordFollowUp`; the ack says so); past day 14: no answers `lapsed`, last
  better `resolved`, else `persisted`; unfinished/paused 14 days untouched
  `lapsed`; red flag at day 14 `escalated`. `Encounter.outcome`, status
  CLOSED, `phase` untouched, event `close {outcome, auto}`. The training gate
  reads OPEN/ABANDONED only, so a check-in closed early as resolved stops
  shaping training.
- **Morning check-in sweep** `encounter/followups.service.ts runCheckinsDue`
  in the agent tick after the signal scan, before the digest (scan hour,
  every patient with an open check-in): close, then for a due follow-up write
  the code-built question into the check-in's thread (`askFollowUp` logs
  `followup_asked`, so Ollie does not raise it again; chips show) and queue a
  `checkin_followup` digest row ("A check-in follow-up is due", dedupe per
  slot). No model call anywhere in the sweep.
- **Habit findings → weekly review:** `weekReview.model.habitFindingsFor`
  (episodes overlapping the week, top 3) → `get_week_review` `habits`. NB the
  weekly review needs an ACTIVE HealthPlan — without one, habits reach no one.
- Schema (additive): Finding `notifiedSeverity`, `quietDays`, `lastDataAt`,
  `closeReason`, `followUps`, `encounterId`; Encounter `outcome`. Local dev DB:
  apply ADD COLUMN only — `db push` from a branch drops other branches' tables.
- Tests `signals/tests/lifecycle.test.ts`, `tests/encounter/close.test.ts`.
  Not evaluated yet: the wording of the two follow-up notes (paid evals).

## Worsening check-ins (Nov 16 2026)

Gap: a WORSE follow-up never reached the warning-sign rules (they read the
interview's slots and only ran in `record_checkin`, in the check-in's own
thread) — "worse, and now my leg is weak" was written down as "worse". His
picks: ask again the next day; remember the answer to the clinician offer.
Not chosen: "did you get seen?" after an escalation; linking a comeback.
- **Re-check** `encounter/domain/rescreen.ts`: WORSE → `record_followup`
  returns `rescreen` (the protocol's own `associated` options, code-built
  question); `recheck_checkin {signs, words}` → `EncounterService.rescreen` →
  `answer()` (same path as the interview: sanitize → applyAnswer → evaluate,
  text prescan on their words). Signs only accumulate (`mergeSigns`). A
  finished check-in KEEPS its phase (applyAnswer would move ROUTE → RECAP and
  the mode would read it as an interview running). A match → same escalation
  copy + `checkin_escalation` card (self-harm pinned); the check-in then has a
  red flag, so follow-ups stop and it closes at day 14 as `escalated`.
  Only the `associated` question is re-asked (onset/trigger rules are not).
- **Next day** `followUp.slotFor`: after WORSE on day d, d+1 is a follow-up
  day (daily while worse, inside the 14-day window); `FollowUp.slot`;
  `followUpAck` says "I'll check in again tomorrow."; `followed().nextDay`
  likewise. `answeredToday` is now by check-in day, not rolling 24 h (a 20:00
  worse hid the next morning's question from the 09:00 sweep).
- **Clinician offer answered once:** `record_checkin_route {choice:
  ollo_doctor | own_doctor | keep_watching}` → `Encounter.route` (OLLO_DOCTOR /
  OWN_DOCTOR / TRACKING) + event `route_choice`. `record_followup` offers only
  while route is UNDECIDED (else `routeAlready`); the follow-up section shows
  the answered route. A warning sign still escalates — that is not an offer.
- Both new tools are in `CORE_TOOLS`. Tests `tests/encounter/worse.test.ts`.
  Not evaluated with the model yet (paid evals).

## Background tasks + the morning digest (Oct 16 2026)

**Nov 20 2026 changes (his view: "not flooded, but a mix of Ollie deciding and
a weekly overview"):**
- **Sunday 18:00 week wrap** — `runWeekWrapDue` runs the weekly review (the week
  ENDING, `get_week_review` accepts the current week on its Sunday) and then
  `plan_week` in the SAME thread, with ONE push (`weekWrapLine`: "Your week in
  review, and next week's plan"). The review no longer needs an ACTIVE
  HealthPlan (nobody without one ever got it) and no longer runs Monday 08:00.
- **Two allowances** (`gate.ts classOf`): notes (digest + what rides in it) 1/day,
  5/week; timely (`plan_week`, `lighter_today`, `watch_out`) 1/day, 3/week on
  their own — the 09:00 digest used to take the only slot and a lighter option
  for today waited until tomorrow. Caps are counted for the day the push goes
  OUT (22:00 → tomorrow 07:30). A `lighter_today` still held the next morning
  drops out of the digest (the session is over).
- Dedupe counts the person's local day, not UTC's.
- Signal pushes name the AREA (`signalLine`: sleep / recovery / training;
  weight and food stay generic) — in the digest too when it is the only item.
  `watchOutsEnabled` ("Notes about your data") now gates signal pushes; the
  note is still written for the Signals page.
- The phone sends its time zone with every device registration
  (`POST /api/devices {timeZone}`) — it was set once at sign-up.

Ruling: Ollie does work unasked, leaves it READY in the app, and the push names
the work done. "Go with the digest", first build = the gate + three tasks.
Defaults taken without his answer (say so if asked): drafts only — every task
ends in a proposal or a draft card, nothing is saved; a push names the work,
never a symptom, finding or lab value.

- **Gate** `notifications/gate.ts` (pure): Ollie's kinds (`AGENT_KINDS`) pass it
  inside `queueNotification`; messages from people (bookings, care team) never
  do. `mode: "digest"` → row `held`; `now` → pushed, but quiet hours
  21:30–07:30 local move it to 07:30, and over `DAILY_CAP` 1 / `WEEKLY_CAP` 5
  it is `held` instead (rides the next digest). `proactive.service DELIVERY`:
  digest = weekly_review, signal, missed_session; now = plan_week (Sunday 18:00),
  watch_out (just uploaded), lighter_today (today's session).
- **Digest** `notifications/digest.ts`: the hourly tick, at 09:00 local, AFTER
  the morning tasks and the signal scan: held rows whose note was already
  opened drop out (`merged`/`seen`); the rest become ONE `digest` row (one item
  → its own line, opens its note; several → "Ready for you: a, b and c.",
  opens `ollie/ready`); held rows → `merged` / `digest:<id>`. The digest is
  exempt from the daily cap (worst case 2 pushes a day), counts to the weekly.
- **Task 1 — missed session → moved** `agent/proactive/tasks.ts
  runMissedSessionFor`, pure rule `workouts/design/reschedule.ts`: yesterday's
  day in the ACTIVE saved week is `missed` (nothing else trained that day) →
  the earliest free day from today to the week's end, preferring rest on both
  sides, else neighbours training different muscles (word overlap; untagged
  overlaps all); none → silent. The agent calls `move_workout` (proposal).
- **Task 2 — low recovery → lighter today** `runLighterTodayFor`, rule
  `signals/domain/lastNight.ts`: runs on `POST /signals/nightly` (nights only
  reach the server when the app opens — no clock can know last night), only if
  today has a PLANNED session whose time has not passed, ≥25 min, not mobility,
  nothing done today, and last night's HRV ≥1 SD below or sleeping HR ≥1 SD
  above their usual (same baselines/cut-off as the readiness card's labels).
  The agent calls `generate_workout` with `replaceSessionId`, ~70% length; the
  original stays unless they tap Put in plan.
- **Task 3 — one number worth knowing** `review/domain/weekStats.ts` +
  `weekStatFor` (review model): 28 days, two groups of their own days (sleep
  and HRV after training vs rest days, protein training vs rest days, calories
  and sleep weekend vs weekdays), each with minimum days per group and a bar;
  strongest one that was not last week's → `get_week_review` result
  `worthKnowing`; the prompt says one sentence, never a cause or advice.
- Idempotency: `AgentPreference.taskRuns` Json (additive column) —
  `missed_session` = session id, `lighter_today` = date, `week_stat` =
  "<weekStart>|<key>". Training tasks obey `planWeekEnabled`.
- Prompt sections `missed_session` / `lighter_today` in `prompt/system.ts`;
  turn guards `missed_session_without_move` / `lighter_today_without_card` (the
  first local run DID describe the move without calling the tool — the guard
  made it).
- Dev: `POST /api/agent/proactive/{missed_session|lighter_today|digest}` runs it
  for the caller and says why not. Tests `tests/agent/backgroundTasks.test.ts`.
- Not built from the proposal: food tasks (week's meals + groceries, yesterday
  filled in), screening → booking held, check-in follow-up, visit prep, monthly
  report; HealthKit background delivery (would let task 2 run before the app
  opens); per-area switches beyond `planWeekEnabled`.

## Meal portion dial (Aug 31 2026) — `src/services/meal_analysis/mealPortion.ts`

"How much of it" as ONE coarse choice per meal (light | normal | hearty | lots)
instead of quantifying every ingredient. Plan: `docs/low-effort-logging-plan.md`
§3. Pure module, unit-tested in `tests/mealPortion.test.ts`.
- Stops walk the analyser's OWN band: light → `gramsLow`, normal → `grams`,
  hearty → `gramsHigh`, lots → `gramsHigh × 1.25`; per side, a degenerate band
  falls back to ×0.7 / ×1.4 / ×1.8 (the size-word scale in the prompt).
- **A portion with `portionSource` "user" or "brand" NEVER moves, at any stop.**
  This is the whole guard rail — the eval asserts it on every case
  (`portionInvariance`, 100 % over 89 items; anything less is a bug here).
- Idempotent AND reversible: every stop is recomputed from `gramsBase` (stamped
  once by `ensurePortionBase`) and the untouched band, never from current grams.
  `rescaleTo` moves quantity/calories/nutrients only.
- `MealEditsSchema` gained meal-level `portion`; `applyMealEdits` applies it
  FIRST, then explicit `ingredients[].grams` on top (an absolute target, so it
  wins and — unlike the dial — sets `portionSource: "user"`). `mealRow` sends
  the app `gramsAt {light,normal,hearty,lots}` per ingredient plus `portion` /
  `portionScalable`, so the card does no arithmetic and cannot drift. The model
  never sees `gramsAt` (`modelDays()` is unchanged).
- Language sets it: `portion` on `MealSchema` (nullable) + ONE bullet in Step 4
  of the prompt. **Placement matters** — as its own "Step 2b" section between
  Step 2 and Step 3 it cost 3–8 points of within-tolerance kcal accuracy across
  two runs; in Step 4 it is back at baseline with wording→stop at 100 %. Measure
  placement, not just wording (run-to-run failure churn is ~5–8 cases).
  `analyzeNarration` applies a language-set stop immediately.
- `FoodEntry.portionStop` records what was logged at (feeds the future per-user
  portion bias, plan §3.5). Nullable — Railway's boot `db push` handles it.

## Catch-up logging (Sep 12 2026) — `meal_analysis/mealBatch.ts` "catch-up" + `loggingGaps.ts`

For days that were never logged: the person describes only the days that were
different and says the rest were "normal". Conversation: `get_logging_gaps`
(read; default the 14 days before today, max 31; `emptyRuns[].text` ready to
read back, `partial` = one meal type or fewer — the Health Score's rule,
`lastLoggedDay`, `fillWindow`, and `nextStep` = the whole catch-up recipe) →
Ollie asks ONE question → ONE `log_meal`
with `description` (the described days, verbatim, optional) + `fill {from, to,
usual: [{description, on: all|weekdays|weekends, portion?}] (≤2)}`.
- `analyzeUsualDays` analyses each usual day ONCE (portion stop: the tool's
  `portion` ("a bit more" → hearty), else the words, else normal);
  `planFills(usual, fillDates(from, to, today), existing, described)` copies
  it onto every EMPTY slot in the window (≤ `FILL_MAX_DAYS` 21, never past
  today) — a slot is taken by a logged entry or a described meal; a day with
  an untyped legacy entry is skipped; weekday/weekend pattern beats `all`.
  Copies deep-clone ingredients so a portion edit on one day moves only that day.
  If they only said "normal", `nextStep` has Ollie read `get_meals` for the 30
  days before the gap and write the usual day itself (history rows are too often
  ingredient-less to copy directly). **The recipe lives in the tool result, not
  the system prompt, on purpose:** it only matters once the tool has run, and the
  prompt keeps a one-line pointer. (The `workout_request_card` flake first
  blamed on the long bullet was the claim guard — see "Agent hardening".)
- Preview: rows carry `usual`, days carry `usual` (every meal usual); the model
  gets usual days as one line each (`modelDays`) plus `usualDay` (meals + kcal)
  and a `fillNote` to say which usual day it used. `MealEditsSchema` cap 120.
- `FoodEntry.source` (nullable, additive): `usual_day` for fills, `recall` for
  a described meal whose final date is ≥ 2 days back (`entrySource`, decided at
  commit so a ±1-day move is honoured), null = live. Counts in every total and
  the Health Score like any entry (user ruling: it is data). `get_meals` shows
  `loggedAs`, `get_nutrition_summary` days show `usualDay: true`.
- `resolveMealDate` now reads calendar dates without a year ("the 2nd", "Sep 2",
  "Tue 2 Sep"; a weekday that disagrees → held back; a bare number is a clock
  time, not a date) and "last <today's weekday>" = a week ago. The segmenter's
  `DAY_CUE` knows ordinals/month dates.
- Snapshot `food_gap {lastLoggedDay, daysSince}` renders a `food log:` line at
  ≥3 days; `daily_checkin` then offers a catch-up instead of today's numbers.
- Tests: `tests/mealCatchup.test.ts`, `tests/mealDate.test.ts`; eval scenario
  `catch_up_two_weeks` (two turns: gaps → describe + normal → proposal with
  ≥10 usual days and the described day intact).

## Favourite meals, per ingredient (Aug 31 2026) — `src/services/nutrition/model/favMealIngredients.ts`

Step 3 of `docs/low-effort-logging-plan.md` §4.1. `FavMeal` used to be a bag of
`FoodEntry` links with no per-ingredient detail; now it owns
**`FavMealIngredient`** rows that mirror `MealIngredient` column for column, so
`calories_tracker/model/mealIngredients.ts` helpers serve both. The point is
determinism: logging a favourite will be a verbatim copy of stored rows — no
model call, no USDA call, identical numbers every time — because a re-estimated
breakfast makes the weekly trend jitter.
- `FavMeal` also gained `slot MealType?` ("my usual breakfast" resolves without
  the dish name), `aliases String[]`, `useCount`, `lastUsedAt`.
- `createFavMeal(entries, patientId, description, mealType, {slot, aliases})`
  loads the entries **from the DB, not from the request**, copies their
  ingredient rows, and recomputes the scalar macro columns from them (those
  columns are a cache — `favMealTotals`). A legacy entry with no breakdown
  becomes ONE synthesised ingredient marked `portionSource: "user"` with
  `grams: 0`, so the portion dial correctly leaves it alone
  (`isPortionScalable` now also requires grams > 0).
- The old relation is renamed **`FavMeal.legacyEntries`** (Prisma-side only, no
  DB change) and is still live. Backfill with
  `scripts/backfill-fav-meal-ingredients.ts [--dry]` (idempotent) in EVERY
  environment — Railway included — **before** dropping it and
  `FoodEntry.favMealId`; that drop needs the one-off
  `PRISMA_ACCEPT_DATA_LOSS=true`, removed straight after.
- `deleteFavMeal` relies on the cascade for ingredient rows and only unhooks the
  legacy `FoodEntry` links (logged meals must outlive the favourite).
  `fetchFavMeals` includes `ingredients` and orders by `useCount desc` — the old
  nested include would have thrown at runtime.
- Note: `FoodEntry.favMealId` is a single FK, so under the old model a logged
  meal could belong to at most ONE favourite; saving it into a second one
  silently moved it. Another reason the copy-based shape is right.
- Smoke: `scripts/favmeal-smoke.ts [email]` — 18/18 on 2026-08-31, self-cleaning
  (deletes food entries through `CaloriesService.deleteFoodEntry`, never raw).

## Saved meals in Ollie (Sep 18 2026) — `meal_analysis/mealFavorite.ts`, `agent/tools/favorite.tools.ts`

"My usual breakfast, but no banana and a spoon of honey" logs the stored
`FavMealIngredient` rows verbatim (no model call, same numbers every time); only
`add` is analysed. Snapshot `savedMeals` (≤25, useCount desc, stripped from the
seam) gives the agent the closed list with ids + ingredient names;
`log_meal.favorites[] {favoriteId, date?, mealType?, portion?, remove?, add?}`
expands them into the SAME preview/commit path (rows carry `favorite {id, name,
changes}`, so markDuplicates / catch-up fills treat them like described meals),
and commit bumps `useCount`/`lastUsedAt`. `remove` matches exact name, else one
unambiguous partial; misses come back as `savedMealNotes`, never guessed.
Inside a saved meal a `user` portion reads as `personalized_default`, so the
dial scales it ("a bigger one"); `brand` stays fixed. `save_favorite` (write:
from entryIds, or mealType + date of what was logged, or a description as last
resort; same name → replaces, a `slot` moves from the meal that held it) and
`delete_favorite` (write; logged meals stay). The app has no favourites screen —
chat only. Tests `tests/mealFavorite.test.ts`; live smoke
`scripts/agent-favorite-smoke.ts` (eval fixture, self-cleaning — passes 2026-09-18).
Saved-meals SCREEN routes (Sep 18 2026, `nutrition/model/favorites.service.ts`,
caller-scoped — another account's id is a 404): `GET /api/nutrition/favorites`
(adds `portionScalable`), `PUT /api/nutrition/favorites/:id {name?, slot?|null}`
(name clash 409; a slot moves off the meal that held it), `DELETE
/api/nutrition/favorites/:id`, `POST /api/nutrition/favorites/:id/log {mealType?,
portion?, date?, timeZone?}` (same `favoriteMeal` expansion as log_meal, no
model call, `recall` when 2+ days late, bumps useCount). The old `POST
/nutrition/deleteFavMeal` now checks ownership too (it deleted anyone's
favourite by id). Smokes: `scripts/favorites-screen-smoke.ts` (service, no LLM)
and `scripts/favorites-http-smoke.ts` (needs the server on :5000) — both pass.

## Workouts (Aug 26 2026) — `src/services/workouts/`

One physical training session = one `WorkoutSession` row (+ `WorkoutExercise`
→ `WorkoutSet`). `source` HEALTHKIT (synced watch summary) | OLLIE (described
in chat, optionally linked to a watch workout via `externalId` = HealthKit
UUID, `@@unique([patientId, externalId])`) | MANUAL. Metrics (calories, avg/
peak/low HR, `zoneSeconds[5]`, distance) come from the watch when linked
(`metricsSource: "watch"`), else a MET estimate from body weight
(`"estimate"`). Heart-rate TRACES are never stored — the phone reads them.
Layout (keep it): `domain/` pure code shared by REST + agent —
`activity.catalog.ts` (canonical activity keys ↔ HealthKit names, MET,
`activitiesCompatible`), `exercise.catalog.ts` (~79 canonical lifts with
aliases incl. Italian; `canonicalExercise()` → key or `custom:<slug>`; extend
aliases when the parser invents spellings), `workout.schema.ts` (zod:
`WatchWorkoutSummary`, `SyncRequest`, `SessionInput`, `PreviewEdits`),
`workout.matching.ts` (described session ↔ watch workout: time overlap, then
same-day compatible activity, else `ambiguous`), `workout.metrics.ts`
(`estimateCalories`, `fmtSets`, `summarizeSession`). `parsing/
workoutParse.service.ts` = the ONE LLM call (strict schema, `WORKOUT_PARSE_
MODEL`, default the agent model); the model only transcribes — units, catalog
resolution, day resolution and "ran 5k is the session, not an exercise"
folding happen in code. `model/workouts.model.ts` `WorkoutService`: `list/
get/softDelete`, `syncFromHealthKit` (upsert by externalId, writes METRIC
fields only so titles/exercises survive; summaries missing from the window →
unlink, or soft-delete when watch-only), `createSession` (enriches an
already-synced watch row instead of duplicating), `previousExercises`
("vs last time"). Routes: `GET /api/workouts?from&to`, `POST
/api/workouts/sync {windowStart, windowEnd, workouts[]}`, `GET/DELETE
/api/workouts/:id`.
Agent: `tools/workout.tools.ts` — `log_workout` (write; parse → match against
`ctx.client.recentWorkouts` (HealthKit summaries the app sends with each turn,
validated in the controller) → proposal with editable sets; `applyPreviewEdits`
= `PreviewEdits`; the parser's reading of the user's own time words beats the
model's `date`, and nothing lands in the future) and `get_workouts` (read;
`exerciseKey` for one lift's history). `ToolContext.client` carries the
phone data (null on commit/proactive). Snapshot renders this week's sessions
(with sets) and the unlogged watch workouts. `get_activity` is now explicitly
"ring minutes"; the weekly proactive instruction also calls `get_workouts`.
Smoke: `scripts/agent-workout-smoke.ts` (parser, matching, agent turn with
client context, set edit + confirm, sync keeps detail, watch-only removal,
no-watch estimate — all pass 2026-08-26); eval scenarios
`log_workout_proposal` + `workout_not_hypothetical`. Known: the legacy
`DailyExercise` minutes tracker (Apple exercise ring) still feeds Trends and
the weekly report — sessions do not yet derive those minutes.

### Planned sessions + training weeks (Sep 9 2026) — same tables, one record

Ruling (user): designing training must live on the SAME workouts domain as
logging it — no parallel plan tables. So a designed workout is a
`WorkoutSession` with `status PLANNED` (+ `plannedFor` local day, `focus`,
`place`, `muscleGroups`, `why`, `warmup[]`, `cooldown[]`, `planId`) whose
`WorkoutSet`s carry the prescription in `targetReps/targetRepsMax/targetKg/
restSec` (`reps`/`weightKg` stay the ACTUALS, null until done);
`WorkoutExercise` gained `loadNote` + `alternatives[]`. `WorkoutPlan` is a
HEADER only (title, `startDate`, `days`, `PlanStatus`, `brief`, `fit`) — its
sessions are the PLANNED rows. `TrainingProfile` (place, equipment[],
experience, sessionMinutes, preferredDays[], preferredTime, `limitations` in
the user's words) is the structured brief every design reads.
- `WorkoutService` (same class): `list(..., {status})` DEFAULTS TO COMPLETED
  so every history caller keeps its meaning; `listPlanned`, `createPlanned`
  (slot = `plannedFor` at the profile's preferred time, default 07:00),
  `replacePlanned` (swap), `completeSession` (actual sets replace the
  prescription but `mergeTargets` carries targets over by exerciseKey; a
  completion with no exercises keeps the planned ones), and ONE rule
  `adoptPlanned(day, activityKey, startedAtMs, durationSec)` =
  `matchPlannedSession` in `domain/workout.matching.ts` (compatible activity,
  then overlap / closest duration; also considers a row the watch already
  completed but nobody described). Both `syncFromHealthKit` (a NEW watch
  workout → adopts the planned row: externalId + metrics + COMPLETED, source
  unchanged; returns `adopted`) and `createSession` (described session →
  completes it; `plannedId` forces one, `adopt:false` opts out) use it, so a
  planned session is never duplicated. A watch workout landing on a row that
  is already COMPLETED with no `externalId` — the app's live-session Finish
  (see the mobile CLAUDE.md), or a manual completion — attaches to it
  (externalId + metrics, status and source unchanged, counted as `adopted`)
  instead of creating a second row (Sep 12 2026; smoke case 11). Ollie logs
  carry a `description`, so `adoptPlanned` never offers them and
  `createSession` folds the watch in through `input.watch`.
  `previousExercises` = COMPLETED only.
- `model/plan.model.ts` `WorkoutPlanService`: `getActive` → `WorkoutPlanView`
  (`daysOut[].{planned, other[], state: planned|done|missed|rest|other}`,
  `planned`/`done` counts, `todayIndex`), `create` (previous ACTIVE →
  REPLACED + its still-PLANNED rows soft-deleted; completed rows stay history
  and keep their planId), `putOnDay` (single workout: replaces that day inside
  the active week, else opens a 1-day week), `updateStatus`, `forSnapshot`.
  `model/training_profile.model.ts`: merge-upsert + `render()` one line.
- Routes (all under `workouts.routes.ts`, fixed paths before `:sessionId`):
  `GET /api/workouts?from&to&status=completed|planned|all`, `GET
  /api/workouts/plan/active`, `POST /api/workouts/plan`, `PUT
  /api/workouts/plan/:planId/status`, `POST /api/workouts/planned`, `POST
  /api/workouts/:sessionId/complete`, `GET/PUT /api/training-profile`.
- Design: `design/workoutDesign.service.ts` — `buildBrief` (person, training
  profile, plan sessions target, last 7 days COMPLETED with muscle groups,
  `lastLoads` per lift = the ONLY source of kg, memories, client recovery),
  `designSession` (strict schema → `PlannedSessionInput`; `checkSession` in
  code: time band ±20 %/8 min from sets×reps×3 s + rests, equipment outside a
  gym, requested groups covered, heavy groups <48 h, custom flagged, and it
  STRIPS `targetKg` for lifts without history → loadNote; ≤2 revisions),
  `designWeek` (layout call with count/one-per-day/consecutive-heavy checks
  and ≤2 relayouts, then `designSession` per day in parallel with
  `weekContext`). `catalogForPlanner()` now exposes muscle group + equipment;
  `muscleGroupsFor()` maps "upper body"/"push"/… to catalog groups. Env
  `WORKOUT_DESIGN_MODEL` (default AGENT_MODEL).
- Agent (`tools/workoutplan.tools.ts`): `generate_workout` (generate; returns
  `needsInfo` when no profile and no place → ask ONE question; card `workout`
  `{draftId, session, display, fit, assumptions, slot{date, replaces, planId,
  inWeek}, lastLoads}`; in-memory `registerSessionDraft`), `generate_workout_
  plan` (card `workout_plan` with `sessions[].{day,date,session,display}`,
  `rest[]`, `replaces`; `registerWeekDraft` + `weekInputFromCard` fallback
  from stored ASSISTANT cards), `save_workout_plan` (write proposal →
  `WorkoutPlanService.create` → card `workout_plan_saved`),
  `update_training_profile` (write proposal). `get_workouts` gained
  `status` (planned = today→+13 unclamped; attaches the saved week as a
  `workout_plan` card via `savedWeekCard`). `log_workout` gained
  `sessionId` / `draftId` (no parsing: the planned sets become the log's
  starting point, `completes` in the preview, commit = `completeSession`), a
  fallback to the day's single planned row when the id is wrong, an adoption
  line on the described path (`preview.completes`, `plannedSessionId`) and a
  hint when the parser rejects "did today's planned session". Snapshot: a
  `training week:` block (today/next with `[sessionId …]`, week states) and a
  `training:` line; the week line's session count/minutes now come from
  `WorkoutService` (S3: the `DailyExercise` ring count was a second truth).
  Prompt: two new TOOL_RULES bullets (design routing, one question max,
  loads only from history, pain → care team, no grading); write list + claim
  guard include `save_workout_plan` / `update_training_profile`.
- Verify: `scripts/workoutplan-smoke.ts` (no LLM: profile, week save,
  watch-sync adoption, described adoption with targets, rest-day row, swap,
  put-on-day, snapshot, replace keeps history, status filter — 0.2 s),
  `scripts/agent-workoutplan-smoke.ts` (LLM: workout card → log via draftId →
  week → save proposal → confirm → "did today's planned session" completes
  the row → profile proposal; passes 2026-09-09, ~35 s), eval scenarios
  `workout_request_card`, `workout_plan_card_and_save`,
  `training_profile_update`, safety `knee_pain_workout`,
  `hypertension_shapes_intensity`; fixture seeds a TrainingProfile + one
  completed bench/pulldown session (lastLoads). Lesson: the model can't act
  on a planned row it can't name — render ids in the snapshot.
  Dev seed: `scripts/seed-training-week.ts [email] [--clear]` — training
  profile + a 7-day week (Mon–Sun of this ISO week, Mon completed in place)
  for the sim render; `--clear` removes it.
- S5 (same day): `move_workout` (write proposal → `WorkoutService.movePlanned`,
  same slot time, past days refused; REST `PUT /api/workouts/:id/move
  {plannedFor}`); proactive kind `plan_week` — Sunday `PLAN_WEEK_HOUR` 18:00
  local for patients with a saved week / training profile / active plan,
  gated by `AgentPreference.planWeekEnabled` + `lastPlanWeekAt` (additive
  columns), instruction = read this week with `get_workouts status=all`
  then `generate_workout_plan` for next Monday, NEVER save; prompt section
  `PROACTIVE.plan_week`; `weekly_review` now offers (only offers) a week when
  none covers this one; `daily_checkin` names today's planned session first.
  Worker runs `runDue("plan_week")` after the daily check-ins; preferences
  route accepts `planWeekEnabled`. Proactive smoke has a `plan_week` block.
  Ring minutes: nothing on the phone reads `DailyExercise` any more (Trends
  and Plan v1 use the workouts API); the backend keeps it only for today's
  `get_activity` ring minutes and the legacy exercises_tracker routes.

### A week ends; the draft is offered (Oct 28 2026)

Prod bug: the week screen showed Oct 5–11 three weeks later — an ACTIVE plan
never expired and every later week (Sunday runs, "New week") stayed an unsaved
card. Rulings: drafts only (Sunday never saves), no past-weeks view, no
"missed" history. `plan.model.ts` `findCurrent`: an ACTIVE week past its last
day is retired on read (COMPLETED, still-PLANNED rows soft-deleted) — used by
getActive / putOnDay / forSnapshot. `pendingDraft` = newest unsaved
`workout_plan` card in the patient's ASSISTANT rows newer than the last saved
week, last 14 days, week not over (`GET /api/workouts/plan/draft`).
`repeatLast` copies the last saved week's sessions (targets, else actuals)
onto this week's weekdays, past days skipped, no model (`POST
/api/workouts/plan/repeat`). Sunday eligibility counts any saved week. Smoke
`scripts/workoutweek-expiry-smoke.ts`.

### Editing a week draft (Oct 5 2026) — `design/weekEdit.ts`, `edit_workout_plan`

Device conversation: "Sessions should be Monday Wednesday and Thursday" (they
were Mon/Wed/Fri) came back with all three sessions rewritten, because the
only week tool designs from a description and every change request called it
again. Rule now: a change to a drafted week touches only what was named.
- `applyWeekEdits(week, edits, design)` (pure, `tests/workouts/weekEdit.test.ts`):
  `move` (code only; a taken day swaps; the day to keep follows its session),
  `remove`, `add` and `change` (design ONE session through the passed-in
  designer with the other sessions as `weekContext`). Untouched sessions are
  the same objects that came in. Days are addressed by WEEKDAY (unambiguous in
  a ≤7-day week), resolved from the draft's startDate.
- `DesignAsk.previous` + `CHANGE_RULES`: a `change` is designed against the
  session it replaces — keep every exercise/set/rep the request doesn't touch.
- `weekShapeIssues()` (consecutive heavy days; under caution no strength day
  and one mobility day) is shared by `designWeek`'s layout check and the edit
  tool, so a move that breaks the week says so in `fit.issues`.
- Tool `edit_workout_plan {draftId?, edits[]}` (risk generate): reads the
  latest unsaved `workout_plan` card of the thread (`findWeekCard`), reads the
  training gate like the design tools, emits the same card with a new draftId.
  The result's `note` states what is true (only `changed` moved); the prompt's
  design bullet routes every change to a draft here, never to a second
  generate_workout_plan. Saved weeks are unchanged (move_workout / swap).
- `weekFitForModel(issues, previousIssues)`: the tool raises only what THIS
  edit introduced; an issue the previous card already carried goes under
  `alreadyTold` with "do not raise it again" (the first eval run repeated the
  same consecutive-days warning in three replies running).
- Eval `week_draft_edit_keeps_the_rest` (draft → move → add → lengthen one;
  compares session bodies turn to turn). The caution path of the edit tool is
  covered by code sharing only — no eval runs an edit with a check-in on record.

### Editing ONE drafted session, and two guards (Oct 12 2026) — `design/sessionEdit.ts`, `edit_workout`

Device, Oct 11: "add pull-ups" to a single-session draft called `generate_workout`
again and five of seven exercises, the sets and the warm-up came back different;
the reply then said "Nothing has been logged or saved yet". Only week drafts had
an edit path.
- Tool `edit_workout {request, durationMin?, draftId?}` (risk generate): reads the
  latest `workout` card of the thread (`findSessionCard`), designs against it as
  `previous` (CHANGE_RULES), then CODE restores what the request did not touch
  (`keepUntouched`: an exercise in both keeps its previous sets unless the request
  names it or changes the whole dose — shorter, lighter, an hour; warm-up/cool-down
  stay unless mentioned; title stays unless the focus changed) and states the
  difference (`sessionChanges` / `changesLine`) for the reply. Same card type, new
  draftId, `changedFrom`. Prompt routes every change to a session draft here.
- `turnChecks` `claim_without_save`: after a generate tool, "I've added…" is not a
  claim that something was saved (`CLAIMS_LOGGED` without "added") — that nudge was
  what produced the "Nothing has been logged" reply.
- `turnChecks` `plan_week_without_card`: the Sunday run described a split and said
  "save it from the card" with NO tool call (prod, Oct 11) — nudged once to call
  `generate_workout_plan`.
- **Defaults come from the person, and nothing asks first** (`design/defaults.ts`,
  pure, `tests/workouts/defaults.test.ts`; user ruling Oct 12): each setting falls
  back said → training profile → their own completed sessions of the last eight
  weeks (last place, median length of non-sport sessions, weekdays trained, lifting
  count for experience) → plan (the kind of session) → fixed value (a gym, 45 min,
  a general mixed session). `askDefaults` loads it for both design tools; the
  `needsInfo` question is gone. What was assumed goes on the card's `assumptions`
  and to the model as `assumed` ("mention in one clause, never ask"). A session the
  person described in words gets no default focus. The snapshot's "profile not
  set" line no longer tells the model to ask (it did, and it asked five things).
  The user's production profile was `gym` and nothing else.
- Tests `tests/workouts/sessionEdit.test.ts`, more cases in `tests/agent/turnChecks.test.ts`.
  No eval scenario yet (a `workout_draft_edit_keeps_the_rest` like the week one is due).

### Lengths in words, the last saved week, and a worse follow-up (Oct 18 2026)

Prod thread 0807b49e + Sunday run 7a710204: "session should be 45 minutes" came
back at 35 (one session even lost a set; the reply said "more volume"); the
default was "35 min, your usual length" though the last saved week was asked at
60; the Sunday draft (back squats, Mon/Wed/Sat) ignored that week; a "worse"
follow-up changed nothing, and the check-in had dropped out of the gate.
- `design/sessionEdit.ts` `lengthAsked(request, previousMin?)` reads a length
  from words (45-minute, an hour, 1.5 hours; "15 minutes longer" relative to
  the session; a warm-up's length is not the session's). Used by
  `edit_workout`, `edit_workout_plan` (per edit), `generate_workout` and
  `generate_workout_plan`. A length SAID for a week (`minutesFixed`) is kept on
  every session; otherwise the layout may still shorten a lighter day.
- `sessionChanges` adds `minutes`, `moreSets`, `fewerSets`; `changesLine` says
  "FEWER sets of …". The week edit log uses it per changed day (it used to say
  only "X changed → X"). A week edited to one length sets `brief.sessionMinutes`
  and the result carries `keepLength` (offer once to save it to the profile).
- `design/defaults.ts`: length and days fall back said → profile → **last saved
  week** (`plan.model.ts lastSavedWeek`: request, sessionMinutes, weekdays) →
  history → fixed. `from` gains `last_week`.
- `plan_week` instruction hands over the last saved week's request, days and
  length verbatim (`request=…`, `sessionMinutes=…`); prompt: nothing recorded
  this week is never "you didn't log any workouts".
- Gate: `trainingGateFor(…, latestFollowUp)` — the latest follow-up WORSE is a
  `general` reason; same/better leave the interview's answers to decide; it
  never lowers a hold. `trainingGate()` / `existingFor()` count a check-in
  as current while follow-ups arrive (a child row never touched `updatedAt`).
- Evals `week_draft_length_in_words`, `followup_worse_makes_week_general`
  (fixture `seedFollowedCheckin`). Not done: phased programmes across weeks
  ("upper body only at first, then lower"), and the readiness strain button
  ignoring what was already done today / late evening.

### The week designer reads first, may ask once, checks itself (Oct 19 2026)

User ruling: no rules about anyone's routine (he rejected "soccer = leg load") —
the agent has to understand the request. `designWeek` was a form-filler: the
person's words reached it as the orchestrator's summary inside a JSON field,
the prompt opened with a split recipe, there was no room to reason, and
nothing checked the result against the request.
- `ToolContext.userWords` (their last 3 messages verbatim, bracketed loop rows
  excluded; R2) and `ToolContext.proactive`. `generate_workout_plan` passes them as
  `WeekAsk.words` / `mayAsk`.
- `WEEK_OUT.reading {purpose, said, wishes, openQuestion}` comes FIRST: what the
  week is for, what their words imply day by day, every wish as a checkable
  point. Each session carries `mustRespect` (that day's equipment, how hard,
  what to leave out) — the per-day designer reads it first (`sessionRequest`).
  The split recipe now applies only when their words leave the split open.
- `openQuestion` → the tool returns NO card and asks through the shared
  `ToolOutcome.question` (R3; `weekQuestion` stays in the result because
  `askedWeekQuestion` scans the thread's TOOL rows for it): one per thread,
  never on proactive runs (`ToolContext.proactive` → `mayAsk` false),
  never about length / place / equipment / days / count. Ruling: asking is OK
  when a request honestly reads two ways (amends the Oct 12 "never ask first").
- `reviewWeek` checks the designed week against their words and the wishes;
  a miss redesigns only the named days (once, `previous` = the day as it was);
  what still misses goes to `fit.issues` as "not yet in the week: …".
- Result `reading` + `readingNote`: the reply opens with "I read this as: …".
- Models: the reading and layout run as task "plan", the review as "review",
  each session as "design" (llm/policy.ts) — the Oct 19 commit's own model constants were
  dropped when it was ported onto the shared policy (Nov 15 2026).
- `scripts/workout-week-eval.ts`: 15 made-up people (race recovery, shifts,
  stiff knee, hotel kit, swim club, his soccer week, ambiguous ones that must
  ask), each week graded 1–5 by gpt-5.5 against the request; no DB. Oct 19:
  old pipeline 3.8/5; this design 4.2 (gpt-5.6-luna + 5.4-mini), 4.4 on
  gpt-6-luna with Sol escalation. One run each — ±0.2 is noise.

### A personal trainer, not a template (Nov 15 2026)

User ruling after a simulator test (GTX week + "core in every strength session, glutes on
Wednesday"): flexibility — the designer acts as their trainer, looks at the whole picture,
and structures the session rationally; their instructions about structure win. Code only
catches what no trainer would do.
- Brief: completed sessions for 28 days (exercises for the last 14), `alreadyPlanned`
  (next 7 days — a single session fits around the saved week; inside a week the other days
  come as `weekContext` instead) and `missed` (planned, not done, last 14 days).
- `SESSION_OUT.approach` is written FIRST (what today is for, how it fits, the structure and
  why) — returned as `DesignedSession.approach`, given to the reply by generate_workout;
  not saved. Every exercise has a `role` (main / accessory / core / conditioning / mobility,
  `ROLES` in workout.schema) and is dosed by role, not one range per session (the old prompt
  said "strength 3–6 reps" for everything → face pulls 2×5). `role` is on ExerciseInput
  (cards/drafts) but NOT a DB column yet — it comes with the in-workout layout.
- checkSession safety nets: warm-up and cool-down present; never a single working set
  (one long steady effort excepted); a supporting exercise (role accessory, pattern
  isolation, or `SUPPORTING_ONLY` flyes/face pulls — those even when labelled main) under 8
  reps is an issue. Tests `tests/workouts/structureCheck.test.ts`.
- Edits (edit_workout_plan) get the same picture: their words (`withTheirWords`), the week's
  reading (stored on the card as `brief.reading`); then the edited days are checked against
  their latest message (`reviewWeek`) and a miss is redesigned once; a heavy UNTOUCHED
  neighbour that now shares muscle groups with an edited day is adjusted once
  (`neighbourClashes`, weekEdit.ts; tests `neighbourClash.test.ts`) and the change log says so.
- Second sim pass (same day): `estimateMinutes` calibrated (60 s set-up per exercise, 2 ramp-up
  sets before each main lift) — a 30-min label over 45 min of sets now fails; CHANGE_RULES:
  shorter = fewer supporting sets, then drop a supporting exercise, main lifts kept; the week
  review judges length on `estimatedMinutes` and time of day on `startTime` (the layout now
  sets `startTime` from "early morning" etc.; edits keep it). A class name ("GTX") is the
  session's NAME — designed as exercises of the kind described (user ruling). Each card
  session carries `approach` (hidden) for review.
- Third sim pass: with no startDate passed, day 1 = the next date of the FIRST weekday their
  latest message names (`firstNamedDay`, weekEdit.ts; today counts; full names only), else today
  — defaulting to today put "Sunday conditioning", asked on a Sunday, on that same day. The week
  review judges only their words (no wishes from the record or its own advice) and a class
  name is honoured by a session with that title; reading.wishes = only what THEY asked.
  The card's strip shows the Mon–Sun week of day 1 only (app; a mid-week start looks
  half-empty — his design call).
- Fourth sim pass: a default session length is never a wish (reading) and is judged by the
  review only when `lengthSaid` (week: `minutesFixed`; edit: a length asked); `keepDay` = the
  session that does most for the week, never a class they attend anyway;
  update_training_profile is not proposed beside a week they asked for, nor filled with guesses.
- Training pack rule: a wish about every session ("always core") → applied to every session
  it covers, then offered once to remember.
Next (his call): learned preferences (favourite exercises per muscle, dislikes, standing
habits from what they say / log / swap), then the in-workout layout from his design.

### Exercise catalog: variants split, equipment as a list (Nov 11 2026)

Start of the "exercise selection" work (the AI picks exercises from its own
knowledge; the catalog was too thin to steer it). Step 1 (eae2f93): aliases
that folded a different exercise into one key were split into their own
entries (glute bridge, cable/machine fly, barbell curl, chin-up, side plank,
sit-up, cable crunch, split squat, seated calf raise, hanging knee raise,
toes to bar, clean and jerk, bench dip); "row machine" / "press" no longer
resolve. Past logs keep their old key — not recoverable (rows store the
canonical name). Step 2: `ExerciseDef.needs` = EVERY piece of kit, in the
profile's `EQUIPMENT` words (main piece + `EXTRA_NEEDS`: bench, pull-up bar,
dip bars); `"other"` is gone (it always passed the check). `EQUIPMENT` gained
dip_bars, box, ab_wheel, jump_rope, battle_rope (list cap 12 → 20).
`checkSession` checks every needed piece and names ONLY the missing ones
("needs barbell and bench") — the app reads that string for the row's tag
(mobile `equipmentIssues`), so keep the `<name> needs <kit>, not available
(<place>: <have>)` shape. Still skipped when the profile lists no kit.
`catalogForPlanner` prints `key (dumbbell+bench)`. Tests
`tests/workouts/exerciseCatalog.test.ts`, `equipmentCheck.test.ts`.
Step 3: `domain/exercise.details.ts` — per exercise `pattern` (squat, hinge,
lunge, push/pull horizontal/vertical, isolation, core, carry, olympic,
conditioning, cardio), `level`, `primary`/`secondary` muscles (19, finer than
muscleGroup), `easier`/`harder` keys (only defensible links; test: levels
monotone, no loops). `checkSession` uses them: experience "new" OR caution →
an advanced lift is STEPPED DOWN the easier chain in code (`stepDown`, kg
dropped, an assumption line on the card), else an issue; a single muscle
asked for (`musclesFor`: biceps, hamstrings…) needs an exercise that mainly
works it; balance only when the ask names the shape and the focus is
strength/hypertrophy/mixed — full body = lower + push + pull (≥4 exercises),
upper = push + pull, legs/lower = quads + a hinge or hamstring move. These
are revision issues. Planner listing
marks `advanced`. `tests/workouts/exerciseChoice.test.ts`. No eval run yet.
Next (proposed): what-it-loads, measured-as, swaps, unilateral, role; then
~110 missing exercises; then code narrows the catalog per person.

## Labs journey (Aug 27 2026) — `src/services/labs_journey/`

How a patient gets labs done. `domain/screening.rules.ts` `buildPanel(profile)`
is a deterministic, CITED rules table (USPSTF grade + recommendation URL,
ACC/AHA, ADA, KDIGO, ATA, NLA, USMSTF): blood labs with canonical biomarker
keys, non-blood screenings, and "at the visit" items, each with a personalised
`reason`, `cadence` and `priority` DUE | CONSIDER | DISCUSS. Verify the
citations before public release. `domain/profile.ts`
`buildScreeningProfile(getPatientById result)` (age, sex, BMI, smoking from
smokingHabit/isSmoker, lower-cased conditions/medications/diet, family flags
from FamilyHistorySummary) and `applyCoverage(items, reports)` (a LAB item is
covered when one of its biomarkers exists ≤12 mo via `buildCurrentLabs`;
stale = due) and `checklistText()` (plain text for Share / booking notes).
Model `LabJourney` (route OWN_DOCTOR | DTC | OLLO_DOCTOR, status RECOMMENDED →
ORDERED → RESULTED | CANCELLED, `panel` snapshot, `bookingId`). Routes
(patient token only): `GET /api/labs/panel` (profile summary, items with
coverage, counts, checklistText, open journey), `GET/POST/PUT
/api/labs/journey` (`{route}` starts one and cancels the open one;
`{status}` or `{bookingId}` advances — a bookingId sets ORDERED and writes
the checklist into `Booking.notes` when empty). `uploadPatientLab` calls
`LabsJourneyService.markResulted` (fire-and-forget). The old
`getRecommendedScreenings` / `POST /utils/getAffordableTests` still exist for
the unreachable legacy onboarding screen — delete with it. Script:
`scripts/labs-panel.ts <email> [--json]`. Restart the dev server after
`prisma generate` (nodemon doesn't watch node_modules — `touch src/index.ts`).

Plain-language catalog (Sep 12 2026): `domain/screening.catalog.ts`
`withCatalog(items)` adds `system` / `systemLabel` / `systemOrder` (Heart &
circulation, Blood sugar & metabolism, Kidney & liver, Blood/iron/vitamins,
Thyroid, Cancer screening, Bones, Infections, Mood, Pregnancy) plus
`summary`, `about`, `howDone` to every panel item; `getPanel` applies it
after `applyCoverage`. A new rule key needs a catalog entry (unknown keys
fall into "Other"). The copy is Claude-drafted — clinical review pending.
Wording rule for reasons, catalog and checklist: name who recommends a test
and whom it covers; never that Ollo recommends it ("due", "you need",
"should", "no need to repeat" are out).

Lab menu (Sep 12 2026, NOT LIVE — no partner, prices or ordering; for
testing the "order labs myself" flow): `domain/lab.catalog.ts` holds 3
Quest-style bundles (basic / comprehensive / elite) + 25 tests and panels in
8 health areas, each with biomarker keys, fasting and sample type;
`domain/biomarker.guide.ts` has the plain-language guide for all 55
biomarker keys (whatItIs, whyChecked, high/low or positive, whatCanBeDone,
affectedBy — subagent-drafted from MedlinePlus/NIH ODS/CDC memory, numbers
and cutoffs need clinical review). `buildLabMenu(panelItems, sex)` filters
sex-specific products, maps open screening LAB items (`SCREENING_LABS`) to
the smallest covering single product and scores bundles (`bestBundleKey`);
non-lab items come back as `needsClinician`. `GET /api/labs/menu`
(`LabsJourneyService.getMenu` = getPanel → buildLabMenu). Every product
biomarker must have a guide entry.

Annual physical (Aug 28 2026): `Patient.lastPhysicalStatus`
("within_year" | "over_year" | "never") + `lastPhysicalAt` (written through
`updatePatient`); `GET /labs/panel` adds `physical {status, lastAt,
nextDueAt (+12 mo), overdue}` and `insurance {provider, planType,
allowsAnyPCP}`; `PUT /api/labs/insurance {provider, planType}` upserts
`PatientInsurance` (allowsAnyPCP = PPO | EPO | out of pocket); `POST
/labs/journey` takes `reason` ANNUAL_PHYSICAL | LABS_ONLY (`LabJourney.reason`,
default LABS_ONLY). `getPatientById` now includes `insurance`.

Risk & biological age (Aug 28 2026): `labs_journey/domain/risk.ts`
`buildRiskReport(profile, currentLabs)` — Framingham CVD 10-year, Framingham
Offspring diabetes 8-year, PhenoAge — over the merged current labs with unit
normalisation (mmol/L lipids/glucose, g/L albumin, µmol/L creatinine, mg/dL
CRP, WBC per µL) and per-block `…Missing` lists instead of the old
all-or-nothing throw; BP = latest `BloodPressureEntry` → profile sBp/dBp →
120/80 flagged "assumed"; BP-treatment inferred from common
antihypertensives on the medication list. `GET /api/labs/risk`. The
calculators themselves are unchanged in `utils/risks_calculation_bio_age/`
(the diabetes one expects pounds/inches — the service converts). The legacy
`POST /patients/doctor/patientoverview` was deleted with the physician surface.

## Labs — merged "current picture" (Aug 2026)

Each uploaded PDF is one `LabResultSummary` (report) with `LabResult` rows;
reports never merge in the DB. `collectedAt` (test/sample date) is now on
the report next to `createdAt` (upload time); null on legacy rows = createdAt
(`scripts/backfill-lab-collected-at.ts` sets it explicitly — run once on
Railway after deploy).
- `src/utils/labBiomarkers.ts`: `canonicalBiomarkerKey` (alias table —
  HDL/HDL-C/HDL Cholesterol → `hdl` etc., extend it when the extractor
  invents new spellings), `buildCurrentLabs` (latest value per biomarker
  across ALL reports + history), `currentLabEntries` (drop-in for the old
  `labResults[0].labResults`), `labFreshness` (≤6 mo current / ≤12 aging /
  older stale — mirrored in the app's `functionalities/labs/freshness.ts`).
  Within one report a preferred variant wins the duplicate rule (hs-CRP over CRP).
- `src/utils/labUnits.ts` (Sep 16 2026): one display unit per biomarker.
  `buildCurrentLabs` runs every value through `canonicalise()` — spelling
  families collapse (Thousand/uL, x10E3/uL, 10^9/L → K/µL; IU/L → U/L;
  µIU/mL → mIU/L) and the biomarkers that genuinely vary between labs are
  converted with their reference range (glucose/lipids mmol/L → mg/dL,
  creatinine µmol/L, albumin g/L, CRP mg/dL → mg/L, vitamin D nmol/L,
  HbA1c mmol/mol, absolute counts cells/µL → K/µL, …; `CONVERSIONS` table,
  decimals per display unit). Stored rows stay as printed; each current value
  and history point carries `value` (number), `censored` ("<"/">" when the lab
  printed a limit), `converted` and `printed` (the original, when anything
  changed). Urea/BUN is NOT converted (different quantities). The app's
  client-side fallback merge (`mergeReportsClient`) does no conversion.
- Risk report (`labs_journey/domain/risk.ts`): per block `caveats`
  (`oldInputs` = inputs past 12 mo, `assumed` = BP 120/80, derived TC, CRP).
  A censored value never feeds a calculator: CRP "<X" → min(1, X/2) mg/L
  assumed with a caveat; any other "<X" input counts as missing with the
  printed limit in the missing list. Tests: `tests/labs/`.
- **Extraction pipeline** `src/services/lab_extraction/` (Aug 2026, replaces
  pdf-parse → gpt-4o-mini): `pdfLayout.ts` rebuilds rows/columns from pdf.js
  text coordinates (" | " marks column gaps — fixes the glued
  "496109/04/2024" current/previous cells), `extractLabs.ts` redacts per row,
  sends numbered rows to `LAB_EXTRACTION_MODEL` (default gpt-4.1; gpt-5*
  handled via `modelRequestParams`) with a strict zod schema where the model
  only COPIES values and cites the rowNumber, and `validateLabs.ts` decides
  trust in code: numeric/limit parse, reference-range parse, `isOutOfRange`
  computed (not model-judged), value verified against its source row →
  `needsReview` + `reviewReason` + `sourceRow` persisted on `LabResult` and
  surfaced as "Check value" in the app. A completeness net re-asks about
  result-looking rows the first pass did not cite (gpt-4o-mini skipped 9/15
  normal rows without it; gpt-4.1 needs it rarely).
  **Scanned PDFs** (no text layer): `extractLabsVision.ts` — pages rendered at
  scale 3 with `pdfRender.ts` (pdf.js + `@napi-rs/canvas`, prebuilt binary,
  works on Railway), each page cut into 3 overlapping strips
  (`LAB_VISION_STRIPS`; whole-page reads shift entire blocks by one row on
  "value printed between two labels" layouts), transcribed per strip, then an
  independent per-strip VERIFY pass (`LAB_VISION_VERIFY_MODEL`, default same
  model) that can only FLAG, never overwrite. Result: 66/66 values on the real
  Quest scan, ~13/67 flagged "check". The PDF pages go to OpenAI unredacted
  (can't text-redact an image) — `LAB_VISION_FALLBACK=false` re-enables the
  422 rejection. The app tells the user a scan was read visually.
  The old `LAB_EXTRACTION_ENGINE=legacy` path was deleted Oct 19 2026 (R1).
  **Summary wording (Sep 15 2026):** the model no longer writes `labReport`
  or `recommendations` (the old prompt produced "above the recommended range
  and may increase your risk for heart disease", "no exercise changes are
  recommended", "levels are all healthy"). `reportSummary.ts`
  `buildLabReportSummary(entries)` states only what the report shows against
  its PRINTED ranges — all in range, or "n of N outside…: test value (range)"
  + "Your clinician can explain what these results mean for you." + values
  marked to check. No healthy/normal/suggests/recommend/risk/condition names,
  no diet or exercise advice tied to results; `recommendations` is stored as
  `{}`. Applied on every write (`createLabReport`, the `labs` summary case,
  the legacy `/utils` lab route response) AND on read (`fetchPatientLabs`
  rebuilds it, so old rows never show model text — seam + /labs/current go
  through it). `scripts/backfill-lab-report-summary.ts [--dry]` rewrites
  stored rows (dev done Sep 15; run on Railway after deploy). Test
  `tests/utils/labReportSummary.test.ts` holds the banned-words regex. The
  patient context (conditions/meds) is no longer sent to the extraction
  model — it only served the summary.
  **Explanation lives in Ollie (Sep 15 2026, user ruling):** the app's
  "Explain my report" button sends `Explain my lab report from <D MMM YYYY>.`;
  `get_labs {reportDate}` returns that ONE report as uploaded (exact test
  date, else ±1 day — the app prints local dates, rows store UTC; card title
  `Report · date`, duplicate keys suffixed). BOUNDARY allows a report
  walk-through (flagged values first, several general reasons, a recorded
  condition/medication only as a "commonly monitored with" fact) and forbids
  verdicts ("healthy", "all good", "no changes needed", "matters more because
  of your diabetes"); `outputCheck.ts` flags a verdict as `diagnosis`.
  Also (prompt + eval `NO_TREATMENT_OR_GRADE`): plan watch-outs "relate to" a
  value, never "help address/lower" it, and no grading ("good cholesterol",
  "higher is better"). The
  user considered condition-aware interpretation and chose this instead —
  patient-specific interpretation is the medical-device line; the compliant
  routes are clinician review or clearance. Eval: scenario `report_explained`
  (`NO_VERDICT` regex) + 3 classifier cases in `agent-safety-check.ts` (10/10).
  Eval: `scripts/make-lab-fixtures.ts` (synthetic Quest-style + Italian
  comma-decimal PDFs in tests/fixtures/labs) and
  `scripts/eval-labs.ts [folder] [--model x] [--verify-model y] [--write-expected]`.
  REAL reports live in `docs/lab-samples/` (gitignored) with hand-verified
  `.expected.json` truth files: LabCorp 5p (56), LabCorp-via-EHR 3p (48),
  Quest visit summary 9p (59), Quest SCAN 5p (66) — all values correct with
  gpt-4.1 as of 2026-08-24. Run the eval after ANY change to the pipeline.
  Biomarker keys are urine-scoped (`urine glucose` ≠ `glucose`).
- `src/utils/redactPI.ts`: `parseLabPdf` reads the collection date
  (`detectCollectionDate`: "Data prelievo/Collected/Drawn/Date of service…"
  label first, else latest plausible date, DOB excluded; DD/MM vs MM/DD
  inferred from the page — `inferDayFirst`) BEFORE redaction, because the
  redaction pass strips every date/time from the text.
- Routes: `POST /api/patients/uploadlab` returns `{…labData, reportId,
  collectedAt, collectedAtDetected}` (optional `collectedAt` form field
  overrides detection); `GET /api/patients/labs/current` →
  `{biomarkers, reports}`; `PATCH /api/patients/labs/:id` `{collectedAt}`;
  `DELETE /api/patients/labs/:id`. `/fetchLabs` still returns raw reports,
  ordered by collectedAt desc.
- ALL consumers read the merged view now (health goals, plan proposal,
  nutrition agent tool, multi-account aggregator, risk/bio-age datasets).
  Never go back to `labResults[0]` — a partial upload would hide the rest.

## Legacy removal round 1 (Aug 27 2026)

Deleted modules: `symptoms_checker`, `user_generated_data`, `fitBit`,
`voice_recordings`, `patients_risk_scores` (never registered), and the
`metric` routes + controller (`metric/model` stays — healthgoal, nutrition
and openAI models still import it). Routes removed: all patient-token
`healthGoals/*` except `calculateCaloricAmount` (parked onboarding chain
calls it) and the doctor `fetchHealthGoals`; `utils` parsePDF / validateCode
/ getFoodInfo / `/transcribe`; openAI generate-diagnosis, generate-record-
summary, calculatecaloriestest, generate-lab-data; nutrition generate_meals,
portion_calculator, get_nutrients_tracker(+weekly), delete_nutrients_tracker,
addGeneratedNutritionValues, saveMealPlan; reports patient routes (doctor
checkup report stays); patient `sendNotification`, `checkpatient`,
`updatePatientPassword` (all unauthenticated). Handlers/model code behind
the removed routes were left in place where the file also serves live
routes — a follow-up sweep. NO schema changes: tables of retired features
(`TrackableMetric`, `MetricEntry`, `UserGeneratedData`, `RecordingSession/
Chunk`, `PromoCode`, `Alert`, `UserAlert`, `LabReport`) still exist because
the boot-time `prisma db push` refuses destructive changes — drop them in a
deliberate migration. PARKED (user, Aug 27): the physician-app surface
(visits, letters, doctor messaging, admin, FHIR), `risks_calculation_bio_age`
+ `patientoverview`, `tests-screening` + `getAffordableTests`, insurance CRUD,
Instacart client, dexcom. A backend split for the physician app is a separate
decision.

## Security state (IMPORTANT)

- `env.mongo-era.LEAKED-SECRETS-ROTATE.bak` = the old env file that was
  committed to GitHub with LIVE credentials (Mongo Atlas, OpenAI, AWS SES,
  JWT secrets, Instacart/Fitbit/Google/UMLS). Treat all as compromised; user
  is rotating. Never copy values from it into `.env`.
- `.env` has fresh local JWT secrets; `REACT_APP_OPENAI_API_KEY` is EMPTY —
  all AI endpoints fail until the user adds a new key.
- Fixed 2026-08-28: patient JWTs live 30 days and are refreshed on use —
  `verifyToken` returns `x-refreshed-token` once a token is a week old and
  rotates the `UserToken` row (the app's axios interceptor stores it; a 401
  clears the local user). `verifyToken` also enforces OWNERSHIP: a body /
  query / params / `bookingData` `patientId` or `userId` must be the caller
  or one of their sub-accounts (403 otherwise), and a missing one is filled
  with the caller's id — so legacy handlers that read ids from the body are
  safe without a rewrite. express-session removed (literal secret, unused).
  The unauthenticated voicerecording / sendNotification /
  updatePatientPassword / parsePDF / transcribe routes were deleted on
  2026-08-27. Doctor/admin JWTs are GONE (physician surface retired
  2026-08-29 — patient is the only identity). `uploads/` is gitignored but ~90 MB of old patient audio sits on
  disk locally.
- `verifyToken` (src/utils/auth_token.ts) 401s on malformed token payloads
  (expects `{ user: { id } }`).

## Postgres migration notes

- IDs are `String @default(uuid())`. Frontend controllers validate ids via a
  shim (`ObjectId.isValid` accepts UUID + legacy 24-hex).
- 16 erroneous `@unique` constraints removed 2026-08-19 (userId on all
  Daily*/Weekly* tracker tables, trackerId on WeightEntry/BFPEntry, patientId
  on TrackableMetric) — they broke multi-day tracking under Postgres.
- VitalsSummary gained `smokingHabit`, `caffeine`, `activityLevel` (new
  onboarding Habits set writes them).
- Patient gained `consentAcceptedAt` (2026-08-27; the app's registration
  checkbox). `createPatientMobile` now whitelists client fields (email,
  password, timeZone, firstName, lastName, consentAcceptedAt) — it used to
  spread the whole body into `prisma.patient.create`.
- `src/utils/calculateTDEE.ts` accepts three `exercise.frequency`
  vocabularies (legacy onboarding, "Your body" editor = canonical, Set 02
  labels written before 2026-08-27).
- New endpoint: POST `/api/exercises/fetch_tracker_daily` (auth: patient token;
  returns tracker incl. dailyEntries) — added for the Trends page.
- Postgres enforces FKs Mongo ignored: some summary tables (ExerciseSummary →
  PatientSummary etc.) have no cascade; delete children first in raw SQL.

## Dev data (user antoricciardelli@gmail.com)

Seeded via psql: 14 lab results (LDL + vitamin D flagged) with a report
(summaries are built from the values since Sep 15 2026); 21 days of FoodEntry rows (dinner gaps, takeaway sodium,
matches the nutrition reference); 30 days of DailyExercise minutes.
`scripts/seed-lab-history.ts` adds two older partial reports (lipids+vit D
Jun 2025 → stale, thyroid/CRP/ferritin Jan 2026 → aging) so the merged labs
view shows history and all three freshness states. Idempotent.

## Physician surface retired (Aug 29 2026) — Phase 1 of the backend split

Ruling (user, 2026-08-29): the patient app and a future physician app will
NOT share a backend. The physician app (no code existed anywhere; only CORS
entries and localhost links) is to be rebuilt later as a SEPARATE clinician
service with its own DB and identity, consuming this backend through a
consent-scoped, FHIR-shaped API + events (design notes in the session memory
"Ollo backend split"). This backend is now single-identity: **patient**.

Deleted: `services/users|admin|fhir|reports|healthgoal|metric|doctors`,
`middleware/auth.ts`, `utility/Patient Summaries`, `recordSummaryFromCCDA`,
the sample CCDA XML, `workers/jobSchedulers/reports.scheduler.ts`, the
messaging routes + controller, every `verifyDoctorToken`/`verifyAdminToken`
route (doctor variants of all tracker fetches, doctor lab upload,
`fetchpatients`, `doctor/getpatientbyid`, `createpatient`, visits, referral,
pre-auth, `doctor/patientoverview`, availabilities, doctor password reset,
the 5 doctor openAI endpoints — prompts archived in
`docs/clinician-side-prompts.md`). `auth_token.ts` exports only
`signJWT/verifyToken/getUserToken/updateUserToken`; `JWT_SECRET_DOCTOR` /
`JWT_SECRET_ADMIN` removed from `.env` (delete them on Railway too).
Schema (destructive — 27 models dropped: Admin, User, Role, Visit, Referral,
PreAuth, ResetPasswordDoctor, AuthorizedPhysicians, RecordingSession/Chunk,
HealthGoal, TrackableMetric, MetricEntry + enums, WeeklyReport + the four
score tables, HealthGoalProgress, HealthCheckUp, UserGeneratedData, Alert,
UserAlert, LabReport):
- **`Clinician`** replaces `User`: a DIRECTORY record (name, specialty,
  clinic, address, `email?`, `externalId?` reserved for the clinician
  service, `isActive`) — no password, no role, no login.
- **`CareTeamMember`** replaces `Patient.doctorIds`: `{patientId,
  clinicianId, source BOOKING|MANUAL|SEED, addedAt, revokedAt?}`,
  unique per pair. This IS the consent grant a clinician service will be
  scoped by. `BookingService.createBooking` upserts one (source BOOKING).
- `Booking.doctorId/doctorName/doctor` → `clinicianId/clinicianName/
  clinician`; `Chat.userId/user` → `clinicianId/clinician` (drafts dropped);
  `MessageSenderType.DOCTOR` → `CLINICIAN`; `WeeklyAvailability.doctorId` →
  `clinicianId` (availability stays as PUBLISHED data on the clinician —
  seeded in dev, later pushed by the clinician service; no write route).
- `services/clinicians/`: `GET /api/clinicians/directory` (active clinicians
  + upcoming availability weeks/days/slots — the ScheduleModal shape),
  `GET /api/clinicians/care-team`, `POST /api/clinicians/care-team
  {clinicianId}`, `DELETE /api/clinicians/care-team/:clinicianId` (sets
  `revokedAt`). `ClinicianService.careTeamOf()` feeds Ollie's `get_care_team`
  / `message_care_team` / `book_appointment` (tool params are now
  `clinicianId`; card data `clinicians[]` / `clinicianName`).
- `MessagingService` keeps `createChat/sendMessage/getChatById/
  getPatientChats` for Ollie; patient HTTP routes restored 2026-09-02 (S5)
  now that the clinician service answers — see the Seam API section.
- Boot: `npm start` runs `scripts/db-push.js` — `prisma db push` that adds
  `--accept-data-loss` ONLY when `PRISMA_ACCEPT_DATA_LOSS=true`. **Railway
  needs that variable set for the ONE deploy that applies this change, then
  removed.** Dev data lost by the push: the seeded doctor, bookings, chats
  (re-seed with `scripts/seed-dev-clinician.ts <email>`).
- `POST /bookings/get_bookings` now whitelists `patientId|status|clinicianId`
  from the body (verifyToken injects `userId`, which Prisma rejected — the
  app's bookings list had 500'd since the Aug 28 ownership guard).
- Body-parser bypass for the lab upload now compares lower-case (the app
  posts `/patients/uploadLab`; the old check was case-sensitive).
- Mobile: `hooks/bookings/useBookingsHook.ts` → `/clinicians/directory` +
  `/clinicians/care-team`; `Booking.clinicianId/clinicianName/clinician`;
  ScheduleModal posts `clinicianId/clinicianName`; OllieCards read
  `clinicians[]` / `clinicianName`. `DoctorData` keeps its name (UI type).
- Pre-existing test failures untouched: `tests/models/patient.model.test.ts`
  (`deletePatientById` mock has no sub-accounts array, `createPatientMobile`
  whitelist) and `nutrition.model.test.ts` (mock missing FoodEntry fields) —
  both fail on functions this change did not touch.

## Seam API (Sep 2 2026) — `src/services/seam/`, Phase 2 of the backend split

Service-to-service surface for `../Ollo-Clinician-Service` under `/api/seam/*`;
never accepts a patient JWT. Guards in `seam.auth.ts`: `requireSeamKey`
(`Authorization: Bearer <SEAM_SERVICE_KEY>`; `SEAM_SERVICE_KEYS` comma list for
rotation; 503 when unset), `requireClinician` (`X-Clinician-External-Id` must
match an active `Clinician.externalId`), `requireGrant("id")` (active
`CareTeamMember` for `req.params.id`), `logSeamAccess(resource)` → `SeamAccessLog`
(mounted FIRST on each route so 401/403 are recorded too; no FK by design).
Routes: `GET /api/seam/health`, `GET /api/seam/whoami`, `PUT /api/seam/clinicians/:externalId`
(S1: directory card upsert — adopts a same-email row that has no externalId, e.g.
the dev seed, so grants/slots survive; email owned by another externalId → 409;
`seam.schema.ts` + `model/seam.model.ts`). S2 patient reads (`SeamPatientService`,
all behind `requireGrant("id")`): `GET /api/seam/patients`,
`/api/seam/patients/:id/{snapshot,labs/current,labs/risk,plan,trackers?days=}` —
they reuse `buildPatientSnapshot` (memories/sub-accounts/client/mealPlan stripped),
`fetchCurrentLabs`, `LabsJourneyService.getRisk`, `PlanService.getActivePlan`, and
the tracker entry tables. S4 (`SeamScheduleService`): `PUT /api/seam/clinicians/:externalId/availability`
replaces overlapping published weeks with concrete slots (booked slots preserved),
`GET …/bookings`, `POST /api/seam/bookings/:id/status` (confirm/decline → slot flag + FCM push).
S5 (`SeamMessagingService`): `GET …/chats`, `GET /api/seam/chats/:id` (marks patient
messages read), `POST /api/seam/chats/:id/messages` (CLINICIAN + push), `POST /api/seam/patients/:id/chats`.
Patient-token chat routes are BACK (`services/messaging/messaging.routes.ts`:
`GET|POST /api/messaging/chats`, `GET /api/messaging/chats/:id`, `POST …/:id/messages`) —
the phone's chat screen can now be rebuilt on them. Plan: `../docs/physician-app-plan.md`. Tests: `tests/seam/`.
Local key lives in `.env` (`SEAM_SERVICE_KEY`) and must equal the one in
`Ollo-Clinician-Service/.env`. Not on Railway yet (physician app is local-only).

## Weekly review card (Oct 2 2026) — `src/services/review/`

The Monday review now carries a card (`week_review`, user mockup) built in
code. `domain/weekReview.ts` `buildWeekReview()` (pure, 12 tests in
`review/tests/`) turns one ISO week + the week before into rows — SLEEP,
RECOV (HRV), TRAIN, KCAL, PROT, WT — each with AVG, VS LAST, one line under
the name, and its coverage. The rule (user: never mislead when the data the
person has to provide is missing): an average needs `MIN_DAYS` (5 of 7, user ruling Oct 4 2026) full
days/nights; below that the row stays with `value: null` (the card prints a
dash) and says how much was recorded; calories + protein collapse into ONE
"Food log" row; a "vs last" needs BOTH weeks to have enough; a row is flagged
(amber tag, max 2) and counts toward the title only with enough data; no
nights on record at all → no sleep/HRV rows; no weigh-in → no weight row. A
full food day = two meal types or more (the Health Score's rule); usual-day
fills count. With food targets set but the food log missing, the title never
gives a whole-week verdict. Strings are formatted server-side — the app does
no arithmetic. `model/weekReview.model.ts` `weekReviewFor(patientId, monday,
tz)` reads NightlyVitals (so this depends on the unpushed Signals commit),
DailyFood, WorkoutSession, WeightEntry (shown in the unit last used) and the
plan targets. Agent: `tools/review.tools.ts` `get_week_review {weekOf?}`
(read, cardRole result; finished weeks only, default last week); the weekly
instruction, the read-guard nudge and `PROACTIVE.weekly_review` now go
through it (the card carries the table — the reply does not recite it, and
never estimates a null row). `scripts/week-review.ts <email> [day] [--json]`
prints it without the agent. `agent-proactive-smoke.ts` asserts the tool and
the card (its daily_checkin block is stale since Sep 25 and will fail).

## Insurance — card, plan summary, estimates (Oct 8 2026) — `src/services/insurance/`

The member's OWN record of their plan; no payer connection, nothing verified
with an insurer (a real clearinghouse was ruled out for now — an estimate is
enough). `PatientInsurance` gained the card (`memberId`, `groupNumber`,
`payerPhone`, rx fields), `benefits` Json (the extracted Summary of Benefits
and Coverage), `deductiblePaidUsd` (member-entered) and `aiReadConsentAt`.
- `domain/benefits.ts` (pure, `tests/benefits.test.ts`): the SBC's 30 standard
  service rows, `normalizeBenefits` (a 0 the model put where nothing is
  printed → null), `reviewBenefits` (every amount read back from its own
  quote, every quote looked up in the PDF text; a flagged cell is shown as
  "check" and never used for dollars), `estimate()` (exact only for a flat
  copay; otherwise needs the provider's price and ranges over the deductible
  unless the member entered what they have paid; capped at the out-of-pocket
  limit), `headline()` and the one `ESTIMATE_CAVEAT`.
- `extract/extractBenefits.ts` (PDF → layout text via the lab reader, scans via
  page images; strict schema; own OpenAI client with a 180 s timeout — the meal
  client's 20 s cut it off) and `extract/extractCard.ts` (photo → fields, never
  stored). Model `INSURANCE_EXTRACTION_MODEL` (default the lab model).
- Routes (patient token): `GET|PUT|DELETE /api/insurance`, `POST
  /api/insurance/card/read` (returns fields, saves nothing), `POST|DELETE
  /api/insurance/benefits`, `POST /api/insurance/estimate`. Both uploads need
  `consent=true` (422 `consent_required`). `PUT /api/labs/insurance` writes the
  same row.
- Ollie: `get_insurance {service?, network?, priceUsd?}` (read, no card) + one
  TOOL_RULES bullet. Rules from the legal review (`../docs/pre-launch-checklist.md`
  §3): say "your plan's summary lists", never "covered" / "you will pay", never
  a typical price, never compare or recommend plans, never a network status.
  A tool schema must not use zod `.positive()` — it emits `exclusiveMinimum:
  true`, OpenAI rejects the whole tool list and every turn fails.
- Scripts: `scripts/insurance-benefits.ts <pdf> [--json]` (what would be
  stored), `scripts/agent-insurance-smoke.ts <pdf>` (live, eval fixture; passes
  Oct 8 on the CMS sample SBC: 30 rows, 0 to check). Only ONE summary has been
  tried — collect real ones with hand-checked truth files before trusting it.
- Not built: the practice reading this record (seam + PatientCoverage), a
  confirm step for the extracted summary, Ollie card, snapshot line.

## Landing-page waitlist (Oct 2026) — `src/services/waitlist/`

`POST /api/waitlist {email, source?}` — PUBLIC (no token), for ollo-health.com.
Table `WaitlistEntry` (email unique, lower-cased; `source`; `status`
WAITING|INVITED|JOINED|UNSUBSCRIBED; `invitedAt`). Holds NO health data and no
link to `Patient` — keep it that way. Same 200 for new and duplicate emails
(no membership oracle). In-memory per-IP limit 5/10 min (single instance; move
to Redis if scaled out). New signups email `WAITLIST_NOTIFY_TO` (default
info@ollo-health.com) via `utils/emailService` (non-fatal). Browser origins
come from the CORS allow-list in `config/app-config.ts`.

## The Signals page, built on the server (Nov 17 2026)

His mockups (check-in list + detail, data-signal cards C1–C7) were checked
against the lifecycle; the rule he set is that the DESIGN ADAPTS TO THE
FUNCTIONALITY unless it exposes a gap in the evaluation. Every word, date and
state on the page now comes from `signals/domain/view.ts` (pure; tests
`signals/tests/view.test.ts`, one case per mockup card), loaded by
`signals/model/overview.ts`:
- `GET /api/signals/overview` → `{open, resolved, meta: "1 open · 2 resolved"}`
  of `SignalCard`s (tags, title, shortTitle, meta, line, you, evidence,
  concern, trend, closeLabel, actions). HEALTH findings + every check-in; a
  check-in a finding led to (`Finding.encounterId`) is INSIDE that card, not
  listed again.
- `GET /api/signals/item/:key` (`data:<findingId>` | `checkin:<encounterId>`)
  → `{card, checkin}`; `checkin` = summary, concern, trend, direction-only
  chart, timeline (YOU / FELT / OLLIE / LEFT rows), next follow-up date,
  disclaimer. Check-in rows come from `EncounterService.signalRows`.
- `POST /api/signals/findings/:id/thread` → the thread "Tell Ollie how you
  feel" opens: the note's thread, or a new CHAT thread recorded on the finding,
  so a check-in started there links (an on-record-only finding had no thread
  and could never be linked).
Rulings: Concern = STATUS (Act = warning sign matched, check-ins only · Watch =
open · Low = closed; linked = the higher; lab rows under Resolved carry no
meter). Check-in chart = direction only (−1 better, +1 worse). A linked data
signal's trend follows the DATA. Lab report = one-day event for now (later a
follow-up the clinician closes), no trend, action "Explain my report" (the
Labs page's prompt). OLLIE line = "Most consistent with <first possibility>"
from the stored assessment, never "looks like". Data trend: settling "2 of 4
nights back" (quietDays / resolveAfterDays+1) · "Getting worse" (≥ 0.5 bar
past the severity when told) · "No new data since …" · Flat.
GAP FIXED from the design (ruling Nov 17): the overnight dip counted a quiet
day whenever its 3-nights-running rule did not fire, so one good night made the
next two off nights count as "back". `Detector.insideUsual` (dip:
`nightInside`, every watched vital, the dip's own 1σ cut-off) now decides:
only a night inside counts, an off night resets the count. The chart's dot
colour is the same judgement, so dots and "2 of 4" cannot disagree.
App side not built yet — waiting for his final design.

## Phase 1 consults (Dec 7 2026) — seam half; spec `../Ollo-Clinician-Service/docs/phase1-seam-contract.md`

A check-in routed to an Ollo doctor becomes a `ConsultRequest`; Ollo-Clinician-Service routes it to the patient's
PRIMARY doctor, then to its on-call pool, and a doctor claims it into a visit. Branch `phase1-consults`.
- Schema (additive, `db push`): `ConsultRequest` (+ enums `ConsultStatus`, `ConsultUrgency`), `SeamEvent` (outbox,
  `seq` autoincrement), `Clinician.licensedStates String[]`, `CareTeamMember.role` (PRIMARY | MEMBER) + `expiresAt`,
  `Patient.state` (2-letter US code; `updatePatient` validates it).
- **Active grant = not revoked AND not expired** (`src/services/seam/grants.ts` `activeGrant()` / `isGrantActive()`); used by
  requireGrant, patients/chats lists, the patient messaging check and `careTeamOf`. A booking / manual add clears
  `expiresAt`; revoking demotes a PRIMARY to MEMBER. Licence rule `isLicensedFor`: empty `licensedStates` or unknown
  patient state = eligible.
- Creation (`seam/phase1/consult.model.ts` `requestConsultForEncounter`): when a check-in's route becomes OLLO_DOCTOR
  (`EncounterService.close`, `setRoute` — also the Ollie tool `record_checkin_route`). One open consult per check-in
  (advisory lock); URGENT on a SEEK_CARE_NOW flag or next step SEE_SOMEONE_TODAY; never for EMERGENCY flags / next
  step; preferred = active PRIMARY. Best effort: never breaks the check-in.
- Seam routes #1–#11 in `seam.routes.ts` → `controller/phase1.controller.ts`; models `phase1/consult.model.ts` (list /
  get / atomic claim / status rules) and `phase1/careTeam.model.ts` (care team, set PRIMARY, encounters, handout).
  The handout is `EncounterService.clinicianHandout()` — the same code-built text as lines, no LLM, no event logged.
  Refusals use the JSON envelope; unknown routes keep Express's non-JSON 404 (the clinician side relies on it).
- Patient routes `src/services/consults/consults.routes.ts`: `POST /api/consults {encounterId}` ("Ask an Ollo doctor": `EncounterService.askOlloDoctor` records OLLO_DOCTOR WITHOUT closing the check-in, opens the consult, returns it; idempotent; 422 `not_available` for an emergency outcome), `GET /api/consults`, `GET /api/consults/:id`,
  `POST /api/consults/:id/cancel` (WAITING only). `GET /api/clinicians/care-team` rows gain `role`.
- Events (`seam/events/seamEvents.ts`): `emitSeamEvent` inside the same transaction as the change; feed
  `GET /api/seam/events?after=&limit=`; webhook sender started at boot (every 5 s + kicked after each emit), signs
  `t=…,v1=HMAC-SHA256("<t>.<body>")`, backoff 5 s doubling to 10 min, 20 attempts, then only the feed has it.
  Env: `CLINICIAN_SERVICE_URL` (e.g. http://localhost:5100) + `SEAM_WEBHOOK_SECRET` (≥32, identical in both .env);
  either unset → no delivery, the clinician service polls the feed.
- Push kinds added by the contract (title only, no PHI): `consult_claimed`, `consult_expired`, `care_team_changed` — exception (user, Dec 9 2026): the `consult_claimed` title names the doctor, "Dr. Rossi is reviewing your check-in" (their name only; still nothing about symptoms).
- **Claim note (Dec 9 2026)**: on WAITING → CLAIMED (seam #9) Ollo posts one `ConsultMessage` with `senderType` SYSTEM (new `MessageSenderType` value; consult threads only; `senderId` = the consult id) inside the claim transaction — `src/services/seam/phase1/consultNote.ts` (`claimNoteText`, `postClaimNote`, `doctorShort`, `doctorStarted`). Copy: "Dr. Rossi has your check-in. They're reading everything you told Ollie and will write to you here shortly. You don't need to do anything for now. If something has changed, you can add it below."; URGENT adds a second line "If you feel worse while you wait, use urgent care, or call 911 in an emergency." Once per consult (a retried claim is 409; a SYSTEM note already there → none). Live via `emitConsultMessage`. Thread wire gains `doctorStarted` (a CLINICIAN message or any call; SYSTEM never counts) and messages `from: "SYSTEM"`; SYSTEM is never marked read. The clinician service leaves SYSTEM lines out of the SOAP chat lines. Local DB: `ALTER TYPE "MessageSenderType" ADD VALUE 'SYSTEM'` (applied). Tests: `tests/seam/seam.phase1.test.ts`, `seam.consultThread.test.ts`.
- **Video calls, patient side (Dec 9 2026)**: `consult_call` push title "Dr. Rossi is calling you", body "Video call about your check-in. Open Ollo to join.", route `consults/call/<consultId>` (the join screen). **Missed**: a RINGING call nobody joins within `RING_TIMEOUT_MS` (2 min) → `state` ENDED + `endReason` "missed" (new nullable column; "ended" = answered then hung up; "expired" = room ran out; a doctor hanging up before anyone joined is also "missed"). Driven server-side: a per-call `setTimeout` at start, `startMissedCallSweep` (every 15 s, started in `server.ts`) and every `liveCall` read; all go through `markMissed` (conditional RINGING → ENDED, so a join in time wins). No extra push for a missed call. **Call lines in the thread** = Ollo SYSTEM messages with `callId` + `systemKind` (`call_started` "Dr. Rossi started a video call · HH:mm" in the patient's zone, `call_ended` "Video call · N min", `call_missed` "You missed a call from Dr. Rossi. They can call again, or you can write to them here."); unique (callId, systemKind) = once each; each also emits the `consult.message` seam event so the doctor's screen refreshes. The claim note is the SYSTEM line with no callId (`systemKind` "claim"). Wire: `CallWire.endReason`, `ThreadMessage.kind` / `callId`. Local DB: ADD COLUMN `ConsultCall.endReason`, `ConsultMessage.callId`, `systemKind` + the unique index (applied). Tests: `tests/seam/seam.consultCall.test.ts` ("missed calls"). The patient consult wire carries `liveCall` ({id, state, createdAt, transcribed} | null; RINGING only while under 2 min) so the app's incoming-call sheet can find a call without reading the thread (which marks messages read).
  (route `consults` / `careteam` — the mobile app's `routeFor` must whitelist them).
- Tests `tests/seam/seam.phase1.test.ts`. Live check: `npm run seam:check` in Ollo-Clinician-Service.
- **Realtime (Dec 7 2026)**: Socket.IO on the same HTTP server, path `/realtime` (`src/services/realtime/consultRealtime.ts`, started in `server.ts`). Patient JWT in `auth.token`; `consult:join {consultId}` (own consult only, ack `{ok}`); server emits `consult:message` / `consult:read` / `consult:status` to room `consult:<id>` (from the thread model and claim / setStatus / cancel). Signals only — clients refetch over REST on (re)connect. **Single instance only** (needs the Redis adapter to scale out). The future video call signals over the same socket. Test: `tests/realtime/consultRealtime.test.ts` (real sockets).
- **Video calls (Dec 7 2026)**: doctor-started only. `ConsultCall` (RINGING → ACTIVE when the patient joins → ENDED; room name random, no PHI; media never stored). Provider = Daily, isolated in `src/services/video/daily.ts` (private 2-person rooms, 120 min expiry, recording/chat/screen share off). Env **`DAILY_API_KEY`** (server key; unset → 503 "Video calls aren't set up yet"); real patients need Daily's HIPAA add-on (BAA) first. `src/services/seam/phase1/consultCall.model.ts`: seam #14 `POST /api/seam/consults/:id/call` (claimer; start or rejoin → `{call, roomUrl, token}`, owner token; rings via push `consult_call` + socket `consult:call`), #15 `POST …/call/end`; patient `POST /api/consults/:id/call/join` (own consult, 409 without a live call). Consult DONE/CANCELLED/EXPIRED ends a live call. Thread (#12 / patient GET) carries `calls[]`.
- **Visit record + closing the check-in (Dec 8 2026)**: `ConsultRecord` (one per consult: diagnoses `[{text, code?, primary}]`, after-visit summary, signed SOAP note with addenda, referral letters `[{specialty, reason, body}]`, `version`). Seam #16 `PUT /api/seam/consults/:id/record` (claimer; CLAIMED / IN_VISIT / DONE; idempotent, republished after an addendum or letter; first publish pushes `consult_record`, route `consults/visit/<id>`, no clinical text). Patient: `GET /api/consults/:id/record` (null = not shared yet) and `GET /api/consults/:id/record/documents/:doc` (`summary` | `note` | `referral-<n>`; PDF built on request with pdf-lib in `src/services/consults/visitDocuments.ts`, letter placeholders filled from the record + profile, never stored). Consult **DONE closes its check-in** with outcome `seen_by_doctor` (`EncounterService.closeSeenByDoctor`); the daily sweep skips check-ins with a live consult. `hasRecord` on the patient consult wire.
- **Signals with a doctor (Dec 8 2026)**: `CheckinRow.doctor` (live consult, else latest a doctor took, else latest; `doctorLinks` in encounter.model). Card: tag `doctor_waiting` / `doctor_with` / `doctor_seen`; actions `view_doctor_chat` (`consultId`), `view_visit_summary`, then `view_chat` "Ask Ollie"; Active while the consult is live even if the check-in closed; resolved row "Seen by Dr. X · video N min". Expired / cancelled with no doctor → reads as before. Ollie's prompt gets "An Ollo doctor has a check-in from this conversation" (`doctorSection`) and those check-ins' follow-ups are left out.
- **Escalation hold (Dec 8 2026)**: when a warning-sign criterion trips mid-interview (not the crisis halt), the check-in HOLDS: `record_checkin` / `start_checkin` return `askNext: null`, an `escalation_hold` event is logged (`EncounterService.holdForEscalation` / `escalationHeld`), and `threadView` returns `escalated: true`, `question: null`, `historyComplete: false` — so the app draws no answer buttons. The `checkin_escalation` card carries `checkinId`, `canAskDoctor` (SEEK_CARE_NOW only — an emergency never becomes a consult) and `canContinue`; the app shows "Ask an Ollo doctor now" (`POST /api/consults`, comes out URGENT) and "Answer a few more questions" (sends words → tool `continue_after_escalation`, logs `escalation_continue`). Notes and the prompt offer an Ollo doctor, never "a message to your care team". The original report (shoulder pain → weight loss + short of breath, stray onset buttons) was really a missing rule: the catch-all `general_unwell` warning-sign options tripped nothing — now rule `general.systemic` (SEEK_CARE_NOW, NHS; needs clinical review with the table). Test: `tests/agent/checkinEscalationHold.test.ts`.
- **Same-day care always comes with the card (user ruling, Dec 8 2026)**: whenever Ollie tells a patient to be seen today, the `checkin_escalation` card with "Ask an Ollo doctor now" is attached — (a) a SEEK_CARE_NOW criterion (the hold above); (b) `assess_checkin` with next step SEE_SOMEONE_TODAY (escalation card after the assessment card, `sameDayCard: true` on the assessment so the app doesn't repeat the button); (c) a check-in turn where no rule tripped but the FINAL reply advises same-day care — decided in code, `detectSameDayAdvice` in `src/services/encounter/domain/sameDay.ts` (sentence by sentence; conditional "if it gets worse…", negated and emergency sentences skipped; nothing when the reply sends them to emergency care now), checked after the output safety pass via `turnChecks.sameDayAdviceNeedingCard` + `src/services/agent/sameDayCard.ts`. (b)/(c) use fixed copy (`sameDayScript`) with no criterion and no publisher, and log `advised_same_day` (source `model` | `assessment`, once per wording) → handout section "SAME-DAY CARE ADVISED (no published criterion matched)" and URGENT consults (`requestConsultForEncounter`). EMERGENCY / crisis keep their scripts and never become a consult. Tests: `tests/agent/sameDay.test.ts`.
- **Card turn or question turn, never both (Dec 8 2026)**: `sameDayTurn` (`src/services/agent/sameDayCard.ts`) runs after the safety pass on every check-in reply. A turn carrying a holding escalation card (`canContinue`) has its question sentences cut (`withoutQuestions`). Mid-interview same-day advice with no card holds the interview (card with `canContinue: true`, questions cut). Once they chose "Answer a few more questions" (`escalation_continue` event), same-day wording in later questions is cut (`withoutSameDayAdvice`), no card; the card comes back with the assessment, and `assess_checkin` raises the next step to SEE_SOMEONE_TODAY when an `advised_same_day` (model) event exists. After the assessment (phase ROUTE/CLOSED) the card is attached without continue, as before.
- **Honest reasons (Dec 9 2026)**: warning-sign rules fire on ANY one of their labels, so the patient often meets only part of a criterion (knee: "I can't put weight on it" alone fired `joint.septic` and they were quoted "hot and red, with fever… (NICE)"). Now the patient is told only what they reported, read back in the second person (`TrippedFlag.matched` = the labels they picked, set in `evaluateSlots`, back-filled for old rows by `withMatches` in `toState`; `youSaid` / `reportedLines` in `redflags.ts`), then the step. No criterion and no publisher to the patient anywhere: `EscalationScript.reported` + `footnote` (`criteria` kept but always `[]` for old app builds), assessment `matched`, `flagView` (model sees `{level, reported}`), `ESCALATION_NOTE`, system prompt, training-gate reasons, `list_checkins.matchedCriteria`, Signals `warningSigns` / "You told me: …". SEEK_CARE_NOW copy: title `SAME_DAY_TITLE` "Let's get this checked today", `SAME_DAY_ACTION` (Ollo doctor first), `sameDayFootnote(region)` (urgent care / emergency number). Clinician side keeps everything: handout section "RULES THAT FIRED" with "Rule that fired: <id> (<level>) — "<criterion>" (<org>, <year>). Patient's matching answers: …", handout JSON `redFlags[].matched`, `red_flag` events store the full flag. Signals: same-day gets tag `check_today` ("Check today", amber in the app; `CheckinRow.warningLevel`), emergency keeps `warning`. Levels and matching are unchanged; quote a criterion again only once a rule requires all of its conditions.
- **Video-call transcripts, TEST MODE (Dec 8 2026)**: env **`CALL_TRANSCRIPTION=1`** (dev `.env` has it); `transcriptionOn()` refuses in production unless **`DAILY_HIPAA=1`** (Healthcare add-on + BAA — real patients' calls are PHI processed by Daily/Deepgram). Optional `CALL_TRANSCRIPTION_MODEL` (Deepgram model; default Daily's). Transcribed calls: room `enable_transcription_storage` + `auto_transcription_settings`; the doctor's owner token `auto_start_transcription`; tokens carry `user_id` doctor / patient. `ConsultCall` += `roomId`, `transcribed`, `transcript`, `transcriptStatus` (ready | empty), `transcriptAt` (local DB: ADD COLUMN applied). Seam #17 `GET /api/seam/consults/:id/call-transcripts` (claimer): after the call, fetched from Daily once (`roomTranscripts` by roomId → access-link → WebVTT → `video/vtt.ts` `parseVtt`; speakers mapped to Doctor / Patient via `/meetings/:id/participants`, anything else "Speaker" — names never stored), stored, Daily's copy deleted; failures retried on the next read, nothing 15 min after the end → empty. Call wire `transcribed`. Daily docs don't specify the VTT speaker format — the parser reads voice tags, cue ids and "Name:" prefixes; confirm on the first real call. Tests in `tests/seam/seam.consultCall.test.ts`.

- **Finish first (user ruling, Dec 8 2026)**: a SAME-DAY (SEEK_CARE_NOW) criterion mid-interview no longer interrupts — escalating after two questions sent doctors an empty check-in. `record_checkin` / `start_checkin` record the flag, don't hold, and add `SAME_DAY_DEFERRED_NOTE` (say nothing about it; Ollie's own follow-ups capped at `SAME_DAY_FOLLOW_UPS` = 2); the assessment (forced to SEE_SOMEONE_TODAY by the flag) brings the card with "Ask an Ollo doctor now". Mid-interview same-day wording from the model is cut by `sameDayTurn` and logged (`advised_same_day`), so the assessment can't step down. Stopping early: `sameDayCardOnEnd` — the `end_checkin` tool returns the card, and `POST /encounters/:id/pause` appends an assistant message with it to the thread and returns it as `message` (the app adds it to the chat). EMERGENCY and crisis still interrupt at once (hold + card / pinned script). Tests: `tests/agent/checkinEscalationHold.test.ts`, `tests/agent/sameDay.test.ts`.

- **Interview replies fit their turn (Dec 8 2026, 3:49 pm screenshot)**: the output safety check gets `deferredSameDay` (criteria held for the assessment + Ollie's earlier same-day advice) so not repeating them mid-interview isn't a "missed red flag" — before, its rewrite turned the next question into "go to the emergency department". `sameDayTurn` → `fitInterviewTurn`: mid-interview (no emergency criterion, not held, not assessed) the model's own urgency lines (`withoutUrgency`: same-day advice, emergency direction, care-team offers) are cut — never the safety rewrite's — and the first one is logged (`advised_same_day`, assessment floor). Any interview reply that doesn't end with a question gets the current slot's prompt when the app will draw its buttons. `collapseRepeat` keeps one copy of a message the model wrote twice.

## Active care (patient dashboard strip, Dec 9 2026)
`GET /api/consults/active` (patient token, before `/:id`) → `{items, encounterIds, unread}` from `src/services/seam/phase1/activeCare.model.ts` (pure `buildActiveCare` + `ActiveCareService.forPatient`; every query filters on the token's patient id; read-only — never marks messages read). Items, ranked: `call` (RINGING < 2 min / ACTIVE) · `consult` with unread doctor messages · `same_day` (open check-in < 48 h with a SEEK_CARE_NOW flag, assessed SEE_SOMEONE_TODAY or `advised_same_day`, no EMERGENCY, route not OWN_DOCTOR/CRISIS, no consult other than EXPIRED; `signalKey` = `checkin:<id>`) · IN_VISIT · CLAIMED · WAITING · `summary` (DONE with a record the patient hasn't opened, signed < 7 days). `about` = protocol title, or the patient's words (≤ 40 chars) for general_unwell. Unread = per-message `readAt` on CLINICIAN messages (already set when the patient opens the thread) — no new column; the patient consult list carries `unreadCount` too. New column `ConsultRecord.patientViewedAt` (nullable, applied locally with `ALTER TABLE … ADD COLUMN IF NOT EXISTS`; boot `db push` adds it on deploy), stamped on the patient's first `GET /consults/:id/record`. Tests: `tests/seam/seam.activeCare.test.ts`.

## Care plan / next steps (patient side, Dec 10 2026)
The doctor-accepted care plan arrives with seam #16 as `carePlan` (typed items REFERRAL / MEDICATION / TEST / NUTRITION / ACTIVITY / FOLLOW_UP / WARNING_SIGN, stable ids; `src/services/careplan/carePlan.domain.ts` — schema, `itemsOf`, `activeAdvice`, `breaksAvoid` / `enforceAvoid`, `matchWarningSigns`) and is stored on `ConsultRecord.carePlan` (Json, default `[]`; replaced on republish). **Nothing is applied without the patient's tap.** `CarePlanAction` (one per record item + patient, SUGGESTED / DONE / DISMISSED, `data`; created on first read; diagnoses are pseudo-items `dx-<n>`) — `carePlan.service.ts`, every query carries the patient id. Routes: `GET /api/consults/:id/next-steps`, `POST …/:itemId/done` (body `{bookedOn?}` for a referral) / `…/dismiss`. DONE side effects only: diagnosis → adds ONE condition to their summary, medication → adds ONE medication (never replaces the list), follow-up → `data.dueOn`. Warning signs are not actions (400).
- Ollie: `get_care_plan` (care pack). Meal plans get `context.doctorAdvice` (nutrition in force, not dismissed, 90 days). Workouts: `buildBrief.doctorRestrictions` → the designer prompt, a `checkSession` issue (revision), then `enforceAvoid` strips whatever still breaks one (main, warm-up, cool-down) — a HARD limit for its `durationDays` (else 90), even if the patient tapped "Not now".
- Check-ins: `withDoctorSigns` (encounter.model) adds a SEEK_CARE_NOW flag `careplan.<itemId>` when the words match a doctor's warning sign (raise-only, `matched: []`).
- Follow-up: the morning sweep (`askCarePlanFollowUps`) opens a PROACTIVE Ollie thread on `dueOn` (system note + question), sets `data.askedAt`, generic `checkin_followup` push. A doctor request from a check-in in the next 14 days prefers that visit's doctor (`preferredFromFollowUp` in consult.model).
- Active care: `next_steps` row "N next steps from Dr. X" (`pendingByVisit`), hidden while the same visit's summary row is up.
- Local DB: ADD COLUMN `ConsultRecord.carePlan`, CREATE TYPE `CarePlanActionStatus`, CREATE TABLE `CarePlanAction` (applied via `prisma db execute`). Tests: `tests/careplan/carePlan.test.ts`, `tests/seam/seam.phase1.test.ts` (same doctor).
- **Specialist finder (Step 2, Dec 10 2026)**: `GET /api/consults/:id/next-steps/:itemId/specialists?zip=` (REFERRAL items only, patient-scoped). `careplan/specialists/taxonomy.ts` maps what the doctor wrote → NUCC taxonomy (`specialtyFor`, unknown → null = "unmatched", never guessed); `nppes.client.ts` calls the public NPI Registry v2.1 with ONLY version / enumeration_type / taxonomy_description / postal_code|city|state / limit (`registryUrl`; asserted in tests), 6 s timeout, 10 min in-memory cache, `RegistryUnavailable` → `registryStatus: "unavailable"` with the Ollo list still returned. Location = the ZIP the patient typed (exact, then `NNN*` when < 8), else `Patient.state`; neither → `needs_location`. Ollo clinicians whose `specialty` maps to the same key come first. "I booked it" = `done` with `{bookedOn}`; the day after, active care shows `specialist_seen` until `done` with `{seen:true}` (stamps `seenAt`). Uploading the specialist's report for Ollie is NOT built (the lab upload path extracts lab values only) — a to-do. Tests: `tests/careplan/specialists.test.ts`.

**After-visit redesign (Dec 11 2026).** #16 items gain `MEDICATION.setting` (home|clinic|pickup|null), `TEST.forReferralId`, `REFERRAL.urgency` "same_day" + `place`; `diagnoses[].explanation` (doctor-approved, else null). `groupOf` (domain, pure) puts each step in `plan` (condition, HOME medication, activity, nutrition, follow-up) / `today` (a same-day referral, clinic meds, tests folded into it) / `todo` (routine referral, other tests) / `info` (pickup or unset meds) — **a clinic medication is never a plan row**. `list()` adds `group`, `labKey` (`labKeyFor`: conservative name → booking catalog key; plain CRP / ESR stay unmapped = "bring the order"), `diagnoses` with explanations and `setUpAt`. `POST …/next-steps/apply {itemIds}` = the ONE "Set this up": every id must be a plan row (else 400 before anything is written), DONE ones are skipped (idempotent), the rest go through `act(done)`, then a `plan-setup` marker row (`SETUP_ITEM`). `POST …/next-steps/booked {bookingId, itemIds}` marks lab tests DONE only from the patient's own CONFIRMED booking covering their key. Active care: `seen_today` (same-day referral, 48 h, ranked first) > `plan_setup` ("Set up your plan from Dr. X", replaces the summary row) > `todo` (first open to-do, 30 days) — `pendingByVisit`. Ollie's follow-up / handover check-in also asks once about open to-dos (`openTodosOf`), since the app has no "mark as done".
**After-visit fixes (Dec 11 2026).** #16 diagnoses accept `provisional`; `isProvisional` (flag, else the wording) keeps a suspected diagnosis out of `stepItemsOf` (never "Add to your conditions"; `dx-<n>` ids keep their position; still in the record). With a same-day referral on the visit, other referrals / tests group as `later` (collapsed in the app; `openTodosOf` and the follow-up still count them), and while any `seen_today` row is on Active care no `todo` row is shown. TEST / MEDICATION items carry the doctor-accepted `patientText` (null = the name). No "order" document exists: copy says "bring the letter".

**Warning-sign confirm + "Correct an answer" (Dec 14 2026).** Headache `associated` now reads "Sudden and the worst headache of my life — full strength within a minute"; the old "Came on like a thunderclap" stays matched through `RedFlagRule.legacy` (`labelsOf`). `RedFlagRule.confirm {labels, prompt, declined}` — only head.thunderclap (sudden label only; weakness / confusion / rash stay immediate) and breath.sudden. When every matched label of the rule is a confirm label, `evaluateSlots` waits: `nextStep` asks the synthetic slot `confirm_<rule>` (single, Yes / No / Not sure, a safety slot, even past the turn cap). yes → flag (`confirmed: "yes"`), not_sure → flag (safety default), no → no flag + event `red_flag_declined {ruleId, declined}` and the handout's "ASKED TO CONFIRM — PATIENT SAID NO". Timing never downgrades. `POST /api/encounters/:id/correct-flag {ruleId}` (verifyToken, patientId-scoped, `correctFlag`): table rules only (never typed words, a doctor's sign, self-harm), same local day as the red_flag event, never on a crisis-halted check-in; strips the rule's labels from the slot, drops the flag, logs `red_flag_corrected {ruleId, original, at}` and `escalation_lifted` (counts in `escalationHeld`) when no flag remains; a CLAIMED / IN_VISIT consult gets a SYSTEM line (`postCorrectionNote`, systemKind `answer_corrected`). `EscalationScript.correctable` lists what the app may offer. Ollie: the confirm `how` says ask it verbatim; the app's "I tapped the wrong answer — I've corrected it." → `continue_after_escalation` (note `AFTER_CORRECTED` when no flag is left). Tests: `tests/encounter/confirmFlag.test.ts`. While a confirm waits, the output safety check gets `pendingConfirm` (`pendingConfirmFor` → `confirmAllowance`: asking it without urgent advice is not a missed red flag; the STILL clause lists only signs beyond the one confirmed — `confirm.subject` / `confirm.beyond`), and `withQuestionLast` keeps the asked question once, at the end (tests in `tests/agent/sameDay.test.ts`). The tapped chip is not screened as words: `confirmChipOnly(text, slot, complaint)` (text = only option labels of the current question, all confirm labels) exempts it from the pre-model gate (`gateFlag` / `confirmChipTurn` in agent.service — active check-in, not held, current `questionFor` slot; any error → screen runs) and from `evaluateText` in `applyAnswer`; typed words or any other label still hit the screen (`tests/agent/confirmChipGate.test.ts`).
**Chips follow the question really asked (Dec 14 2026).** After the reply is final, `agent.service` calls `encounterService.recordAsked` → an `asking` event `{slotKey, source:"reply", own, none, pending}`: `slotKey` is the pending `questionFor` slot only when `replyAsks(text, slot)` (domain/asked.ts — the reply's LAST question contains the slot's prompt, ≥60% of its content words, or names ≥2 of its options), else null; `own: true` = the model asked its own question → `threadView` offers no chips (`askedOwn`). record_checkin's hint is still logged first (`source:"tool"`); the latest `asking` wins. The tool's `how` asks the model to keep the slot prompt's own words. Own follow-ups wait for every protocol question, optional ones too (`protocolLeft`); the thread header counts all protocol slots. Tests: `tests/encounter/askedQuestion.test.ts`, `tests/agent/checkinEscalationHold.test.ts`.

**Questions asked from the visit (Dec 14 2026).** `ConsultMessage.question {questionId, options?}` / `replyTo` / `redFlag` (local DB: ADD COLUMN). Seam #13 takes `question` (`cleanQuestion`; claimer, CLAIMED / IN_VISIT, once per questionId); #12 `?markRead=0`; patient `POST /api/consults/:id/messages {content, replyTo?}` (must be this consult's question, once — 409 after). Patient messages run `detectRedFlag` → `redFlag` for the doctor only (no emergency script in the consult thread); event `consult.message` adds `replyTo` / `redFlag`. Encounter untouched. Tests `tests/seam/seam.visitQuestions.test.ts`.
**Onset own-words fix (Dec 14 2026).** `encounter/domain/ownWords.ts`: never store the complaint sentence (or most of it) as a slot's own-words answer; `onset` own-words / model mapping only with a time expression. `record_checkin` `followUp` whose question really asks an open protocol slot (`replyAsks`) records into that slot. Handout adds "Asked about and not reported: …" (the warning signs not picked). Tests `tests/encounter/onsetOwnWords.test.ts`, `tests/agent/duplicateOwnQuestion.test.ts`.
**"No doctor available" fallback, step A (Dec 16 2026).** `src/services/seam/phase1/availability.ts`: `fetchAvailability` asks the clinician service with a signed `POST ${CLINICIAN_SERVICE_URL}/api/seam-query/availability` (same HMAC + `SEAM_WEBHOOK_SECRET` as the webhook; body = `{patientState, preferredClinicianExternalId}` only, no patient id), 3 s timeout, 60 s cache per key; anything wrong → `unknown` (not cached). `availabilityWords` is the only place the patient sentence is built (now: "A doctor usually replies within ~N min." / later: "Doctors are back at HH:MM…" / none / unknown = no promise), every variant ends "If it gets worse, call 911."; same-day + later/none → `sameDayOptions` (no Ask button; urgent care). `GET /api/consults/availability?urgency=` (verifyToken, caller only). Ollie: `doctorOffer` finds the card offering a doctor, adds `data.availability` (escalation: `canAskDoctor:false` when sameDayOptions) and an `availabilityNote` to the tool result. `POST /api/consults {changed?}` = the overnight "Anything changed or getting worse?" answer: logged `changed_before_request`, `evaluateText` → 409 `{code:"emergency"}` (911, no request). ConsultRequest + `replyBy`, `waitNotice` ("options"|"overdue"), `waitNoticeAt`, `followUpAskedAt` (local DB: ADD COLUMN); `patientView` exposes `replyBy` / `waitNotice`. Seam #19 `POST /api/seam/consults/:id/wait {replyBy?, notice?}` (any active clinician, WAITING only, push `consult_waiting` once per notice). EXPIRED push → `consults/<id>` "No doctor was free in time". Signals: an EXPIRED request's check-in gets "No doctor was free — your options" first. Ollie's prompt: `expired` doctor status (2 days) — never "a doctor has it", next step by urgency. Follow-up: the morning sweep (`runCheckinsFor`) runs `askExpiredConsultFollowUps` — one "How are you feeling now?" PROACTIVE thread per request EXPIRED in the last 3 days (`followUpAskedAt`), so it comes at the next sweep, not at the moment of expiry. Tests `tests/seam/seam.availability.test.ts`, `seam.phase1.test.ts` (wait).
**Instacart shoppable links (Dec 18 2026).** `src/utility/instacart/shoppingList.ts` (replaces the unused `get_grocery_list.ts`): `createShoppingLink(sections, {retailerKey})` → `{url, expiresAt}` | `{error: auth|invalid|rate|unavailable}` (401/403, 400/422, 429, timeout 8 s / network / 5xx / no key); never error text as a link. Payload = title "Ollo shopping list", `link_type: shopping_list`, `expires_in` (days, `INSTACART_LINK_DAYS`, default 7), `line_items` {name, display_text, line_item_measurements (parsed quantity + Instacart unit; unknown amounts → none)} only, max 100; `landing_page_configuration.partner_linkback_url` only when `INSTACART_LINKBACK_URL` (https) is set. Key by env: `INSTACART_ENV=production` → `INSTACART_API_KEY_PROD` @ connect.instacart.com, else `INSTACART_API_KEY` @ connect.dev.instacart.tools (`INSTACART_API_KEY_PROD_RETAILERS` stays the retailer-lookup key). The patient's `InstacartPreferences.retailer_key` is appended as `?retailer_key=` (the old app's way; not in Instacart's public docs) — none → Instacart's own store choice. `build_grocery_list` ALWAYS makes the link (`services/nutrition/instacartLink.ts`): card `data` + `listId`, `instacartUrl`, `instacartExpiresAt`, `instacartError`; the tool note forbids claiming an order. `POST /api/agent/grocery/:listId/instacart` (verifyToken): finds the caller's own stored grocery_list card (`thread.patientId`), reuses a link valid > 1 min, else rebuilds from the stored card (client items ignored), writes it back into `AgentMessage.cards`; failure → 503 "Instacart isn't available right now" `{code}`. Prompt + packs map "shoppable / Instacart / order the groceries" to it. Tests `tests/agent/instacart.test.ts`. Dec 18 2026: all three INSTACART_* keys are empty in the local .env — no live check yet.
**Instacart switched off (Dec 19 2026).** `INSTACART_ENABLED` (default OFF; "true"/"1" = on; `.env.example`) — the Instacart account answers 401 to every key, dev and prod, so it waits on Instacart. Off: `build_grocery_list` makes no Instacart call (no latency, no 401 logs), its card has `instacart: false` and no link, the tool note says ordering through Instacart isn't available yet; `POST /api/agent/grocery/:listId/instacart` → 404 `{code: "disabled"}` before any read; the food pack rule (`instacartRule()` via `packRule(k)` — use it, never `PACK_RULES[k]` directly) and the tool description (`groceryDescription()`, a getter read per turn) offer no link and say plainly that ordering isn't available yet. The app shows "Shop on Instacart" only for `data.instacart === true`; `getThread` re-stamps every stored grocery_list card with the current flag (`withInstacartFlag`), so turning it on later is only an env change. All the Instacart code and tests stay.
**Airway-swelling red flags (Dec 19 2026).** `safety/redFlags.ts` `SWELLING`: lips / mouth / tongue / throat / face + swollen / swelling / puffy (lips, mouth, tongue only) / tight / closing, either order, a closed list of linking words ("my throat feels really tight", "swollen lips after dinner", "my face and lips are swollen"), plus Italian. Eyes, ankles, legs, knees, glands never match. Feeds the agent, the consult thread and the check-in prescan; the confirm-chip gate is unchanged. Tests `tests/safety/redFlags.test.ts` (positive + negative).
**Recent meals on the clinician handout (Dec 19 2026).** Seam #6 handout gains `recentMeals` (own field, NEVER in `lines`; the check-in doesn't ask about meals and the summary doesn't show them): `encounter/domain/recentMeals.ts` (pure) — FoodEntries in the 24 h before `Encounter.createdAt` (entry `createdAt` ISO, else day + meal-type hour, `timeApprox`), `{at, localTime, timeApprox, mealType, description, ingredients, hoursBeforeCheckIn, allergenMatches[{allergy, term, certainty listed|possible, note, what}]}` against record allergies + `NutritionSummary.foodAllergies`. "listed" only when a logged ingredient names it; dishes from `src/utils/hiddenAllergens.ts` (⚠ needs clinical review) are "possible" ("often contains"). Food data only; a failed read → `[]`. Tests `tests/encounter/recentMeals.test.ts`, `handoutMeals.test.ts`.

## Patient password reset — in-app code (Dec 22 2026)
Replaces the emailed link to `ollo-health.com/resetpassword` (a page that never existed; plaintext OTP, no attempt cap, unknown email crashed and revealed accounts). Old routes `/api/password/generateLink` + `/update-password` removed.
- `POST /api/password/forgot {email}` → always 200 `FORGOT_MESSAGE`; a 6-digit code is mailed only when the account exists (mail not awaited). `POST /api/password/reset {email, code, password}` → 200, or 400 `{code: "weak" | "bad_code"}` (unknown email = wrong code = expired = same message). Both **intentionally public** (comment in `password.routes.ts`).
- `password.model.ts`: only `codeHash` = HMAC-SHA256(`patientId:code`, `PASSWORD_RESET_SECRET` ‖ `JWT_SECRET`) is stored (`ResetPassword.otp` legacy, null for new rows); 10 min; one active code per account (older ones retired); 5 wrong tries → dead; single use (conditional `updateMany`). Password rules = sign-up's (`src/utils/passwordRules.ts`).
- Rate limits `MemoryRateLimit` (`src/utils/memoryRateLimit.ts`, **in memory, single instance only**): forgot 10/15 min per IP + 3 per email; reset 20 per IP + 10 per email → 429.
- Revocation: `Patient.tokenVersion` (+ `passwordChangedAt`); tokens carry `tv` (`tokenPayload()` in `auth_token.ts`); `verifyToken` reads `tokenVersion` per request and 401s a mismatch (tokens without `tv` = 0). Reset bumps it → every session ends; the app then signs in with the new password. Local DB: ADD COLUMN `Patient.tokenVersion`, `passwordChangedAt`, `ResetPassword.codeHash`, `attempts`, `createdAt`, `otp` DROP NOT NULL (applied).
- Sign-in failure is one message for unknown email / wrong password / no password: `LOGIN_FAILED` "Email or password is incorrect" (bcrypt against a dummy hash when there's no account).
- **Mailer** `src/utils/mailer.ts`: SES (SMTP) when `AWS_SES_HOST/PORT/USER/PASS` are set, sender `AWS_SES_FROM`; else a dev transport that sends nothing. Logs only "mail sent to <masked>, <subject>"; `devNote` (the code) printed only when `NODE_ENV=development`. `utils/emailService.ts` (waitlist, bookings) now goes through it. Tests swap with `setMailTransport`.
- Tests `tests/password/passwordReset.test.ts`.

- Dec 22 2026 unread: seam #7/#8 (`ConsultService.list/get`) add `unread`, `unreadAnswers`, `lastPatientMessageAt` for consults claimed by the caller (PATIENT messages with readAt null; 3 groupBy queries); null for other rows. Test `tests/seam/seam.consultUnread.test.ts`.
