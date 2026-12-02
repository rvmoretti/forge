# Forge Companion (manual.md — AI-readable mirror of manual.html)

Forge turns one Claude Code session into an engineering organization. The user is the
**product owner** (owns WHAT & WHY). The main session is the **CTO/orchestrator** (owns HOW:
spec, briefs, review, integration) on the strongest model. **Workers** are cheaper-model agents
(forge-explorer haiku · forge-implementer/forge-tester sonnet · forge-reviewer/forge-architect
inherit — the session's own model, since v0.17), each given one bounded task in a fresh context; workers never delegate. **Gates** are
enforced by the forge CLI + hooks — refusals in code that the model cannot skip. All memory
lives on disk under `forge/` (git-versioned); the conversation is never the memory.

The user is interrupted for exactly three things: (1) a product decision / spec hole, presented
as an either/or with a recommendation, recorded in decisions.md; (2) a high-risk approval;
(3) a milestone review — try the running slice, give a verdict, approve the gate.

## You are always guided (v0.13)

- **Every session opens with your next step.** The session-start hook computes it from state
  (continue in-flight work / test a finished milestone / say "continue" for the next item /
  resume the spec interview / start something new) and the orchestrator says it in plain words
  first thing. `/forge:start` is the explicit entry command — any time you feel lost, run it.
- **The feature dump has a named moment**: at project start (and entering brownfield
  destination mode), Forge explicitly invites your feature lists, notes, sketches, mockups,
  documents. That input shapes everything asked afterwards.
- **The mockup stop is mandatory**: when the spec reaches screens, Forge stops and asks per
  screen — Forge drafts a mock / you create+upload one (you get the spec excerpts to design
  from) / consciously skip. Every choice, including skip, is recorded as a decision. Applies
  to greenfield Step 7 AND brownfield goals that touch UI.
- **Changing course is part of the process**: small change → decision + task add/update in the
  current milestone; bigger change → the milestone gate, where Forge explicitly asks "anything
  to change, add, or reprioritize?"; new destination → the roadmap intake re-runs for the
  delta. You are never off-process for changing your mind.
- **The dashboard is surfaced, not hidden**: forge/dashboard.html reminders appear at init,
  milestone completion, and approval.
- **Roadmap changes outside a build session**: the forge-roadmap-review skill (ships with the
  plugin) is the product-owner intake desk — from Cowork/desktop with the project folder
  connected, or a planning session: features, business rules, and mockups for FUTURE
  milestones, all applied via the forge CLI, recorded as decisions, picked up automatically
  by the next build session. It refuses while an orchestrator session is active.

## Install (once per machine)

Prereqs: Claude Code + git. In a Claude Code session inside each project that should use Forge:

```
/plugin marketplace add <forge-repo-url>
/plugin install forge@forge-marketplace --scope project
```

Always `--scope project`: it pins the Forge version per project so upgrading one project never
changes another mid-flight. Verify with `/forge:status` and (zero tokens, any terminal):
`node ~/.claude/plugins/cache/forge-marketplace/forge/<version>/bin/forge.js doctor`.
Optional enhancers, detected by preflight: Graphify (code map), Playwright (web E2E/screenshots).

Updating: only at project boundaries (or a milestone gate), never mid-milestone. Route:
`/plugin marketplace update forge-marketplace` then update — or uninstall, `rm -rf
~/.claude/plugins/cache/forge-marketplace`, reinstall `--scope project`. `forge doctor` flags
stale/multiple cached versions.

## Greenfield flow (new project)

1. `mkdir app && cd app && git init && claude`; describe the product. The forge-method skill runs.
2. Layered interview: Vision → Domain → Experience → API → Logic → Foundation. Either/or
   questions; user approves each layer gate; decisions land in `forge/decisions.md`.
3. Milestone cut proposed and confirmed (each milestone = one user-testable feature, named after
   what it enables — `forge milestone add <id> --name ".." --demo ".."`; no "foundation"
   milestone, groundwork rides inside the first feature; walking skeleton first; demo criterion
   each). Reorder later by business need: `forge milestone move <id> --before|--after <M>
   --reason ".."` — refused if it breaks a dependency (`--pull-deps` brings blockers along) or
   jumps ahead of started work. Gating mode: `per-milestone` (default) or `end-only`.
   Products with UI: the drawn-frontend offer — one mock per key screen (Claude Design/Figma/
   photographed sketch) approved into `spec/mocks/<screen>`, referenced from 02-experience,
   approval recorded as a human decision. A mock binds intent (hierarchy, grouping, primary
   action), not pixels unless the user says so. Unmocked screens still get the design-ux pack.
4. Spec gates → CLAUDE.md, PLAN.md, verify commands set, phase build, work graph created
   (`forge task add` per item, red-first machine-checkable criteria, `--milestone`, `--deps`,
   `--component`, `--allowed` file scope — start refuses without one). Preflight runs.
5. User says "build it" (`/forge:build`) → build loop, milestone by milestone.
6. At each gate: security pass first, then demo, verdict, feedback→decisions+items, approve.

## Brownfield flow (existing codebase)

Two entry modes — the forge-brownfield skill ASKS which (§0 entry fork) unless obvious:
(A) a bounded change → steps below. (B) a DESTINATION — the user has a vision: a feature/change
set (each item honestly statused works/half-done/missing) and possibly mockups (improve-existing
vs new). Mode B = roadmap intake (skill §7), the brownfield equivalent of the greenfield spec
interview: goals collected (or elicited via a light goals interview — bullet-level intent, never
user-written specs) → scoped orientation per goal → baseline → GAP ANALYSIS per goal (already
satisfied / half-done: items against the gap / missing: items as greenfield / conflict:
discovery + either/or, never silently resolved) → spec seeded from confirmed goals ([CONFIRMED])
and observed reality ([OBSERVED]), mocks into spec/mocks/ with recorded approvals →
forge-method Step 7 machinery for the milestone cut (walking skeleton among MISSING features
first; half-done features early) + verify.security + options.protect set unprompted. The fork
changes how intent is gathered, never which gates apply. No special commands.

1. Open repo, ask for the change. forge-brownfield skill orients — scoped to the affected
   subsystem only (Graphify or forge-explorer); never whole-system reverse-engineering.
2. Baseline before ANY change: real verify commands into config, `forge baseline capture`
   (also advances phase to build). Pre-existing failures recorded, not blamed on new work; from
   then on every `task verify` includes the baseline comparison — a regression fails the item
   (`--skip-baseline --reason` for audited exceptions). No runnable checks at all → first items
   build a minimal harness.
3. Mini-spec: only the product questions code can't answer; criteria; items with scope from the
   dependency closure.
4. Same build loop. After each completed change, spec accretion into the spec folder with
   provenance tags: [CONFIRMED] = user-decided intent; [OBSERVED] = derived from code, never
   silently promoted to intent; _TBD_ = known gap. OBSERVED-vs-CONFIRMED contradictions become
   discoveries.

## The build loop (per item)

1. **Scope & start** — derive the allowed-files scope from the dependency closure and RECORD it
   (`forge task update <id> --allowed "..."`) — start refuses an unscoped item (deliberate
   whole-tree work: `start --whole-tree --reason`). Then `forge task start <id>` (records
   pre-work check results + tree). One item in flight by default: start refuses a second
   IN_PROGRESS item (`options.concurrency`, default 1), and at higher caps refuses scope overlap.
2. **Brief & dispatch** — `forge brief` skeleton + spec excerpts, decisions, domain pack(s).
   Screen work: brief carries the design-ux pack + the approved mock. Record the handoff in
   state — `forge task dispatch <id> --agent <worker> --model <m>` — immediately before launching
   (item-less dispatches — explore/review/security/advise — `forge dispatch --agent --purpose --model`); a
   mid-flight message to a running worker is recorded too (`--kind message --note`). Dispatch
   prompts still start with `# Work brief — <id>: <title>` (ties old logs in usage telemetry).
   **Worker executes** — one bounded task, fresh context; stops and reports on spec holes or
   scope conflicts. Routing: exploration → forge-explorer; test authoring → forge-tester;
   don't absorb worker-work on orchestrator tokens (measure = cost per DONE item).
3. **Verify** — `forge task verify <id>`: all `verify.*` commands (incl. `verify.security`) +
   criterion checks + baseline guard; output stored as evidence bound to the git tree.
   `--artifact <file>` attaches screenshots/reports.
4. **Review** — dispatched by default (v0.17): routine items to forge-reviewer with a sonnet
   model override, high-risk ones on the session's own model, in a FRESH context (the author-orchestrator's read is
   biased, and its tokens are re-read every later turn); screens get the UX review vs mock per the design-ux
   pack protocol. A screen whose checks pass but UX review fails is a failed item.
5. **Done** — `forge task done` (refused without passing record for the current tree; refused
   when checks were green pre-work and tree unchanged). Per-milestone git flow (v0.17 default):
   `done` also makes the item's one commit `<id>: <title>` (its scope + Forge's authoritative
   state) on `milestone/<id>` and pushes it — refused off-branch, with changes outside every
   in-progress scope, or when Forge's append-only history is behind HEAD. Same close: spec sync — any established/
   changed product behavior updates the affected spec layer, citing the decision/discovery.
6. **Failure** — `forge task fail --note "<diagnosis>"`; retry = fresh worker + revised brief;
   third identical attempt refused: `start --escalate stronger-model|decompose|self|
   revisit-criteria`. **Milestone complete** → security review (`forge milestone security <M>
   --note`), demo, `forge milestone approve <M> --note` (refuses without security unless
   `--skip-security --reason` or `options.security off`), then `forge milestone ship <M>`: commits
   the gate record, pushes, shows `options.gateSteps` (confirm `--steps-done`), opens ONE PR
   milestone branch → `options.baseBranch`, merged with a merge commit once CI is green (auto-merge
   only with `--auto-merge` AND required status checks on the base). Next milestone:
   `forge milestone branch <next>`. **Versions (v0.18):** releases (`forge release add mvp --name "MVP"`,
   `milestone update <m> --release <R>`) number everything — `V0.3.2` = release V0, 3rd milestone,
   2nd task — from position; ids never change, labels freeze when work starts, the rest renumber on
   any reorder. `task next` / `task start` follow the plan order; `task move` reorders unstarted work;
   `release tag <R>` tags `v<N>.0.0` once the release is merged. Escape hatch (recorded human decision): `task start <id>
   --own-branch --reason` → `item/<id>`, merged back into the milestone branch.

Session habits: resume with "continue" (session-start hook restores everything); fresh session
at every gate or ~⅓ context; stopping triggers the stop gate (every open item settled: done /
blocked-with-reason / failed-with-diagnosis).

## Progress views (all zero/low token)

- `/forge:start` — the guided entry: Forge reads state and walks the user to the next step.
- `/forge:status` — phase, counts, blockers, what needs the human.
- `forge/dashboard.html` — generated projection: progress, work graph, decisions/discoveries,
  preflight, baseline, spec files, the architecture and screens (v0.19; before it, a
  project map of component boxes), and **telemetry** —
  development time live from state (per-agent trimmed medians: prep = start→dispatch,
  execution = dispatch→verify; wall-clock brackets, not agent runtime; >2h windows excluded
  as session breaks) plus tokens from the last `forge usage --write` snapshot, stamped with
  its timestamp (never parsed live; absent data is absent). v0.13: every section is
  collapsible — the active milestone opens, closed milestones fold away; time metrics add
  median verification runtime (recorded per verify) and per-milestone human gate wait.
  v0.13.1: component boxes show "next touched: Mx"; every item has an expandable card (objective, criteria, scope,
  dispatches, verification evidence, and a link to its saved brief); a live filter box
  searches the whole work graph. v0.14: full redesign — branded sidebar with section nav,
  a needs-you banner (what needs the human, computed from state), KPI row (progress ring,
  ready/in-progress/blocked, first-pass rate), a pace & forecast strip (elapsed calendar
  vs active build; projected remaining as a p25–p75 range from YOUR observed pace — a
  labeled projection, never a promise; gates left × your median review wait), a milestone
  rail (the whole journey on one line), and a design strip in screen items' cards (the
  approved mock beside the latest build capture — items carry `--mock`). Auto-regenerates;
  never edit.
- `/forge:stats` — first-pass rate, failed attempts, most-retried items, escalations,
  start→done elapsed (wall-clock), per-milestone health.
- `/forge:usage` — observed tokens by model, orchestrator vs workers, dispatches tied to items,
  output tokens since last state change (drift detector). Read from Claude Code session logs;
  never estimated.
  v0.16: an efficiency strip — context re-read per DONE item, model calls per item,
  and calls per worker dispatch (median/p90/max). These, not token share by model,
  are what a subscription quota actually spends: context is re-sent on every call,
  measured at 339 tokens re-read per token generated. `forge usage --baseline`
  records a line in the sand; later runs report what work since then cost per item.
  v0.15.3: briefs and spec files open in a reader panel (rendered markdown, with
  open/download/open-folder for the original; documents over 48KB stay links), and
  the quick filters are gate-aware — "Needs me" includes every item of a milestone
  waiting for your review, "Active" includes open work in the milestone being built,
  each button shows its count, and an empty result says why.
  v0.15.2: nothing on the page waits for you to refresh it — the token panel
  updates itself on every state change (incremental transcript scan, bounded and
  resumable; `options.usageAuto false` disables it, `forge usage` still prints the
  full report and `--rescan` rebuilds), durations tick in the browser from embedded
  timestamps rather than being frozen at generation, and preflight/baseline state
  their own age. Only the baseline is a deliberate recorded moment.
  v0.15.1: the finish pass — work items are clickable rows that open a detail drawer
  (design strip, criteria with per-check pass marks, dispatches, scope and evidence),
  milestone groups are cards, quick filters (All / Needs me / Active / Done) sit beside
  the filter box, telemetry is charted (per-agent prep/execution bars, a delegation
  donut), the project map is a component-card grid, and the journal is a timeline that
  marks whether a decision was yours or Forge's.
  **v0.19: paged.** The side menu switches pages — Overview, Plan (outcomes, pace and
  development time beside the work), Architecture, Screens & mockups, Usage, Journal, Specs,
  System — and the project map is gone: the **Architecture** page draws the runtime parts in
  lanes by where they run (browser first, external services last) with arrows for who talks
  to whom (labelled; dashed = planned; a dashed card = a draft not yet confirmed), a List
  view, and a selected-part panel linking to its work (`#/plan/c:<part>`). **Screens &
  mockups** is a gallery per app. Addresses are links (`#/plan/<task>`, `#/architecture/<part>`).

## Team delegation switches (v0.21)

Projects created by v0.21 start with nine switches on; older projects have them off until you
turn them on, one per measured segment: `itemShape` (refuse tasks over 6 criteria),
`workerExplore` (workers investigate inside their scope), `contextPack` (an explorer assembles
each task's context), `briefLimit` (12 KB warn / 20 KB refuse), `retryFromReview` (retry briefs
carry only the latest findings), `requireDispatch` (a task closes on a recorded worker),
`requireTester` and `architectPrepass` (for tasks tagged with a high-risk `--domain`), and
`delegateSpecSync`. `forge doctor` lists each with the command to enable it; the operating
contract describes what changes. Measure each: `forge usage --baseline --label <switch>` before,
compare first-pass, clean-run, orchestrator share and brief size after ~15 tasks. Verifies always
run one at a time (`forge/state/verify.lock`).

## Leave it running — autopilot (v0.20)

`forge autopilot on` keeps the build loop going between the tasks of a milestone: the Stop hook
refuses to end the turn while the next task of the same milestone is ready. It stops only for
you — the milestone is complete and ready to test, a task is blocked on a question, a task failed
twice, nothing is startable, a run limit (`--max-items N`, `--hours H`) is reached, or a nudge made
no progress. Each stop is announced once so the last message says what is needed from you.
To follow from a phone: run the session with `claude --remote-control` (or `/remote-control`), enable
"Push when actions required" and "Push when Claude decides" in `/config`, keep the machine awake
(`caffeinate -i` on macOS), and allow the build loop's commands so no permission prompt pauses the
run. `forge autopilot status` shows the run; `forge autopilot off` ends it. Claude Code overrides a
Stop hook after eight consecutive blocks without progress (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` raises it).

## Where tasks come from, and what first-pass means (v0.22)

A task added after its milestone started says where it came from: `forge task add … --origin
split|review|discovery|human [--parent <id>]`. A split or a review fix names its parent and is
placed right after it in the plan; the dashboard's overview shows planned · split · discovered, and
the Plan page's outcomes strip shows the last seven days as done vs added. Review findings follow
one rule: a BLOCKING finding fails the task (`forge task fail <id> --kind review --from-review
<file>`); each NON-BLOCKING finding becomes one fix task under the parent (depth 1 — findings on a
fix fold into it, never a chain). Findings sent to a still-running worker are recorded as a
correction (`forge task dispatch <id> --kind message --findings`), so the task did not pass first
time. First-pass therefore measures the brief; `forge stats` splits worker failures from review
rejections and shows first-pass by review tier (an unreviewed task passes by construction).

## Models (v0.22)

The orchestrator is always the model your session runs on. Workers follow `options.modelRouting`:
`fixed` (new projects) pins every role to a full model id in `options.models` — implementer,
tester, reviewer, explorer, architect, security — printed in each brief, filled in or refused by
`forge task dispatch` / `forge dispatch`, and enforced on the Agent call by the PreToolUse hook;
`auto` (older projects) keeps the agent files' aliases and the contract's tiering. Change a role in
one place — `forge config set options.models.explorer claude-sonnet-5-5` — at a milestone
boundary. `forge doctor` lists the map; `forge upgrade` offers the `model-map` step to existing
projects.

## One fresh process per task — the runner (v0.22)

A long session re-sends an ever-larger window on every call and there is no programmatic `/clear`.
With `forge config set options.autopilotMode runner`, `forge autopilot run` starts a fresh
`claude -p` process per task (`options.runnerArgs`, default `--permission-mode acceptEdits`, is
appended; `--model <id>` pins the orchestrator model for the run); each process does one task and
ends, and the runner stops exactly where autopilot stops — a question, an escalation, a gate,
nothing startable, `--max-items` / `--hours`, or two consecutive processes that changed nothing
(exit 3 when a human is needed). `--dry-run` prints the command. In runner mode the in-session Stop
hook never nudges on; `session` mode (the default) is unchanged. While a dispatched worker is live
(recorded launch newer than the last verify, within `options.workerMaxMinutes`), the Stop hook
lets the turn end quietly in both modes and the dashboard shows the worker instead of a stop.

## Two verification tiers and CI per push (v0.22.1)

`verify.*` is what every task runs — the fast lanes plus the task's own criteria. `gate.*` holds
the slow lanes (the whole e2e suite, the database suite): `forge config set gate.e2e "npm run
test:e2e"` and `forge config unset verify.e2e`. They run at the milestone gate (`forge milestone
verify <M>`, which `approve` requires when gate lanes exist), after a high-risk task, every
`options.fullVerifyEvery`-th task, and on demand (`forge task verify <id> --full`); the baseline
covers them and compares them on those runs only. Red-first checks at `task start` are capped by
`options.redFirstTimeoutSec` (120 s) — a cut check is "not run", never green. Since `task done`
pushes the milestone branch after every task, a CI workflow that listens to `milestone/**` runs the
whole suite per task on GitHub's machines: session start reports a red run as the first thing to
fix, and `milestone ship` refuses while the latest run is red. Field evidence: with the e2e suite in
`verify.*`, one two-hour stretch ran it nine times (67 minutes) and three runs failed on specs that
were not the task's own.

## The tiers are the default, and your defaults travel (v0.22.2)

`forge init` now writes `gate: {}`, `options.fullVerifyEvery 3`, `options.redFirstTimeoutSec 120`
and `options.slowLaneSec 120`, so a new project only has to put each command in the right tier:
anything over about two minutes, or any browser/e2e or database suite, goes in `gate.*`. If a
lane lands in `verify.*` anyway, its recorded runs tell on it: `forge preflight` (build phase),
`forge doctor` and the `forge upgrade` step `verify-tiers` report a `verify.*` lane averaging more
than `options.slowLaneSec` over its last ten runs — with the exact `config set gate.<lane>` /
`config unset verify.<lane>` to paste. Lanes named like slow suites (`e2e`, `db`, `integration`,
`playwright` …) are reported before their first run too. A per-machine defaults file
(`~/.config/forge/defaults.json`, `options.*` only): `forge config set options.models.explorer
claude-sonnet-5-5 --global`, `forge config get --global`, `forge config unset <key> --global`.
Since v0.24 it is a live layer (next section), not copied at `forge init`.

The Usage page has a **scope** selector: the whole project or one milestone. A milestone's token
table and per-item strip are built from what was attributed to its tasks — the worker transcripts
tied to them and the orchestrator calls made while they ran, per model — and the calls that fell
between tasks (briefs, planning, gates) are stated beside the selector, never spread across
milestones. The per-milestone rollup row is highlighted for the selected scope. The usage cache is
rebuilt once for this (v8); `forge usage --rescan` does it in one go.

## Configuration in layers, profiles, defects (v0.24)

`forge/config.json` keeps only what you chose for the project. Every other option is read at run
time from layers — the higher one wins:

1. **Forge's built-in defaults**, as of the Forge version the project follows
2. **the profile** — `fast` or `thorough`, or none
3. **this machine's defaults** (`~/.config/forge/defaults.json`, `forge config set … --global`)
4. **the project's own values** (`forge config set`, optionally `--reason "…"`, recorded)

`forge config show` lists every option, its value and the layer it comes from, and flags your own
values — project or machine — that differ from the recommendation (Forge default + profile). `forge config get` shows the
effective value (`--own`: only the file). `forge config reset <key>` drops a project value and
follows the layers again; `forge config reset --all` does it for every value that differs.

**Upgrading never changes a value you set.** A newer Forge's defaults reach the project at the next
milestone's first task start — the milestone runs under one configuration, so its numbers compare
with the next one's. (A project without milestones: at a task start with nothing else in
progress.) A start refused after that point leaves the configuration as it was. Facts about one
project (`integration`, `baseBranch`, `protect`, `graphify` …) are refused in the machine file. `forge upgrade` lists, before that, which values will change and which of
your own values differ from the recommendation. The change is logged as a decision and the
milestone records the profile and the defaults version it ran under.

**Projects created before v0.24** are read exactly as before — in them an unset option means the
old behaviour. `forge config adopt --dry-run` shows what adopting changes (values equal to the
default follow it from then on — a value equal to a machine default stays the project's own,
because another machine reads the file without it; the others stay as the project's own; options
never set take the layers' value); `forge config adopt` writes it.

**Profiles** set the real speed-vs-validation trade-offs in one command — nothing that only repeats
a check (that is removed in both):

| option | `fast` | `thorough` |
|---|---|---|
| `fullVerifyEvery` (full suite inside task verifies) | every 10th task | every 3rd |
| `fullVerifyHighRisk` (full suite after high-risk tasks) | off | on |
| `requireTester` (independent tester on high-risk work) | off | high-risk |
| `architectPrepass` (Opus design note before high-risk work) | off | high-risk |
| `models.reviewer` | Sonnet | Opus |
| `redFirst` | smart | all |

`forge config profile fast|thorough|none` applies it at the next milestone's first task start
(`--now --reason "…"` mid-milestone — the milestone then records the switch and reports as
"mixed"). Your own values — project or machine — win over a profile; the command lists them, and
`--clear --now --reason "…"` drops the project ones (named in the decision). A milestone can run
under its own: `forge milestone update <m> --profile fast|thorough|none|project` (before its first
start; `project` = follow the project's choice). `forge init --profile fast`
starts a project with one. "Thorough" does not raise first pass by itself: more validation catches
more, and every catch is a task that did not pass first time — compare profiles on defects.

**Defects** are what Forge's checks let through — found when you test a milestone, on staging or in
production. `forge defect add "<what>" --milestone <m> | --item <id> --found
milestone-test|staging|production|other [--severity low|medium|high]` records one against the
milestone that shipped it (and its profile). `forge defect report` shows, per milestone, the
profile, tasks, first pass, verification hours and defects, and per profile the defects per 10
tasks. A few milestones under each profile are needed before the comparison means anything.

## Less waiting, honest plans (v0.23)

Measured on cisc, 12 Oct 2026 (7.8 h orchestrator thread, `forge clock`): 10% was the model
answering, ~40% waiting on tests, 23% on workers, 14% on the owner. Playwright ran about 4 h in
the day — each change three times. The design-system milestone went 19 → 36 tasks, 14 of them
splits made mid-milestone.

- **Each check runs once.** The baseline comparison reuses the lanes the verify just ran (before,
  every lane ran twice — on a full verify the whole e2e + db suite; 76 min that day). A criterion
  that is a bare `playwright test <files>` is covered by an e2e gate lane that passed in the same
  verify. `wallMs` on each verification is the real elapsed time.
- **A failed full verify is retried narrow.** The next verifies — of any task in the milestone —
  re-run only the failed gate lanes (Playwright: the spec files that failed in the full run; `gateRetry.<lane>` sets the
  command) until they pass; that pass counts as the full. `task verify --all-lanes` runs everything.
- **Red-first skips what cannot prove anything**: regression guards ("… stay green") and specs the
  worker has not written yet (`options.redFirst all` restores every check).
- **CI can be the periodic full tier**: `options.fullTier ci` reads the milestone branch's latest
  CI run instead of running the gate lanes locally every Nth task (off by default).
- **Workers run their own checks**; the brief says so, and that Forge's verify owns regressions.
- **Hands off**: the orchestrator's own tool calls may not edit source, `sed -i` source or run
  Playwright (`options.handsOff`); it arms once a worker's `agent_id` has been seen.
- **Plan-time size**: one surface per task (a page and its mock set), at most 6 criteria —
  `forge milestone check <m>`; the milestone's first start refuses until it passes.
  `--brief` prints the `forge-planner` (Sonnet) brief: split commands to
  `forge/context/plan-<m>.md`, mock-vs-spec questions to `forge/context/questions-<m>.md`, asked
  in one message. `task update --criterion-add` refuses past the limit — no catch-all tasks.
- **Planned vs added** is counted at each milestone's first start: a split before it is planning;
  after it, a late split, shown with discoveries, review fixes and owner requests.
- **Review findings**: in-scope ones are fixed by the same worker before the task closes;
  out-of-scope ones get their own fix task.
- **A question blocks its task, not the run**: autopilot asks it once and carries on with
  independent tasks (`options.autopilotQuestions stop` restores the old stop).
- **Delegation by context read** on the Usage page and in `forge usage` (what the quota spends),
  next to the output-token share. **`forge clock [--since …] [--samples]`** prints the wall-clock
  breakdown.
- The `delegation-on` upgrade step lists the v0.21 team-delegation switches a project still has
  off, with the commands.

## A state the cockpit and the dashboard can read (v0.25)

Everything a view needs, as data, read-only, with no tokens spent:

- **`forge status --json`** — one snapshot: phase, counts (READY included), the active milestone,
  milestones waiting for your review, tasks in progress with their live worker, the verify lock,
  autopilot and why it stopped, open questions, pending notes, which Claude Code sessions wait on
  you, and `needsYou` — the list of what needs you, each with a `kind` (`question`,
  `milestone-review`, `autopilot`, `claude`). `schema` changes only on a breaking change. v0.34: when
  autopilot stops at a finished milestone, that milestone's `milestone-review` entry carries
  `autopilotStopped: true` and there is no separate `autopilot` entry for the same stop.
- **Questions with options.** `forge task block <id> --question "…" --option a="…" --option b="…"
  --recommend a` records the choice, not just a sentence. `forge question list [--json]` shows the
  open ones; `forge question answer <id> --choice <key> [--note "…"]` answers (`--note` alone for an
  answer outside the options, or for a question without options). The task resumes exactly as
  `task unblock` would, and the answer, the choice and the question are kept in its `unblocks`.
  A block written the old way (`--reason "question: …"`) is still a question, without options.
- **Notes from you.** `forge note add "…"` queues a note for the next task that starts; `--for <id>`
  for one task. `task start` takes it, prints it, and `forge brief` includes it. A note for a task
  already in progress goes into its brief at once (a running worker sees it only if messaged).
  `forge note list [--all] [--json]`, `forge note drop <n>` while it is pending.
- **Events.** `forge trace --json [--since <iso>] [--last N]` prints `trace.jsonl` as JSON lines.
  Each event has `ts`, `v` (Forge version), `cmd`, `ms`, `outcome` (`ok`, `refused`, `exit`,
  `block`) and, where they apply, `exit`, `refusal`, `hook`, `reason`, `item`, `path`.
  With `--since` and no `--last`, every later event is printed.
- **Which session waits on you.** A `Notification` hook records, per Claude Code session, when it
  waits on you (permission prompt, idle prompt, a question dialog, an agent needing input) in
  `forge/state/attention.json` (generated, not committed). It clears when that session moves on:
  your next prompt, a main-thread tool call, or the session ending. A subagent's tool call does not
  clear it.

## The cockpit boards (v0.32)

The `/forge` pane says in plain words what the terminal is doing. Keys 1–7 switch boards:

1. **Now** — one paragraph: the milestone and how far it is, what is in progress, whether checks are running, what autopilot is doing and why it paused. Then each question with one button per answer, anything else that needs you, and *What happened* (the last events: started, passed its checks, closed, failed, approved…).
2. **Tasks** — the active milestone as an aligned table: step in plain words (to do, building, checking, reviewing, waiting, done), task, what it is, who works on it, its last checks. Cancelled tasks are folded into a count.
3. **Running** — each worker with the task it is on, its model, time and tokens, and its tool calls in plain words (`forge task verify cart-4`, `e2e checkout.spec.ts`, `edit Totals.tsx` — no paths, `cd` or shell plumbing). A running check shows a progress bar against how long it took last time.
4. **Gate** — the milestone on its way out, in order: tasks closed → full test run (none / running with a bar / passed / failed and what failed) → security pass → your review → ship, the next step marked.
5. **Project** — the headline (milestones approved, tasks, how much was added after planning, open questions), the active milestone and the next five with progress bars and how each grew; approved ones folded into one line.
6. **Steer** — pause autopilot after the current task or start it; type a note for the next task's brief; drop a queued note.
7. **Config** — the switches grouped, toggles first, one line each.

The band above the prompt keeps one line in a fixed order and drops the least important parts first when the terminal is narrow; a waiting question gets its own line. Autopilot now takes a not-yet-ready task of the active milestone before a ready task of a later one, and when it does stop at a milestone boundary it says why the active milestone's tasks cannot start. With `options.gates end-only`, the full test run still starts in the background when the last task closes.

## The testing budget (v0.31)

New projects get it; an existing project takes it with `forge config adopt`.

- **A task closes on its own checks:** the quick lanes, its criteria, the unit tests its change affects. No full suite inside a task (`options.fullVerifyEvery 0`, high-risk tasks included).
- **The quick lanes run at once** (`options.parallelChecks`): a verify waits for the slowest lane, not the sum. Criteria and gate lanes stay one at a time (they share the database and the app server).
- **Verify without waiting.** Run `task verify` as a background command and brief the next task meanwhile; `task done` refuses while that verify is still running.
- **The full suite runs once per milestone, while you review.** It starts by itself in the background when the last task closes (log: `forge/state/gate-<M>.log`), again after approve if review fixes changed the code, and `milestone ship` refuses until it is green on the code being shipped (`options.gateAt ship`; `--skip-gate --reason` to ship anyway). `approve` no longer needs it. `forge milestone verify <M> --background` starts it by hand.
- **A red full run** is fixed, and the next run re-runs only what failed (Playwright: the failed spec files); that pass counts as the full run. `--all-lanes` runs everything.
- **One re-run for a flaky check** (`options.flakyRerun`): in a task verify, a failed criterion or gate lane runs once more; a pass is recorded as flaky on the result. Fix it if it fails again in the full run. Workers are told the same.
- **`forge clock`** prints the time spent waiting on tests next to everything else, for the session and for the workers.

## Tests run when they can find something (v0.30)

- **Evidence by content.** A verify records the code it tested by content (git's tree hash of the working tree, Forge's own files and test output left out). `task done` refuses when the code changed since — including a second edit of a file that was already changed, which the file-list check missed before.
- **Not again on the same code.** A check that passed on exactly the same code in the last 12 hours (`options.reuseHours`) is not run again: a repeated verify, and the milestone gate right after the last task's full verify. Only runs that left the code as they found it count. `--fresh` runs everything; `options.reuseResults off` turns it off.
- **Affected tests between full runs** (new projects; `options.affectedTests on` to adopt). Off a full verify, a Vitest or Jest fast lane runs only the tests the change affects (`vitest related` / `jest --findRelatedTests`). The whole lane runs at every full verify and at the milestone gate, which approval requires, so no test is skipped before approval. Whole lane when the change touches package, lock, config, setup, env or non-code files, or deletes a file. Needs gate lanes and `options.fullVerifyEvery`. `affected.<lane>` sets the command (`{files}`) or `off`.
- **Task pushes that do not start CI.** `options.push auto` (default): a task commit is pushed as it closes only when no workflow runs on pushes to the milestone branch; otherwise it stays local and `forge milestone ship` pushes the milestone once. `task` / `milestone` force either. `forge ci runs` shows what a milestone costs in workflow runs and flags a workflow that runs twice at ship (push and pull request) or again after the merge.
- **e2e harness.** Preflight names what it can see in `playwright.config.*`: e2e against the dev server, no saved sign-in. The testing pack says how to fix both and to resolve the stack's environment once.

## The dashboard as the place to manage Forge (v0.29, reorganized in v0.33)

`forge/dashboard.html` is drawn from the same snapshot as the cockpit (`status --json`). Since v0.33 every
fact is said once. A **rail** on the left is on every page: Forge's version, the active milestone's count,
what waits on you, phase and autopilot, the gate (tasks, full test run, security pass, your review, ship)
and the whole project. A **dock** at the bottom holds five destinations:

- **Home** (with the count of what needs you). The state in one sentence; then **Needs you** — one card per
  thing waiting on you. A **question** shows each option, the recommended one marked, with what to type in
  the Claude session (`B: spec`) and, under it, the command for a terminal
  (`forge question answer B --choice spec`). A **Claude Code session waiting on you** (a permission prompt,
  a reply, a dialog) says which session and to go to that terminal. Milestones to review, releases to harden
  and audits to triage say what to type. Then the **active milestone as tiles**, one per task (the first
  twelve when it has more): the one that waits on you first, then what is being built with its step and how
  long, what is next, what is blocked on other work, what is left, what is done. **What happened**: the last
  events, latest first. **Autopilot**: its state, how to start or stop it, how to leave a note.
- **Plan**: releases → milestones → tasks, in the order they are built. A milestone's header carries its
  progress bar, its approval and how many tasks were added after the plan was cut — **Milestones only**
  folds the page into the roadmap. One filter row: search, All / Needs me / Active / Done. A task's mark
  says its state (a tick, a pulsing dot, a ring); the row that waits on you is the solid one. A task opens **beside the
  list**, which stays usable; J/K or the arrows step through the visible tasks, Esc closes.
- **Insights**: the active milestone's ring by step with its forecast and scope, tasks closed per day over
  14 days, quality (first-pass, clean run, rework), pace and forecast, scope (planned against added, per
  milestone, by origin), time per agent, tokens. The notes on how to read each one fold away.
- **Product** (tabs): Specs · Screens & mockups · Architecture · Journal.
- **Setup** (tabs): **Configuration** — each setting is a card (what it does, when you would change it, what
  it is now and where that value comes from, the command to change it); it opens on **Changed here**, what
  this project set itself, with a filter over all settings. **Commands**. **Health** — plan standards,
  preflight and baseline, what needs attention first; what is met folds away.

Addresses from before v0.33 still land (`#/needs`, `#/loop`, `#/project`, `#/usage`…).

The dashboard **advises; it never drives Claude**. What it offers to copy is built only from Forge's own
ids and keys; words that came from elsewhere (a notification, a question's wording) are shown as quoted
context. Click a command or a phrase to copy it.

**Live** (the rail, on by default, remembered per browser) follows Forge **without reloading**. Every few
seconds, while the tab is visible, the page loads its own file again in a hidden frame; that copy answers
with its content only when Forge has written something newer (the file carries a stamp of its content), and
the page applies only the difference — a row that did not change is not touched, so the scroll, an open
task, an opened milestone and a typed filter stay where they are. No second file is written beside
`dashboard.html`. If a browser will not let a page opened from disk read its own file again, the switch
says *Not updating* and a manual reload still shows the current state.

**Plan in columns (v0.34).** A milestone header reads across: its name, a status pill (approved, your review,
building, not started; an approved milestone with tasks still open says how many), where it is live, tasks
added after planning, its pull request, its progress. Down the page the columns line up. While something in
a milestone is running, waiting on you or failed, its bar is cut by state (green closed, blue running, amber
waiting on you, red failed, grey to do); otherwise it is one bar. A cancelled task is on neither side of
"done" (23 done and 1 cancelled reads 23/23; hover says so), and wherever the page says "closed" it counts
done and cancelled, as the gate does. Plan opens at the first milestone that is not approved yet, with the
row before it still in sight; a task you open stays where it was in the list while its panel is open (v0.34.2).

**Where it is live (v0.34).** Name the branches a milestone travels through, in order, as label=branch pairs:

    forge config set options.environments "staging=staging, demo=demo-663d25ba, production=main"

The label is what you call the place, the branch is its real name. Each milestone then shows one circle per
branch, filled when it is on that branch, and the rail names the latest milestone on each. A milestone is on
a branch when the commit it shipped at (never shipped: every closed task's last commit) is in the branch's
history, or when its pull request number or its gate-record commit is named in a commit message there, which
covers squash and rebase merges. A dashed circle means Forge has nothing recorded to check, or the branch is
not in your checkout.

It is worked out from the local repository only: no network call, no model call. Merges only add, so Forge
keeps a ledger in `forge/state/live.json` (generated, local, not tracked): it reads each branch's history
once, and after that a redraw costs one local lookup of where the branches point; when a branch has moved
it reads only the commits that arrived. A branch that was rewritten is read again from the start, and
deleting the file makes Forge look at everything again. What it sees is your local view of each branch, as
of your last `git fetch`; the rail says how old that is.

With branches named, a *Live on* row under the Plan filter narrows the plan to the milestones on one branch
(press the same button again to see everything), and a milestone's pull request turns green once the
milestone is on one of them. That is all the local repository can say: Forge cannot tell an open pull
request from a closed one. The same picture in a terminal, and the one command that fetches:

    forge env            # which milestones are on each branch (--json for scripts); never fetches
    forge env refresh    # fetch the named branches, then redraw the dashboard

`forge env refresh` is the only time Forge goes to the network for this, and only when you run it.

**The key.** The `?` beside the version in the rail opens what the five colours mean and, with branches
named, which branch is behind each letter. Escape or a click elsewhere closes it.

**More state at a glance (v0.34).** *Specs*: each file says *present*, *empty*, or *stale* (not changed
while three or more milestones were approved; judged by the file's modification time, so a fresh clone shows
every file as present). Forge keeps no list of the spec files a project should have, so it cannot say one is
missing. *Journal*: a discovery has an amber mark. *Insights*: rework absorbed takes a colour by failed
attempts per closed task (up to 0.2 good, up to 0.4 worth a look, above that red), and the closed-per-day
tile says how the last 7 days compare with the 7 before ("the last 7 days" is today and the six days before,
in every figure on the page). *Home*: when autopilot stops at a finished
milestone, that and the milestone's review are one card, not two. The whole-project bar in the rail and on
Insights is cut by the same five states.

**Scroll arrows.** Wherever something is cut off — the rail on a short window, the page under the dock, an
open task or document — a pair of arrows at its bottom edge says so; a click moves it one screen. They show
only while there is more that way. What is cut off fades out at that edge, so the arrows sit on the fade and
not on text, and nothing shows under or below the dock (v0.34.2).

**Search** (the dock, ⌘K / Ctrl-K, or `/`) finds tasks, milestones, pages, architecture parts, briefs
and specs, commands (Enter copies one) and settings.

**One solid surface.** What waits on you, and the button that answers it, is the only solid surface on the
page (white in the dark theme, near-black in the light one); "selected" and "you are here" are raised glass.
State is said in five colours with the same meaning on every page (v0.34): **green** done, passed, approved or
live; **blue** being built right now; **amber** waits on a person (your answer, your review, a draft to
confirm) or is worth a look (a rate under its line, a stale spec file); **red** failed; **grey** not started. A colour never stands alone: a word or a mark is beside it.
The generator writes no colour into the markup.
Dark is the default; the button in the rail switches to light (Shift-click follows the system). The
typefaces (Outfit and DM Mono, SIL OFL 1.1, licence in `plugins/forge/fonts/`) are embedded in the file, so
it stays one self-contained file that opens from disk; without them it falls back to system fonts.

Forge regenerates the file on every state change and whenever a Claude Code session starts or stops
waiting on you. A command that appears under *What happened* (task start/done/verify, a question answered,
a milestone approved…) draws the page once, as it exits — after its own line is in the trace — so the list
is never one event behind.

## The cockpit inside Claude Code (v0.28)

Forge ships a Claude Code mod (`hooks/cockpit.tsx`, Claude Code 2.1.287 or newer; an older one ignores it
and Forge works as before). In a Forge project it draws:

- **The band** above the prompt: the active milestone and its progress, the tasks in progress and the
  worker on each, the verify running, how many things need you, autopilot. `Open` opens the pane.
- **`/forge`** opens the pane: **Needs you** (open questions with their options as buttons, the
  recommended one marked; milestones waiting for review; audits waiting for triage; Claude sessions
  waiting on you; autopilot with a Stop button), **Tasks** (the active milestone, each task's step:
  to do, brief, implement, verify, review, done), **Workers** (the CTO's and each worker's recent tool
  calls, each worker's type, status, time running, tokens and model), **Project** (every milestone,
  its progress and how it grew), **Config** (every switch with its meaning; on/off switches toggle).
- **`/forge note <text>`** leaves a note for the next task's brief; **`/forge status`** lists what
  needs you. Both answer for you only: nothing goes to Claude.
- **Notices** when something new needs you.

What it does not do, by design (a repository test holds it to this): it adds nothing to Claude's
prompt or context, answers no permission prompt, runs no tool for Claude, and writes no state itself.
Every button is one `forge` CLI command (`question answer`, `config set`, `autopilot off`, `note add`),
validated and recorded like any other. It reads `forge status --json` every few seconds, which takes no
lock and leaves no trace line. Turn it off in the plugin's settings (`cockpit`); Forge is unaffected.

## Every release ends hardened (v0.27)

With `options.hardening on` (the default for new projects), a release closes with its own
**hardening milestone**, so the reviews do not depend on anyone remembering them.

1. **When.** Once every feature milestone of a release is approved, Forge says so (`milestone
   approve`, `status --json` → `needsYou` kind `hardening-due`). `forge release harden <R>` adds
   milestone `harden-<R>` as the release's last, with one **read-only audit task per track**.
   `release tag` refuses a release without one (or with `--skip-hardening --reason`, recorded —
   never for the first tagged release, which always gets its security audit).
2. **Tracks.** `cleanup` (dead code, duplication, re-implemented helpers, test-harness copies),
   `security` (authorization, injection, secrets, webhooks, money paths, and the production
   configuration the repo cannot prove), `modern-web` (the modern-web-guidance scan and guides,
   user-facing impact only), `seo` (pages readable without JavaScript, titles, structured data,
   sitemap, robots, llms.txt, FAQ content), `ui` (audit only: what makes screens look generated,
   with a proposed design direction first). Unset `options.hardeningTracks`: cleanup and security
   always, modern-web and ui for a frontend, seo for a public site. `--tracks` picks them per release.
3. **Audits.** Each audit task has its own brief (`forge brief <id>`): scope (what changed since
   the previous tagged release, or everything for the first), what to look for, the CI
   `forge-findings` artifact as a starting point, and the output: `forge/audits/<R>/<track>.json`,
   a list of findings (`id`, `file`, `line`, `issue`, `impact` critical|high|medium|low, `effort`,
   `fix`). The task's machine check validates that file. A fresh `forge-reviewer` runs it (the
   security model for security); it changes no code.
4. **Triage — your decision.** `forge audit list <R>` merges the tracks (one spot flagged twice is
   one finding, at the higher impact) and ranks them. `forge audit triage <R> --accept <keys>|floor
   --defer <keys> --dismiss <keys> --reason "…"`: accepted findings become fix tasks (`origin:
   audit`, parent = the audit), cleanup first; deferred ones stay on record; dismissed ones keep the
   reason. `floor` accepts every undecided finding at or above `options.hardeningFloor`;
   `options.hardeningCap` limits the fix tasks (`--over-cap --reason` to exceed it). The milestone
   cannot be approved while a finding is undecided.
5. **Close.** Fix tasks get their criteria and go through the normal loop; the gate runs the full
   verify once; your approval unblocks `release tag`.

Profiles: thorough → floor medium, cap 25; fast → floor high, cap 10. Projects created before
v0.24, and adopted projects on older defaults, keep hardening off until they turn it on.

## Machine checks in CI (v0.26)

Deterministic checks belong in CI, where they cost Forge's loop nothing. `forge ci checks` reads
`.github/workflows/` and reports three things:

- **Secrets** (blocking): a gitleaks (or trufflehog, detect-secrets) scan.
- **Dependency audit** (blocking): `npm audit` or an equivalent (pnpm, yarn, osv-scanner, pip-audit).
  The job Forge writes fails only on a **critical** production dependency; a stricter level you set
  yourself (e.g. `--audit-level=high`) counts as present.
- **Findings** (report-only, Node projects): `knip` (dead code, unused dependencies) and, for a
  frontend, `modern-web-guidance legacy-scan`, uploaded as the `forge-findings` artifact on release
  PRs into the release branch and pushes to it. They never fail a build; they are input for the
  release's hardening milestone.

`forge ci checks --write [--release-branch main]` writes **only the missing ones** to their own
`.github/workflows/forge-checks.yml`; your workflows are never edited. Tool versions are pinned
in the file (gitleaks is downloaded as a checksum-verified binary, so no action licence is needed).
A `forge-checks.yml` you edited is not overwritten without `--force`. Forge writes the audit for
npm only; other stacks get a note to add theirs. `preflight` warns while a blocking check is
missing. Branch protection (which checks are required) stays yours to set.

## Measuring Forge itself (v0.22)

Every DONE task is stamped with the Forge version, the orchestrator session and its model.
`forge usage` and the dashboard's Usage page roll cost per task — the task's worker transcripts
plus the orchestrator calls made while it was in progress — up by Forge version, orchestrator
model, milestone and total, with first-pass beside each, and flag a group where two orchestrator
models ran. Transcripts scanned before v0.22 carry no per-task cost until `forge usage --rescan`.

## Upgrading an existing project (v0.19)

`forge upgrade` lists the plan standards of the installed Forge and which this project
meets (detected from state, never a stored level). Automatic steps — e.g. splitting the old
component registry into parts, screens and tags — run with `forge upgrade apply` (state
backed up to `forge/state/backups/`). Judgement steps — milestones named after features and
grouped into releases; the architecture drafted from the repo and confirmed — are done by a
change script in `forge/changes/` (the forge-roadmap-review skill, "Upgrade mode", writes it):
`forge upgrade dry-run <script>` runs it on a throwaway copy and prints what would change;
`forge upgrade run <script>` refuses a script that was not dry-run unchanged against the
current plan; `forge upgrade revert` restores the backup while nothing else has changed;
`forge upgrade accept <step> --reason ".."` keeps the plan as it is. Upgrades use the normal
CLI, so every refusal (dependencies, frozen labels, started work) still applies.

## Safety nets (all enforced; every one has a regression test)

evidence-or-nothing DONE (current tree) · red-first criteria (vacuous checks refused) · retry
ladder (diagnosis required; 3rd identical attempt refused) · milestone gates (human approval +
security review) · baseline guard · one-orchestrator session lock (heartbeat on writes; second
session's writes blocked; `forge session takeover --force` clears a dead lock; 15-min TTL) ·
scope guard, both directions (item `scope.forbidden` + `options.protect` blacklist, AND — when
every in-progress item declares `scope.allowed` — a whitelist blocking edits outside the union;
`forge/`, spec dir, `docs/`, `*.md` exempt via `options.scopeExempt`; covers file-tool edits,
not shell writes — review covers those) · scope-required start (empty `scope.allowed` refused;
`--whole-tree --reason` for deliberate exceptions) · concurrency gate (`options.concurrency`,
default 1 = serial; higher caps require disjoint scopes — overlap refused) · state-write lock
(concurrent forge processes serialised by `forge/state/work.lock`; live contention refused,
dead-process locks broken + traced) · dispatch records (`task dispatch` — agent mix and
mid-flight messages in state, not transcript inference) · API-worker sandbox (v0.15: `worker run` writes only inside the item's allowed
scope, never `forge/`; runs only configured verify commands; cannot mark items done —
verification stays independent) · provider-failure taxonomy (`fail --kind provider` never
burns the escalation ladder) · item-shape guard (warnings on >8 scope globs, >6 criteria,
decision-shaped criteria — the T55 rule) · stop gate · state write-guard
(forge/state and config.json only via CLI) · titled logs (untitled decision/discovery
refused) · living spec · upgrade gates (v0.19: `upgrade run` only for a script dry-run unchanged against the current plan; a dry run that touches work history is refused; `upgrade revert` refused once the plan moved on; `arch remove` refused while items are tagged to the part)

## Refusals — meaning → action (abbreviated)

- "no acceptance criteria" → write criteria first.
- "unfinished dependencies" → pick a ready item.
- "already IN_PROGRESS" → resolve (done/fail/block) before re-start.
- "not next in plan order" → `forge task start` (no id) takes the next one; reorder with `task move`, or `--reason`.
- "needs a base branch" → `forge config set options.baseBranch <branch>` (or opt out: `options.integration manual --reason`).
- "built on branch 'milestone/<id>'" → `forge milestone branch <id>`.
- "outside … scope" at done → revert stray changes or widen scope with `task update --allowed --reason`.
- "BEHIND or diverged from HEAD" → the working copy lost Forge history; restore from `git show HEAD:<file>` before committing.
- "requires --escalate" → 2 failures recorded; change approach explicitly.
- "no passing verification record" → run verify; DONE is evidence, not claim.
- "tree changed since the passing verification" → re-verify (stale evidence).
- "prove nothing" → item already satisfied (cancel w/ reason) or checks vacuous (fix criteria).
- "baseline regression" → fix it, or `--skip-baseline --reason` (recorded).
- "awaits HUMAN approval" → the user must test and approve the previous milestone.
- "no recorded security review" → `forge milestone security <M> --note` first (or skip/off).
- "state files are managed exclusively by the forge CLI" → use forge commands, never hand-edits.
- "EDIT-WAR GUARD" → close one session, or `forge session takeover --force` if the other is dead.
- "SCOPE GUARD" / "PROTECTED PATH" → stop and report; revise scope/protect deliberately if wrong.
- "Open work items are still IN_PROGRESS" (stop) → settle each item.
- "needs a title — nothing was recorded" → re-run decision/discovery add with a title.
- "dependents" on cancel → `--dependents drop|cancel` explicitly.
- "no allowed file scope" → set it (`task update --allowed`) or declare whole-tree deliberately.
- "concurrency cap reached" → resolve the in-flight item, or the user raises `options.concurrency`.
- "overlaps the scope of in-progress item" → serialize the two items, or narrow one scope.
- "OUTSIDE the allowed scope" (hook) → stop and report; widen scope deliberately if the path belongs.
- "write-locked by another forge process" → another forge command is mid-write; wait and retry
  (dead locks break automatically and are traced).
- "not IN_PROGRESS — dispatch records a handoff" → start the item before recording its dispatch.
- "No worker model configured" / "No API key" → `forge config set providers.model ...` + export the key.
- "PROVIDER FAILURE" (worker run, exit 3) → `forge task fail <id> --kind provider` — retry later,
  switch models, or fall back to a Claude worker; never counts toward escalation.
- "ITEM-SHAPE WARNING" → the item is probably several items (or smuggles a product decision);
  decompose or resolve the decision with the owner before starting.

Debugging rule (for the user AND the orchestrator): before working around anything, run
`forge doctor` (install/state self-check: versions, cache, hooks, lock, orphaned IN_PROGRESS)
and `forge trace --refusals` (flight recorder: every CLI call + hook decision, version-stamped;
`--hooks`, `--last N`; `FORGE_DEBUG=1` records verbose payloads). Report what they say.

## CLI reference (run as `node <plugin>/bin/forge.js <cmd>` from project root)

`release harden <R> [--tracks a,b] [--force]` (v0.27) · `audit list <R> [--json]|triage <R> --accept <keys>|floor --defer <keys> --dismiss <keys> --reason "…" [--over-cap]` (v0.27) · `release tag <R> [--skip-hardening --reason]` · `ci checks [--json] [--write [--release-branch <b>] [--force]]` (v0.26) · `ci runs [--json]` (v0.30) · `env [--json]|refresh` (v0.34) · `milestone verify <M> --background` (v0.31) · `task verify <id> --fresh` (v0.30) · `status [--json]` (v0.25; the dashboard's Needs you / Loop / Project pages, v0.29) · `question list [--json]|answer <id> --choice <key> [--note]` (v0.25) · `note add "…" [--for <id>|next]|list [--all] [--json]|drop <n>` (v0.25) · `trace [--json] [--since <iso>]` (v0.25) · `init [--profile fast|thorough]` · `config get [--own]|set [--reason]|unset|reset <key>|--all|show|adopt [--dry-run]|profile [fast|thorough|none] [--clear] [--now --reason]` (v0.24) · `defect add|list|report` (v0.24) · `preflight [--full]` ·
`task add|list|show|start|dispatch|verify|done|fail|block|cancel|update` (start: `--agent`,
`--escalate`, `--whole-tree --reason`; dispatch: `--agent` (REQUIRED on a launch; a
`--kind message` inherits the launch's agent), `--kind launch|message`, `--note`;
verify: `--artifact`, `--skip-baseline --reason`; add/update: `--criterion "desc::cmd"`,
`--deps`, `--milestone`, `--component`, `--allowed`, `--forbidden`, `--mock`; update requires
`--reason` when criteria change after failures; cancel: `--reason`, `--dependents drop|cancel`) ·
`brief <id> [--save]` (--save → forge/briefs/<id>.md, completed in place, linked from the
dashboard; v0.16: the brief resolves the item's allowed scope into the actual file list and
tells the worker not to search the repo) · `worker run <id> [--model --max-turns]` (v0.15: execute an IN_PROGRESS item with an
API worker on an OpenRouter/OpenAI-compatible model — reads the saved brief; writes only inside
the item's allowed scope; runs only configured verify commands; records an `api` dispatch with
turns + token counts; key from env `OPENROUTER_API_KEY` or `providers.keyEnv`, never stored;
`fail --kind provider|worker` classifies failures — provider failures never count toward
escalation) · `milestone list|security|approve|reopen` · `decision add "title" [--authority
human|forge --decision --why]` · `discovery add "title" [--evidence --impact --affects]` ·
`baseline capture|check` · `arch scan [--write|--json] | list | add|update <id> [--name --kind --runs-on --summary --evidence --confirm] | link|unlink <a> <b> [--label --planned] | confirm | remove | lanes` · `screen add|update <id> [--app --mock --route] | assign <app> … | list` · `component add|update|list` (legacy, routed) · `upgrade [status] | apply | dry-run|run <script> | accept <step> --reason | revert` · `status` · `dashboard` · `stats` (first-pass + clean-run + efficiency) · `usage [--write]` · `session status|takeover
[--force]` · `trace [--refusals|--hooks|--last N]` · `doctor` · `hook session-start|pretooluse|
stop` (plugin internal).

Config: `verify.test|lint|typecheck|security|…` (all run in every verify) · `options.gates
per-milestone|end-only` · `options.security off` · `options.protect "p1/,p2/"` ·
`options.concurrency N` (max items in flight; default 1 = serial; raise only with disjoint
scopes and the parallel-dispatch rules) · `options.scopeExempt "a/,b/"` (whitelist-exempt dirs;
default forge/,spec/,docs/; *.md always exempt) · `options.usageAuto` (false stops the automatic token-snapshot refresh) ·
`options.verifyVerbose` (true restores full per-check output on stdout; the evidence in
work.json is always complete) · `options.graphify` · `options.web` ·
`specDir` · `phase spec|build` · `providers.model "<id>"` + `providers.url` (default
https://openrouter.ai/api/v1) + `providers.keyEnv` (default OPENROUTER_API_KEY) +
`providers.maxTurns` (default 24) — API workers, v0.15.

Project files: `forge/config.json` · `forge/state/` (work.json, preflight, baseline,
session.json lock, work.lock write-lock, components.json, trace.jsonl — hook-protected,
CLI-only) · `forge/
decisions.md` + `discoveries.md` (append-only, titled) · `forge/dashboard.html` (generated) ·
`spec/` + `spec/mocks/`.

Companions: `docs/manual.html` (this manual, interactive) · `docs/architecture.html`
(functional map + work-item state machine diagrams) · `docs/TRACEABILITY.md` (spec §→enforcement
+ post-v0 addendum with each mechanism's origin).
