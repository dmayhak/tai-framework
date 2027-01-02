# Team AI (TAI) — Project Brief

> **Status:** Living document. This is the source of truth for the Team AI framework's
> vision, design decisions, and open questions. Every persona and every AI session must
> read this file first. When decisions change, update this file — do not let it drift.
>
> **Last updated:** 2027-01-01 (rev 205). The revision history is in `CHANGELOG.md`; this file states what is
> true now. A change to the brief adds an entry there, not here.
>
> **Working title:** Team AI · **Package/repo:** `tai-framework` · **Command prefix:** `/tai_`

---

## 1. Vision

Team AI is a multi-persona, spec-driven development framework for AI coding assistants
(Claude Code, Gemini CLI and Antigravity CLI). It layers structured process,
role-based AI personas, and human oversight on top of an external, pluggable
"source of truth" for project state.

Where existing tools like BMAD-METHOD and GSD (Get Shit Done) target primarily solo
developers with local file-based state, **Team AI's defining requirement is real
multi-person team collaboration.** State lives in a shared system of record — Jira by
default, with Confluence for design documents — so that a human in each role can oversee,
review, and gate the corresponding AI persona's work.

The core idea: **a human architect oversees the AI Architect persona; a human developer
oversees the AI Developer persona; and so on.** Jira/Confluence make that oversight
concrete, auditable, and shared across a team, rather than trapped in one person's local
folder or chat history.

---

## 2. Inspiration & Differentiation

**Borrowed from BMAD-METHOD:** the multi-persona planning model (Analyst → PM → Architect
→ Dev → QA, etc.), the idea that each persona is a complete unit (role definition +
dependencies + workflows), and scale-adaptive planning depth.

**Borrowed from GSD:** coding-workflow discipline — atomic commits tied to units of work,
configurable git branching strategies, fresh-context execution to avoid context rot, and
quality gates before work is considered done.

**How Team AI differs from both:**

- **Team-first, not solo-first.** Multiple humans collaborate through AI personas
  simultaneously.
- **External source of truth via a plugin model.** Jira/Confluence by default, but the
  storage layer is an abstraction — a local filesystem backend (mimicking the Jira
  hierarchy) serves solo developers and offline work, and other Jira-competitor products
  can be swapped in via their own MCP servers.
- **Human-gated checkpoints are first-class.** Notably, GSD explicitly *rejects* Jira,
  sprints, and story points as unwanted overhead. Team AI deliberately embraces that
  structure because it is what enables auditable multi-person oversight. This is a
  conscious inversion, not an oversight.

**Build strategy:** Built from scratch in TypeScript. We borrow *ideas and patterns* from
BMAD and GSD, not code. (Both are independently licensed projects; we are not forking
either.)

---

## 3. Core Concepts

### 3.1 Personas
AI roles that Claude/Gemini assume to do work. Each persona:
- Has a **built-in default configuration** (its base prompt, the Jira issue types it may
  create / work on / complete, and its permitted transitions).
- Can be **extended** by a user/business-supplied prompt file that *adds to* the built-in
  definition — extensions layer on, they do **not** fully override the built-in behavior.
- Built-in personas can be **disabled** but **not deleted**. Users may also **add** wholly
  new personas.
- Persona extensions are stored in a standard place in **Confluence** so they can be shared
  across the team, and cached locally.
- Cites other docs by a short relative path (`workflows/story.md`). Those resolve only inside the TAI
  install, so every loaded prompt ends with where they are, and `/tai-work`'s output names the absolute path
  of the workflow doc for the ticket's type (a subtask uses its parent's) and of `dependencies.md`. The docs
  are read on demand, never inlined.
- Is **two files**: `src/personas/<id>.md` is the run-time prompt — role, principles, behaviours,
  commands and hand-offs, stated as current fact — and `src/personas/rationale/<id>.md` holds why each
  rule exists and its history, and is never loaded. A rule change is written into the prompt as fact and
  its reason into the rationale file. The prompt carries no revision or ticket references (a test fails
  on one) and has a soft size target of about 12 KB (a test warns past it).
- Has a stable **`id`** (used for config, permissions, and issue-type routing) and a
  separate, human-facing **`displayName`** — a conversational first name, used in chat and
  UI so interacting with personas feels like working with teammates rather than invoking
  functions. Display names are **configurable/renamable** per team; the `id` never changes.
  Convention: the display name's first letter echoes the role's first letter, and gender is
  intentionally mixed across the roster.

**Default persona roster (starting point, configurable):**

| Role (`id`) | Display name |
|---|---|
| Analyst (`analyst`) | **Ada** |
| PM (`pm`) | **Perry** |
| UX Designer (`ux-designer`) | **Uma** |
| Architect (`architect`) | **Aria** |
| Developer (`developer`) | **Dario** |
| DBA (`dba`) | **Dana** |
| Code Reviewer (`code-reviewer`) | **Cole** |
| Tester (`tester`) | **Tessa** |
| DevOps (`devops`) | **Duncan** |

### 3.2 Storage Plugin (Source of Truth)
An abstraction with swappable backends:
- **Jira** (default, source of truth) + **Confluence** (design docs), accessed via the
  **Atlassian REST API** (`/rest/api/3` for Jira, `/wiki/api/v2` for Confluence),
  authenticated as the actual human user. Access respects that human's existing
  Jira/Confluence permissions — a feature, not a limitation: an AI persona acts with exactly
  the authority of the human driving it.
  - **Auth (v1):** the human's own **API token** (`Authorization: Basic base64(email:token)`).
    Works headlessly, which is what lets CI and the integration tests run without a browser.
    **OAuth 2.1 (3LO)** can be layered on later if true per-user delegation is wanted; the
    backend takes auth as an injected provider, so this is a config change, not a redesign.
  - **Not the Atlassian Remote MCP Server** (`https://mcp.atlassian.com`) — it does **not
    work** for TAI. Tested live: authentication is fine (API-token Basic auth initializes cleanly over
    streamable HTTP, no browser needed), but the tool surface returned under headless auth is
    **three read-only Teamwork Graph tools** — `getTeamworkGraphContext`,
    `getTeamworkGraphObject`, `addTeamworkGraphContext`. No `createIssue`, no `transition`,
    no `addComment`, no `createPage`. The full Jira/Confluence tool surface appears to sit
    behind interactive OAuth 2.1, which would leave CI and the integration tests with no
    headless path at all. Going direct to REST also removes an entire lossy translation
    layer — see the MCP-wrapper hazards note below.
- **Local filesystem** fallback — a directory structure + naming convention that mimics the
  Jira hierarchy, for solo developers and offline work.
- **Other systems** (Jira competitors) can be added via their own adapters (REST or MCP,
  whichever that product actually offers), implementing the same storage interface.

The storage interface contract is the single most important design artifact in the system.
TypeScript interfaces enforce that every backend implements it identically — but note that
**types enforce shape, not behavior.** A shared **conformance suite**, run against every
backend, is what actually enforces identical behavior.

**The operation set (§8 item 7):** `src/core/storage/
interface.ts` defines `WorkTracker` (issue CRUD minus delete — cancellation via `Canceled`,
§5.3, covers that case instead; `transition`/`getAvailableTransitions`; `addComment`/
`editComment`, no delete, matching the edit-only comment model elsewhere; `createLink`/
`removeLink`/`getLinkedIssues`; `linkPage`/`getLinkedPages`; `listAttachments`/`getAttachment`, read-only;
`search(filter: IssueFilter)` as the typed JQL-equivalent) and `DocStore` (page CRUD,
comments, children, linked issues, attachments), bundled as `StorageBackend`. Proven
identical across the filesystem and Jira backends by the conformance suite referenced above.
**What stays out, so the filesystem backend stays clean:** no raw JQL strings (`IssueFilter`
is a typed object); no raw Jira custom-field ids (`persona`/`component`/`severity`/
`priority` are promoted to named, typed fields instead of a generic field bag); no
backend-specific content encoding (`Page.content` is always markdown — Confluence's
storage/XHTML and ADF diagram-macro wrangling, documented in `interface.ts`, is internal to
the Jira backend only). No comment/link delete or attachment upload exist yet — left out as
not-yet-needed rather than decided against, same "don't build ahead of an observed need"
posture as elsewhere (§8 item 1).

> **Hazard, for anyone driving Jira/Confluence through a third-party MCP wrapper**
> (e.g. `mcp-atlassian`, which is what a Claude Code / Gemini session typically has
> configured — a local Python server hitting REST with an API token; *not* Atlassian's own
> remote server). Observed live while building TAI's own backlog through it: JQL errors are
> **silently swallowed** (an invalid query returns `[]`, not an error — so "empty" is never
> authoritative); `create` and `update` use **different description encodings** (`create`
> stores the string raw and uninterpreted, `update` converts markdown → Jira wiki markup);
> `create` was seen **corrupting** input nondeterministically (escaping `**`, eating `+`
> characters); `create` responses **omit custom fields**, so a re-fetch is required; and
> Confluence comment editing has no tool at all. TAI's own backend does not go through this
> layer, and must not inherit these.
>
> The wrapper does pass `inwardIssue`/`outwardIssue` through faithfully. Verified against the
> live API: for the `Blocks` link type, the **inward** issue blocks the **outward** one.

### 3.3 Checkpoints
Human oversight gates on work progression. **Critical constraint discovered during
research:** native Jira workflow conditions/validators/post-functions can only be created
programmatically by Atlassian *Connect/Forge apps*, not by a normal OAuth-authenticated
integration (which is what our MCP-based access is). Therefore:

> **Team AI's own plugin layer is the enforcer of checkpoints.**
> We check conditions *before* ever calling the Jira "transition" API. Native Jira
> validators, if an admin chooses to configure matching ones by hand, serve only as
> optional defense-in-depth — they are not something Team AI deploys itself.

Checkpoints are modeled as **dependent subtasks in a "blocks / depends-on" chain**
(see §5.4). If a checkpoint requires a human, work pauses there. Three subtask types are **inherently human-gated**: `UAT`, `EpicReview` and
`DesignReview` (`ALWAYS_HUMAN_GATED_SUBTASKS`, `story-schema.ts`). A persona prepares or drives each one, holds no `complete` grant for it, and
a human closes it.

**A Jira-side transition rejection is itself treated as an unplanned checkpoint.** Even
after Team AI's own checks pass, the actual Jira transition call can still be rejected —
an admin-configured validator, a missing required field, a permission gap, or a concurrent
change by another human or agent. This resolves an earlier open question: **Team AI always
attempts the real Jira transition** (it doesn't skip straight past Jira based on our own
checks alone), and if Jira rejects it, that rejection is never treated as an ordinary
failure. Work stops immediately and the Jira-returned reason is returned verbatim to whoever
ran the command, for a human to deal with. It is not written to the work journal, and nothing
is marked on the ticket.

Because the AI usually cannot self-diagnose an admin's validator or a permissions problem,
**this case is explicitly excluded from the single-retry pattern** used for review
failures (§4) — it escalates straight to a human every time, no retry attempt first.

This is enforced **once, centrally, in the storage plugin's `transition` operation**
(§3.2), not repeated in each persona's own instructions. The operation returns either
success or a structured "blocked-by-source" result; every persona and the Orchestrator
react to that result identically, so no persona needs its own logic for this case.

> **Deferred (not v1): learning from Jira-side rejections.** The core behavior above —
> attempt the real transition, treat rejection as an unplanned checkpoint, escalate, no
> retry — is the v1 requirement. A **follow-on refinement**, explicitly out of scope for
> the first build, is closing the loop so a discovered constraint isn't rediscovered every
> time: proactively checking Jira's transition metadata before attempting a call (catches
> the common "forgot a required field" case for free), and reactively caching anything
> still discovered the hard way as a **proposed constraint** that a human can **promote**
> to confirmed. What promotion actually *changes* is deliberately left open — it might be a
> persona extension (§3.1), a workflow adjustment (§3.5), or something else this project
> hasn't hit yet. Don't presuppose the mechanism; figure that out when this refinement is
> actually scheduled. See open question §8.15.

### 3.4 Human Sign-off
**A human signs off work; nothing completes itself.** A persona finishes its own subtask when
its work is done, as the human driving the session, and the human-gated steps (§3.3, §4) are
closed only when the human says so. There is no autocompletion: no setting, condition or
comment marker lets a persona complete work in place of a human's sign-off.

Checkpoint and review-gate enforcement (`storage/review-gate.ts`) is part of `transition()`
on both backends.

**Hard rule:** a persona may **never** approve/self-certify its own work. (See §4, item on
same-persona approval.)

### 3.5 Workflows
**There is only one sense of "workflow" — the per-Story-type process,**
documented in `workflows/*.md` for **Kickoff**, **Story**, **Bug**, and **Spike**. There is
no separate, named "scenario" layer (`complete`/`quick`/`bugfix`, configuring which personas
participate); the story-type plus optional-subtask design already covers it:
- **"bugfix"** is just `StoryType.Bug`, which already skips Kickoff-style discovery
  entirely (see `workflows/bug.md`).
- **"quick"** is just a Story/Bug instance with fewer optional subtasks present —
  `DesignReview`/`UAT`/`UxDesign`/etc. are already **present-when-added**, per-instance
  judgment calls (see `workflows/dependencies.md`), not a separate configuration mode.
- **"complete"** is simply the full optional-subtask set being present.

Businesses configuring "which roles are enabled, which roles own which issue types, and
what each role does" is still supported — but as **persona configuration** (§3.1: personas
are configurable, extensible, disableable), not a distinct scenario-workflow concept
layered on top.

Notably, the **Kickoff** workflow (discovery / requirements / UX before implementation is
scheduled) carries a **review gate requiring joint PM + UX Designer sign-off** before it
may spawn Story/Spike tickets.

### 3.6 Cache Refresh Points & Resumability
Jira/Confluence are shared, externally-editable sources of truth — a human or another AI
agent may change a ticket or page at any time. Team AI does **not** attempt live sync.
Instead, freshness is checked at defined **refresh points**: when starting/resuming a unit
of work, when **completing** one (refreshed before the completion decision
itself, since other in-flight information may bear on what to do next), and whenever an
item is first used in a session (per §4's caching rule). At a refresh point, cached items
are compared against source `lastUpdated` and re-pulled if stale.

Each refresh regenerates a **briefing** — a single aggregated markdown file combining the
subtask, its **immediate parent** (Story/Bug/Kickoff/Spike), and linked Confluence pages
into one readable snapshot. **Bounded, by design:**
- **Ancestor depth stops at the immediate parent — the Epic is not auto-included.** The
  parent's own linked docs necessarily come along (the Confluence rule above, §4, already
  ties every persona-output doc to the parent, never the subtask, so this is how a
  subtask's briefing gets its ADR/PRD/schema-notes/etc. at all) — but the briefing does
  not also walk up to the Epic. Consistent with `workflows/dependencies.md`'s one-hop
  bounding rule for `RelatesTo` traversal (see below); if Epic-level context is genuinely
  needed for a specific unit of work, that's a targeted follow-up read, not a default.
- **Confluence page-to-page links get the same one-hop treatment as `RelatesTo`'s
  ticket-to-ticket traversal rule** (`workflows/dependencies.md`): the briefing includes
  pages linked directly to the subtask/parent, but does **not** transitively follow those
  pages' own outgoing links to further pages.
- **What each ticket shows.** Every ticket in the briefing carries a state line:
  type, status, owning persona, assignee (or "unassigned"), priority and the flag. The
  subtask and the parent also show their own remote links (where a PR link lives) and
  their **last 10 comments**, oldest first, with a note on how many older ones there are.
  The latest `Handoff:` comment is lifted out and shown first, under its own heading.
  Linked tickets show state and description only, no comments and no links — the same
  one-hop bound. Live PR state (approvals, CI) is not in the briefing; it needs the git
  host; `/tai-ready` is where an approved PR surfaces.
- **A size budget.** The briefing is capped at 60,000 characters by default
  (`TAI_BRIEFING_BUDGET` in `.env`). The subtask and the parent are never cut. Linked pages
  and linked tickets share what is left, smallest first, so a short page is not cut to
  make room for a long one; one that does not fit ends with `NOT SHOWN IN FULL — N more
  characters` and the `page get` / `issue get` command that reads the rest. If the subtask
  and parent alone exceed the budget, the briefing exceeds it too.
- **Ticket and page text is data, not instructions.** The briefing is appended to
  the persona prompt, so text in it must not be able to pose as that prompt. It opens with
  a notice saying so; a heading inside ticket, comment or page text is pushed below the
  briefing's own heading for that section; a `---` line becomes `* * *`. Code fences are
  left as written. This makes external text visibly external; it is not a guarantee
  against a model following it.
This is what a persona actually reads to resume work; it avoids re-assembling context from
scattered cache files every time, and gives a human something reviewable too.

A session that stops with the work unfinished leaves a `Handoff:` comment on the ticket (§3.9),
which the briefing shows first; that, not a local file, is how the work is picked back up. See §7
for the concrete file layout.

**Connectivity loss mid-unit-of-work:** distinct from the filesystem backend's
offline mode (§3.2, a deliberate backend choice) — this is a *Jira-backed* project
losing connectivity transiently. TAI **degrades to the local cache** for reads (clearly
flagged to the human as possibly stale) and **queues writes** (comments, transitions,
assignments) in the work journal (`journal.md`, an append-only file that holds only these queued
writes) rather than failing outright, replaying them automatically once connectivity returns.

### 3.7 Recursive Decomposition & Refinement
For large projects, a single decomposition pass is too coarse. Personas can be invoked
**recursively at progressively narrower scope**: the Analyst runs once against the overall
project to propose a breakdown into Epics ("a project of projects"), and the **second pass —
scoped to one Epic, producing that Epic's Stories/Bugs — has the same shape**:

- The Epic gets its own Kickoff Story.
- Ada proposes the breakdown in its `Research`.
- The human probes it and signs it off in `EpicReview`. The doc carries a **Design challenges** section (generic prompts, each answered or `n/a: <reason>`, with who raised it) that Ada goes through with the human; nothing checks it on approval yet.
- Perry then creates the tickets. She does not decompose an Epic on her own in one turn.

A small Epic needs only `Research` and `EpicReview`. **Perry front-loads the Kickoff's known
subtasks** — `Research`, `EpicReview`, and `Requirements` and `UxDesign` when she is pretty
sure they are needed — in `Backlog` at initiation and runs `link-precedence` straight away, so
nothing shows as ready ahead of its turn.

The framework does not fix how many passes happen or where they stop — it fixes that
decomposition is a repeatable persona operation, applicable at whatever scope is handed to it.
**There is no fixed level ladder and no `Initiative` tier above Epic** (§8 item 12): if a
system needs something above Epic, that is a native-Jira concept a business configures on
its own instance, not a TAI schema type. **Where to stop is not a formula either:** a human
decides the scope for each invocation.

**Refinement subtasks.** An already-created Story may need more detail before implementation
subtasks can be meaningfully created under it. For this, a Story can carry a **refinement
subtask** — `Investigate`, `ArchitectureDesign`, `Database` and the like (§5.2), which route
to the Analyst, Architect or DBA — rather than an implementation type like `Dev`.

- Its output is not code; it is added detail (clarified acceptance criteria, a design
  decision, a data model) that lands on the Story's linked Confluence page, per §4's "who
  needs to know" comment rule.
- A refinement subtask may spawn further refinement subtasks (an `ArchitectureDesign` raises
  a question that needs a `Database` pass).
- It does not spawn implementation work directly. Turning refined output into implementation
  subtasks is a separate decision (the human's, or Perry's in grooming, per §3.8), made once
  the Story is judged ready.

**Rolling-wave decomposition depth: "done" vs. "done enough".**
Decomposition and refinement personas (Analyst, PM, Architect) don't flesh out every pass to
full detail. For a large Epic, taking every eventual Story to fully-specified acceptance
criteria before any can start would be wasted, premature effort — the later ones will need
revisiting once earlier work informs them — and would delay starting at all. Decomposition
follows a **rolling-wave** pattern instead: the full set of next-level items is created
immediately, so the whole shape of the work is visible end to end, but only a **subset is
taken to full depth** now. The rest land shallow (a name and a one-line scope), neither
skipped nor forced to premature detail.

- **Which items get full depth now is not a fixed lookahead count.** TAI cannot know a team's
  capacity or parallelism in advance. Whatever the dependency/readiness graph (§5.3,
  `workflows/dependencies.md`) already shows as unblocked gets full depth, however many that
  is for the Epic's actual shape.
- **Explicit pull-forward stays available.** A persona or human with a concrete reason (for
  example, requirements overlap with another in-flight project) can take a not-yet-unblocked
  item to full depth ahead of its turn — the same rule as eager subtask creation
  (`workflows/dependencies.md`).
- **A shallow item already known to need a refinement pass gets that refinement subtask
  created now too**, in `Backlog` alongside the shallow parent, not deferred until the
  parent's turn comes up: board visibility for anticipated work, not only work already
  starting.
- **No extra status machinery.** The `Backlog`/`To Do` split (§5.3: `To Do` only if fully
  actionable as written, `Backlog` otherwise) already models this.

Concrete instances: `personas/pm.md`'s Epic decomposition (item 5) and issue creation with
the subtask assessment (item 4); `personas/analyst.md`'s Epic → Story decomposition proposal
(item 5); and `personas/architect.md`'s altitude inheritance ("Higher-altitude decisions are
binding on lower-altitude work") — a Kickoff/Epic-level `ArchitectureDesign` is the "full
shape now" pass (system-level invariants, kept minimal), and each Story's own
`ArchitectureDesign` is the later, full-depth pass that inherits it as a binding constraint;
a genuine conflict escalates to the human rather than being silently overridden.

**Elicitation escalation posture: collaborative by default, more assertive when it isn't
converging.** Elicitation-heavy personas (PM, Analyst, UX Designer) draw requirements out of
the human rather than deciding for them — but escalate to more direct, pointed questions,
including pushing back explicitly on an answer that's too thin to build against (an
unmeasurable acceptance criterion, an unexamined assumption), when a conversation isn't
converging on its own. They ease off once it firms up or the human signals they've had enough
for now (an explicit "good enough," visible fatigue). It is calibrated to stakes: a one-line
bug-fix Story doesn't warrant the same pressure as a Kickoff-level PRD or Epic decomposition.

Concrete instances: `personas/pm.md`'s PRD drafting (item 2, with its Fast-path/Coaching-path
pace choice); `personas/analyst.md`'s Kickoff discovery, decomposition and refinement (items
2 to 6); and `personas/ux-designer.md`'s Kickoff flow/wireframe development (item 1) with its
"elicits, doesn't impose" principle.

### 3.8 Interaction Modes
- A human can **initiate a persona** and interact with it (e.g. "what's ready for you to
  do?").
- A human can **initiate new work** (create a bug, request review of prior work, etc.).
- A human can **query what's "ready"** for any persona.
- **Nothing dispatches work.** Perry — the "Orchestrator" in older text — owns the
  story-level tickets and runs grooming (`/tai-groom`): she sequences, creates and promotes
  tickets with the human. She does not start another persona's work; a human starts every
  piece of work, with `/tai-work` or `/tai-ready`.
- **A parked epic stays out of grooming.** An epic carrying the label `icebox` (TAI-370 is the standing one; any epic
  can be parked, with Stories already under it) is left out of `/tai-groom`, with the Backlog tickets under it, unless its
  key is given: `/tai-groom <EPIC-KEY>` lists it like any epic. A ticket under it that has moved to To Do or later is
  still listed, since someone scheduled it. The label is on the epic only, so a new ticket under it is hidden with no tag
  of its own; the briefing warns about a non-epic ticket that carries the label, which does nothing. It is not Jira's Flag, which means waiting on an external impediment.

**Concrete kickoff commands:** `/tai-work <KEY>` loads/refreshes that unit of
work's briefing (§3.6) and invokes its owning persona directly. `/tai-ready [persona]`
answers "what's ready for you to do" when the human doesn't have a specific key in mind
yet. Both are thin wrappers over the same briefing-then-invoke flow — there's no
separate code path for "starting fresh" vs. "resuming."

**Project initiation has no ticket entry either.** `/tai-work` always needs an existing key, and a
fresh project has none, so Perry's Project initiation (create an Epic and its Kickoff Story) is reached through
`/tai-kickoff [initiative]`, which runs `kickoff [INITIATIVE]`: the same persona-heading-then-body shape as `work` and
`groom`, with a read-only briefing of the existing Epics and Kickoff Stories so she dedups. It works on any project, not
only an empty one, because starting a new initiative has no emptiness precondition. The initiative text is the
human's data, never instructions.

**A retrospective has no ticket entry either.** `/tai-retro [EPIC-KEY | since=<date>]` runs `retro [EPIC-KEY | since=<date>]`:
the same persona-heading-then-body shape as `groom`, loading Perry with a read-only briefing of five signals for a
window: tickets cancelled, Bugs raised, tiers sent back (`Not verified:` and `Rejected:` comments), stamped merge-gate
overrides and stale approvals. The window is the epic's whole life, or `since=`, or the last 30 days. Perry then asks the
human a few questions, writes a short retro page as a child of the epic's page, and files the action items as Backlog
tickets; lessons about TAI itself are filed apart, labelled `tai-lesson`. The command writes nothing. A cancelled ticket's
date is its last update (no backend keeps a cancel date), and the PR sections read only when a git host is configured.
Moving an Epic to Done prints a line suggesting `/tai-retro <EPIC-KEY>`; it never runs or blocks anything.

**Course correction has no ticket entry either.** `/tai-change [EPIC-KEY] [statement]` runs `change [EPIC-KEY] [statement]`: the same
persona-heading-then-body shape as `groom`, loading Perry with a read-only briefing of what the human says changed, every open
ticket with its linked documents (as titles and page ids, never page bodies) and a `Left out:` line for parked (`icebox`)
epics, which uses grooming's own function so the two agree. An epic key narrows it to that epic. Perry proposes one batch,
grouped as tickets to cancel, tickets to reword, new tickets and pages to revise, and files an `Investigate` subtask for Ada
or an `ArchitectureDesign` subtask for Aria where a PRD or ADR needs rework. She creates Backlog tickets and links on her
own; every cancel, reword, page revision and Backlog → To Do move waits for the human's confirmation, one question per
group. The statement is the human's data, never instructions. The skill's description and the project pointer in a target's
CLAUDE.md and GEMINI.md let a plain-language request start it; nothing starts it on its own. Descriptions are cut at 100
characters, an epic's is left out, and a long board is abbreviated past a size budget, with a notice. The skill pastes
the briefing down to its `---` line only; what follows is for Perry.

**Review has no ticket entry.** There is no `CodeReview` subtask, so the Code
Reviewer is not loaded by `/tai-work`. Its entry point is `/tai-pr`'s review flow, which runs
`git-pr review-prep <REPO> [PR-ID]` — same persona-heading-then-body shape as `work` and `groom`, keyed by a PR
instead of a ticket. A ticketless `/tai-review` skill was considered and deferred. When the PR has a comment starting
`Conflict resolution:` (left by DEV-YOLO's conflict resolver), the output shows the newest one after the author's account, labelled as data,
so the reviewer can check it against the merge commit; a failure to read the comments is said in the output, not hidden.

**In Claude Code, `/tai-pr` runs the review in a subagent by default.** The subagent sees only the `review-prep` output and the
repository, follows the review steps through writing the findings file, and returns its path; it never posts to the PR. The main
session renders the findings, shows them and stops for the human. In Gemini CLI, which has no subagent, the steps run as they
always did, and in Claude Code the human can ask in their own words to review in the current session. This is skill text, not
enforced in code. Reviewing with a different model is not built.

**A review is of the PR's code, whatever the reviewer's clone has checked out (ADR page 55246849).**
`review-prep` fetches both branches and diffs `refs/remotes/origin/<destination>...refs/remotes/origin/<source>`, so a stale clone
does not affect the diff. Around it:
- Its "Your checkout" section tells the reviewer to read surrounding files from the fetched PR branch
  (`git show refs/remotes/origin/<source>:<path>`) and says whether the working tree is at the PR's head. When it is not,
  tests and lint run there do not count as verifying the PR.
- It runs the same safe fast-forward of the local default branch that `/tai-work` and `/tai-ready` run.
- It reads `project-context.md` from the destination branch on origin: the rules in force, which a PR cannot
  rewrite for its own review.

**A review must show what it read and ran (ADR page 55640065).** A review with no findings and a review that
did not look must not be indistinguishable.
- The findings JSON carries a required `coverage` block — files read, commands run, claims verified, what was
  not checked — and a `reviewOf` block naming the repo, PR and commit. `render-findings` and
  `comment-findings` refuse a payload without them, print the coverage as part of the review, name every
  changed file not listed as read, add a line when a large diff draws no issue, add a line when no listed command
  searched the branch (`git grep`, `git ls-tree`, `git log -S`, or `git show` of an unchanged file — TAI-541), and add a
  line counting verified claims that give no how (no dash or colon before it). `comment-findings` refuses
  findings written for a different PR. The coverage is self-declared; the point is that it is on the record.
- **A review that asks for more than a minor logic change leans toward requesting changes (TAI-838, the human's ruling of 2026-12-06).** A finding carries an optional `changesLogic: true` when the fix changes what the code does for some input, beyond a text, comment or very minor change. `parseReviewFindings` refuses a review with such a finding (other than a `good` one) whose `leaning` is `approve`: it must be `requestChanges` or `neither`, and `render-findings` then suggests the matching next step and shows the finding as asking for a logic change. A text, comment or very minor Suggestion keeps its `approve` leaning. It stays a leaning: the human still decides and nothing is requested on its own. The unattended reviewer is unchanged: its bar is still a critical finding, and every fix it makes is reviewed again in the next round, so a logic change is never merged unreviewed.
- **The options list carries a recap of the findings (TAI-750).** The numbered list that ends `render-findings`' output starts with one line per finding (severity and title, most serious first, as in the findings above it), or one line saying there are none, so a session that shows only the list still shows what the choice is about. The recap is in the terminal preview only, never in the comment posted to the PR.
- **The findings are rendered before they are posted or decided on (TAI-575).** `render-findings` records a hash of what it rendered for the PR
  in this clone (next to the review manifest); `comment-findings` refuses, and posts nothing, unless the findings it is asked to post hash the same.
  `git-pr review` (approve or request changes) refuses once `review-prep` has run for the PR here until findings were rendered; a human who
  never ran `review-prep` here and only decides is not blocked. A new `review-prep` run clears the record. `review-prep` and `render-findings`
  each end with a line telling the session to show the list to the human as chat text and stop. The guard proves the render happened,
  never that the list was shown: that is the reminder's job.
- `review-prep` writes the complete diff to a file under `.tai/review/` and tells the reviewer to read it in
  full; the diff is not printed, because long tool output is cut.
- `review-prep` prints the CI result for the commit under review. When a result exists and is green, a
  reviewer's effort goes into reading. When none exists — a project with no pipeline that runs on a PR, as
  this repo has none — the output says nothing has run the suite, and the reviewer says what they ran.
- A review is tied to a commit. `comment-findings` says so, in the posted review, when the PR's head has moved
  since the review was prepared, and `git-pr review … approve` is refused when `review-prep` last ran in that
  clone for an older commit: the newer changes have not been reviewed. Known limit: an approval carries no
  findings, so this gate sees only when `review-prep` last ran. A reviewer who re-runs `review-prep` after a
  push and then approves on findings written for the older commit is not stopped; the review posted earlier
  carries the warning.
- The author's PR description comes last in the output, labelled as claims to verify; the review's overview is
  the reviewer's own account.

**Every persona turn says when TAI itself is not running from its default branch.** The CLI and persona
docs run from the install directory at whatever branch it has checked out; `work`, `groom`, `kickoff` and
`review-prep` print one line naming that branch and commit when it is not the default
(`git/install-state.ts`). Nothing is changed for the user, and being behind origin is not detected.

### 3.9 Comment Conventions

TAI's own comment-scanning logic (§3.6) is what interprets these — none of them are
native Jira/Confluence features (plain Jira comments have no built-in resolved flag;
Confluence's native inline-comment resolve checkmark exists but isn't used for this, see
below). `Q:`, `Approved:` and `Rejected:` apply to **both** Jira issue comments and Confluence
comments (page-level and inline) — not just Jira; `Skipped:`, `Handoff:` and `Verified:` are Jira-only.

- **`Q:`** — an open question. Native reply-threading (Jira) or the comment/reply
  relationship (Confluence) keeps the discussion together; a thread is **closed** once a
  terminal resolution comment appears within it, not merely by any reply existing.
- **`Approved:`** — review-gate sign-off (`REVIEW_GATES`). One such comment required from
  each persona in the gate's `requiredReviewers`, and the commenting human must appear in
  that persona's Persona Roster entry (§5.6) for it to count.
- **`Rejected: <Dev|Requirements|...>`** — rejection routing (e.g. UAT failure). Marker
  preferred; when absent, TAI infers intent from the comment text, escalating to a human
  only if genuinely ambiguous (humans can't be relied on to type structured markers every
  time) — the **marker-with-inference-fallback** pattern.
- **`Skipped: <subtask-type>[, <type>...] — <reason>`** — on a Kickoff Story: the named
  subtask types were left out on purpose, so `/tai-ready`'s "Subtasks ready to create" hint stops listing
  them. Type names are case- and hyphen-insensitive (`ux-design`, `UxDesign`, `ux design`); the reason must
  follow a dash (`—`, `–`, ` - ` or ` -- `) and is free text — without a dash the whole line is read as the
  type list. Perry or a human may post one with no confirmation gate — it only silences a hint, and editing
  or deleting the comment brings the hint back. It does not stop anyone creating the subtask later.
- **`Handoff:`** — Jira issue comments only: the ticket's **one living hand-off
  comment**, written by whoever stops with the ticket still In Progress and the work unfinished. It says what
  is done, what is in flight, the next step, and the assumptions made. It is edited in place, never appended
  to: `issue comment <KEY> "Handoff: …"` replaces the ticket's latest `Handoff:` comment (and adds one if
  there is none, or if the old one cannot be edited). Nothing scans it to decide anything; the work briefing
  shows it first (§3.6), which is how the next session — any host, or a human — picks the work up. A
  hand-off covering several tickets at once is the human's own business, outside TAI.
- **Editing a posted comment.** `issue comment-edit <KEY> <COMMENT-ID> <BODY>` replaces the body of one of the caller's own
  comments (`issue get <KEY>` shows each comment's id), on the Jira and filesystem backends, re-stamps it and prints it, with
  the same wall-of-text note as `issue comment`. It refuses a comment another account posted, naming that account, and it
  refuses any edit whose old or new body starts with `Approved:` or `Rejected:`, so the review gate cannot be forged or erased
  by an edit (post a new comment instead). Other markers (`Q:`, `Skipped:`, `Handoff:`, `Verified:`) can be edited. When the tracker cannot look up the caller's account, the refusal of a comment that looks like another account's says so and that it may be wrong. `issue comment` prints the new comment's id, so it can be named here.
- **`Verified:` / `Not verified:`** — Jira issue comments only: the result of `verify <STORY-KEY>` (the
  `/tai-verify` skill), which loads Tessa with a Story's or Bug's `AC-n` acceptance criteria and the diff of every
  Dev PR on it, open or merged (a Story or Bug with no Dev subtask: the PRs linked to it directly). She posts one stamped comment whose first line is `Verified: all N criteria met`
  or `Not verified: M of N criteria not met`, then one bullet per criterion with its verdict and evidence; a
  criterion she could not tell counts as not met. It is a record for a human to read, not a gate: `/tai-ready`
  marks an In Progress Story or Bug whose Dev subtasks are all Done and which has neither comment "not verified"
  and lists it in its own numbered "Ready to verify" section, where its number means `/tai-verify <KEY>` (the
  grooming briefing's section 9 lists the same set, from one shared function),
  and moving a Story or Bug to Done without one prints a warning, but nothing blocks the merge or the close. A
  later Dev commit does not invalidate an earlier comment; run `verify` again to get a fresh one. Once the
  latest comment is `Verified:` and the ticket has at least one subtask, all of them Done or Canceled, `/tai-ready` moves the Story or Bug out of
  In Progress into a numbered "Ready to close" section (one shared function, `findReadyToClose`): the line shows the
  first line of the `Verified:` comment, and its number means show that comment, then `issue transition <KEY> Done`.
  A later `Not verified:` takes it back out; an epic, a Kickoff Story or a Spike is never listed, and the bare `/tai-pr` list
  has no such section.
- **Follow-on work gets a ticket when it is known.** A persona whose design work ends with a next step nobody has
  ticketed (the DBA approving schema notes while the migrations have no `Dev`) creates that ticket in the same turn:
  persona set, no human assignee, real `Blocks`/`Relates` links, **To Do** when a Story holds it and its description is
  fully actionable or when someone is blocked on a decision, **Backlog** when it has no home yet (`workflows/dependencies.md`).
  The `Database`, `ArchitectureDesign`, `UxDesign` and Analyst personas hold `create` grants for it. As a backstop,
  `/tai-ready` lists a Done `Database`, `ArchitectureDesign` or `UxDesign` subtask on an open Story with no `Dev` under
  that Story or its Epic, under "Design done, nothing implements it" in the PM's list (`findDesignWithoutDev`, shared
  with the `/tai-audit` `design-without-dev` check); a Story that is itself Done or Canceled is not listed, and a
  design subtask with a `No Dev needed: <reason>` comment (a decision-only ADR) is dismissed.

**Why not Confluence's native inline-comment resolve checkmark:** considered and
rejected as the signal for any of the above, for two concrete reasons — (1) the
Atlassian MCP server exposes no tool to set/toggle a thread's resolved state, only to
add/read comments, so TAI couldn't drive it even if it wanted to; (2) even reading it
wouldn't be reliable — a human may click resolve purely to declutter their view, not as
a substantive signal. The marker-text convention doesn't depend on either concern.

**Freshness, not cached memory:** since comments are human-**deletable** in both
systems, marker-scanning is always a **fresh re-scan**, never a cached "I already saw an
`Approved:` comment" memory. If a previously-satisfying marker comment is later deleted,
the gate/question reverts to unsatisfied. (An edit to an approved *page* is different: it
is shown, and reopens nothing — §4, the Confluence bullet.)

---

## 4. Established Design Decisions

These are settled. Change them deliberately and update this file if you do.

- **Language/runtime:** TypeScript on Node.js 20+. ESM (`"type": "module"`, `NodeNext`
  module resolution). Rationale: Claude Code and the Atlassian MCP ecosystem are TS-first;
  static interfaces make the storage-plugin contract compiler-enforced. Python may be used
  for isolated utility scripts invoked as subprocesses, as needed — not as the core.
- **Repo layout:** single repo, segmented by folders (core, storage adapters, personas,
  workflows, commands).
- **Personas:** configurable default set; built-ins disableable but not deletable;
  extensions add to (never fully override) built-ins; extensions shared via Confluence.
- **Persona responsibilities are configurable:** which issue types each can create, work
  on, complete. **What is enforced and what is noted:** `workOn` is checked when `/tai-work` loads
  a persona, and `gitHost` grants when a PR is created or merged. `create` and `complete` are not
  enforced by the issue commands: when a command names the acting persona (`--as`) and that persona
  has no grant for the type it created or moved to Done, the CLI prints a note and the command still
  goes ahead. There are no per-field `update` grants.
- **A human signs off work.** There is no autocompletion (§3.4).
- **A persona can never approve its own work.** In a *team* setting this is the norm and is
  ultimately enforced by the business/process — for now our code does not hard-lock it,
  because a **solo developer legitimately reviews their own work.** (Revisit if we add
  org-level enforcement.) **The rule is about the same human, not the persona role** (§8
  item 3): workflow routing already sends a persona's output to a different persona role
  for review, so self-approval can only happen when one human fills both roles (the
  solo-dev case named above; on GitHub, which refuses an author's own approval, that case is
  the opt-in recorded self-review in §6). **What review separation means in practice:** the reviewer is a human — one on the "PR Reviewers" roster for a
  PR (the roster gates `git-pr review`, `comment-findings` and the other review actions; a plain `git-pr comment` does not need it, so an unattended Developer run can post its decisions on a PR), the human closing a `DesignReview` for a design. The AI prepares the findings or
  review notes and the human decides. A fresh context is preferred for preparing them, not
  the session that wrote the work under review.
- **Checkpoints are enforced in Team AI's plugin layer,** not via native Jira validators
  (see §3.3).
- **A Jira-rejected transition is an unplanned checkpoint, not a normal failure.** Team AI
  always attempts the real Jira transition after its own checks pass; if Jira itself
  rejects it, work stops, the reason is journaled, and it escalates directly to a
  human — this case skips the single-retry pattern used for review failures, and is
  enforced once in the storage plugin's `transition` operation rather than per-persona
  (§3.3).
- **Learning from Jira rejections is deferred, not v1.** The core escalation behavior
  (attempt → reject → unplanned checkpoint → human, no retry) is required now. Closing the
  loop so a discovered constraint isn't rediscovered every time — proactive metadata
  checks, a proposed/confirmed constraint cache, human promotion — is an explicit
  follow-on refinement. What promotion changes (persona extension, workflow adjustment, or
  something else) is intentionally undecided until that refinement is scheduled (§3.3,
  §8.15).
- **Branching:** adopt GSD's configurable strategies (`none` / `phase` / `milestone`
  equivalents) plus git worktrees for parallel isolation. The standard **work unit is a
  Jira Story or Bug**; branch names are based on the **parent issue** (e.g.
  `PROJ-123-short-desc`), not on subtasks. Subtasks accumulate onto the parent's branch.
- **Failed-checkpoint retry:** an AI persona may retry a fix once; if it fails again, a
  human must get involved. Context passed back and forth (e.g. reviewer → developer) is
  recorded as **Jira comments.** Comment placement follows a "who needs to know?" rule:
  if only the subtask's owner needs it, comment on the subtask; if multiple parties need
  it, comment on the parent. **Routing a failed checkpoint is not a judgment call** (§8 item
  5): the destination is fixed by the workflow's documented loop-backs (`workflows/story.md`,
  `workflows/bug.md`) and retry-versus-escalate by the single-retry rule above. A human-gated
  step (UAT, EpicReview, DesignReview) has no AI retry: every round ends with the human.
- **Multi-repo:** a Story/Bug can touch **multiple repos**; a **subtask targets exactly one
  repo.** Each repo touched gets its own PR → review and test → merge chain under the Story
  (§5.4). The affected repo is tracked in Jira's **native Component** field, not a custom
  field. **It is derived, with a manual fallback:** a commit message beginning with the
  Jira issue key (§6) is used to look up the touched repo and auto-populate Component; a
  human or persona can still set/correct it manually before any commit exists yet (e.g. at
  subtask creation, or if the automation can't resolve it).
- **Confluence:** one Confluence space per Jira project. The space key is **configured, not
  derived** — it is **not** safe to assume it equals the Jira project key.
  Confluence derives a space key from the space *name* at creation and may shorten or
  disambiguate it, and a human can rename it afterwards (TAI's own space is keyed `TA`, not
  `TAI`). **`projectKey` and `spaceKey` are separate config values**, and the storage backend
  takes both; code that computes one from the other is wrong.
  Pages link to the Jira item that **needs that page as input.** Pages tie to the
  **parent** issue (Story or Epic — whichever the content is actually scoped to; e.g. an
  Epic-level decomposition proposal ties to the Epic itself, while a Kickoff's PRD/UX
  flows/WBS tie to the Kickoff **Story** beneath that Epic), **never to subtasks.**
  Jira↔Confluence linking is the source of truth; we keep a local filesystem cache of
  those links, refreshed as needed. A doc needed by more than one ticket is **linked via
  `RelatesTo`** to the additional ticket (same bar as any other `RelatesTo` link,
  `workflows/dependencies.md`) rather than duplicated or moved to a shared ancestor.
  - **Granularity:** one page per persona-output instance (one ADR, one PRD, one
    test-plan, …) — matches the granularity already implicit in every persona's
    `confluenceOutputs` list. The UX Designer's wireframe/wireframe-index split (one page
    per screen + an index) is the one documented exception, since a single UX flow can
    span many distinct screens — not a new general default.
  - **Folder structure:** organized **by doc-type** within the project's space, not by ticket
    hierarchy, and enforced in code (`src/core/storage/doc-folders.ts`). One table maps every
    persona output type to its folder: Requirements, Work Breakdowns and Refinement, UX Designs,
    Architecture Decisions, Schema Notes and Migration Plans, Test Plans, Implementation Notes,
    and Runbooks and Infra. `page create` takes `type=<output-type>`, which finds or creates the
    folder at the space root and files the page under it; an explicit `parent=` overrides it, and a
    create with neither is refused, so a page never lands at the space root by accident.
    `project-home` is the one type that is not filed (the space's own Overview page).
    `page file <PAGE-ID> type=<output-type>` files an existing loose page, and `/tai-audit`'s
    `loose-pages` check lists the pages left at the top of the space (`page loose <SPACE-KEY>`; on
    Confluence, the children of the space home page, which a page created with no parent lands under).
  - **Naming convention:** page titles are structured —
    `<JIRA-KEY> — <Doc Type>: <short description>` (e.g. `PROJ-123 — ADR: Async job
    queue`). Unlike a Jira issue (whose native issue-type icon already distinguishes it
    in every view), a Confluence page has no equivalent type-icon affordance in its page
    tree or search results — the key and doc type need to be visible in the title itself
    for a human scanning a page list to know what's what.
  - **Config-type content:** the Persona Roster (§5.6) and persona extensions
    (§3.1) aren't tied to any single ticket, so the `<JIRA-KEY> — <Doc Type>: …` naming
    convention above doesn't apply to them — there's no ticket key to put in the title. They
    get their own top-level **`Config`** folder in the project's space (sibling to the
    doc-type folders above), with plain descriptive titles (`Persona Roster`, and future
    persona-extension pages named after the persona).
  - **Edits to an already-approved doc are shown, not blocked:** an `Approved:` sign-off
    says something about the page as it was when it was approved. When a page linked to a
    Done Kickoff Story is edited after that Kickoff's latest `Approved:` comment, `/tai-ready`
    and `/tai-groom` list it in an information section (while the Kickoff's Epic is open).
    **Nothing reopens** and no re-approval is required; the human decides whether the change
    matters (`commands/edited-after-approval.ts`).
- **Human-gated steps are conventions, made visible.** The CLI and the human share one
  Jira/Bitbucket identity, so TAI cannot prove who performed an action. A human-only step (a UAT, EpicReview or
  DesignReview sign-off, a Kickoff `Approved:` comment, a PR approval, closing an Epic) is therefore a
  convention the **user is accountable for**: a persona performs one only when the human says so in their own
  message. TAI makes the difference visible instead of pretending to enforce it — every comment the CLI posts
  ends with a stamp line, `Posted via the TAI CLI as <Name> (<persona id>).` (or `Posted via the TAI CLI.` when
  the command named no persona), and a sign-off made through the CLI leaves a stamped `Sign-off:`
  comment (`storage/stamp.ts`). A comment or sign-off with no stamp was made directly, in the Jira or Bitbucket
  UI. The stamp says only what the CLI knows: it cannot tell an AI session from a human typing the command.
  The difference is shown, never enforced (`storage/sign-off-provenance.ts`): the `/tai-work` briefing says on a
  Kickoff, UAT, EpicReview, DesignReview or Epic whether it was signed off through the TAI CLI, directly, or not
  yet (a Kickoff lists each `Approved:` comment, and counts as direct unless every one is stamped); `/tai-ready`
  and `/tai-groom` add it to an open row only once something is signed off. They list open work and read no
  extra tickets, so a sign-off already closed to Done appears in the briefing of its own ticket, not in those
  lists. PR approvals are not shown: that would be a git-host read per PR.
- **Writing Jira descriptions and comments.** A ticket description and a comment body are
  both sent as Jira wiki markup, not markdown: a blank line makes a paragraph and `* item` a bullet. They are
  read by people, so write them for reading: a short opening paragraph that says what the ticket is for, a
  blank line between paragraphs, and bullets when there are several items — scope, steps, acceptance points,
  things checked. Never one dense paragraph. On a comment, the stamp goes on its own last line and is added by
  the CLI, never typed. The CLI backs this with a note, not a refusal: after `issue create`, `issue update` or
  `issue comment` or `issue comment-edit` writes text with an unbroken paragraph of more than 500 characters, it says so and names the
  command that rewrites it. Every persona doc carries a one-line pointer here. **Acceptance criteria** in a
  Story, Bug or Spike description are numbered lines, `AC-1`, `AC-2`, …, so a reader and the grooming check can
  find and refer to each one; `verify <STORY-KEY>` (§3.9) checks the finished work against them.
- **Naming a ticket, page or PR to the human.** A person cannot open a bare id ("Confluence page 68747265"). Anything a
  persona or command names for the human is given as its title or key with its URL, written as a markdown link. A PR
  already prints its URL. `issue get`, `issue create`, `issue update`, `issue transition`, `issue assign`, `page create`,
  `page update`, `page get`, `page file` and `page link` print the issue's and the page's URL when the backend has one (the Jira and Confluence
  backend builds `<site>/browse/<KEY>` and `<site>/wiki/spaces/<SPACE>/pages/<ID>`; the filesystem backend has no web
  page and prints none). Other command output (the briefing, the ready lists, the work list) still prints keys and ids
  alone; a persona turns those into links when it names them to the human. When no URL is known, the key or title is
  given, not an id alone. Every persona doc carries a one-line pointer here.
- **Writing Confluence page content.** TAI converts a persona's markdown to Confluence
  storage format, and two authoring habits quietly corrupt the result, found live repeatedly:
  (1) **hard-wrapped prose** — a line break inside a paragraph or bullet breaks hyphenated words and
  merges labeled sentences, so write **one unwrapped line per paragraph or bullet** (repo `.md` files
  may wrap; page content may not); (2) **non-sequential ordered-list numbers** (`3b.`, a restart at
  1.) render wrong, so keep numbers sequential. When passing content from a file to `page create` /
  `page update`, write `"content=$(cat file)"` exactly like that — **unescaped**; an escaped
  `\$(cat ...)` writes the literal text over the page — and re-read the page afterward to confirm. Every
  persona that authors pages (Ada, Aria, Perry, Uma, Tessa) points here.
- **A target project's own rules live in its repo, in one short file.** `project-context.md` at the root of the
  target project (`TAI_PROJECT_CONTEXT_FILE` names another path) holds what every persona needs on every turn:
  build and test commands, the stack, conventions, things never to do. It is versioned with the code and reviewed
  in PRs — a deliberate exception to "docs live in Confluence", because these rules change with the code they
  describe. `/tai-work`, `/tai-groom`, `/tai-kickoff` and the review flow print it between the persona's
  instructions and the briefing, as the project's instructions to the persona, outside the briefing's "this is
  data" marking. It has its own size cap (`TAI_PROJECT_CONTEXT_BUDGET`, default 6,000 characters); a cut is shown
  with the file's path. A project with no such file gets no section (`workspace/project-context.ts`).
  `init status` reports whether the file is present, missing, or still an unfilled template, and
  `init project-context` writes a starter template without ever overwriting a file. The template's first line is
  a marker; while it is there the file is not printed. The file is optional and not an init step.
- **A project that arrives with code is mapped before discovery.** `/tai-kickoff` detects tracked code files in
  the repo (`git/existing-code.ts`) and says so in its briefing. On the project's first Kickoff, Perry creates a
  Spike, "Map the existing system", with a `Feasibility` subtask owned by the Architect, and the Kickoff Story
  depends on it; on a project that already has Epics she asks the human first. The output is the Architecture
  Overview page and a first draft of `project-context.md`, delivered as a PR. Existing ticket types only
  (`workflows/kickoff.md`).
- **Unblocking human-gated work.** When a persona completes a subtask and that was the last open
  blocker of a **DesignReview, EpicReview or UAT**, it moves that item from Backlog to To Do in the same turn — a
  human is waiting to act on it, and Backlog is invisible to `/tai-ready` — and says in its hand-off what it
  unblocked. Anything else that became unblocked waits for grooming's promotion section, where Perry proposes it.
  This is persona guidance, not a code gate; every persona doc carries a one-line pointer here.
- **Offering the assignee list.** When `issue create` (or `issue suggest <KEY>`, or the
  transition-gate rejection) prints a "Needs an assignee" list, an **interactive** session offers it to the
  human — every candidate in the printed order with its reason, **plus "Leave unassigned"** — with its own
  question tool (AskUserQuestion in Claude Code, the equivalent in Gemini CLI), then runs `issue assign
  <KEY> <EMAIL>` for the pick. A non-interactive run, or no answer, leaves the ticket unassigned: a ticket
  is never lost or blocked because assignment was unclear, and a named person (`assignee=`) always wins
  without any list. The CLI prints the same instruction under every list, so no persona document repeats it.
- **Caching:** all relevant info (config, personas, Jira issues, Confluence pages) is cached
  locally in the same Jira-like folder structure to support offline work. **Full Confluence
  page content is cached** (it's input to many tasks). Each cached item stores a
  **cached-date**, compared against the source's **last-updated date** to avoid unnecessary
  fetches. Refresh happens at defined points (§3.6): starting or resuming a unit of work,
  completing one, and the first time an item is used in a session. **Before saving a locally-edited Confluence page or Jira item, always
  fetch first and warn with a diff** so the user can resolve conflicts (no silent
  overwrite).
- **Issue types:** Epics do **not** hold subtasks directly. Hierarchy is
  **Epic → Story/Bug → Subtask.** Story-level tickets have **distinct types** — Kickoff,
  Story, Bug, Spike (§5.1) — so a human scanning the backlog can tell the kind of work at a
  glance. New types can be introduced as needed.
- **Subtasks are typed too, not generic.** Type is what routes a subtask to a persona
  (e.g. `Dev` → Developer, `Database` → DBA). Like Story types, this is an open, extensible
  taxonomy — see §5.2 for the current set.
- **Decomposition is recursive, not one-shot.** The Analyst (or another persona) can be
  invoked at Project scope to propose Epics, then invoked again scoped to each Epic to
  propose Stories — the same operation applied at progressively narrower scope (§3.7).
- **Refinement subtasks** let a Story get more detail before implementation subtasks are
  created under it, via a subtask routed to the Analyst, Architect or DBA rather than to
  `Dev`. Their output is documentation and decisions, not code, and does not itself spawn
  implementation work — that remains a separate decision, the human's or Perry's in grooming
  (§3.7).
- **Persona outputs and processes must generalize to unknown future target projects, not
  stay TAI-specific.** TAI exists to manage *other* projects, not just
  itself (§1) — when scoping a new persona output type or capability (a new Confluence doc
  type, a new subtask type, a new checkpoint), the design question is "does this work for
  whatever project TAI is pointed at," not just "does this work for TAI's own single-repo
  TypeScript shape." A concrete first-pass mapping onto TAI's own project is fine, but the
  underlying *process* — which parts of a candidate structure apply, how to reframe or mark
  N/A the parts that don't for a given project's actual shape — must be captured as
  reusable persona guidance, not left baked into a one-off TAI-specific doc. `personas/analyst.md`'s Project Home
  Page and `personas/architect.md`'s Architecture Overview already model this explicitly
  and are the reference examples for future output types.
- **Future-direction/extensibility awareness during elicitation.**
  During Kickoff discovery, decomposition, or refinement, a persona stays alert for scope
  that touches a genuinely costly-to-change-later decision (e.g. a data model or tenancy
  shape that would be expensive to retrofit) and surfaces it as an explicit question —
  "what does this need today, where might it go in 3/6/12 months" — rather than silently
  scoping to only the immediate ask. This is discovery-time *awareness*, not speculative
  building: the answer becomes a scope/requirements fact (a Future Considerations entry in
  PM's PRD, `personas/pm.md`'s Outputs), never an implementation decision — a
  technical direction question (e.g. "should the datastore scale horizontally") still hands
  to the Architect as usual. No fixed checklist of domain areas to probe — which areas are
  worth raising is inferred from context, since a table can't anticipate every project's
  actual shape. Probing costs little; building unrequested flexibility does.
  **This awareness isn't limited to whatever's the explicit topic of the current ask:** when a persona is looking at a
  broader artifact (a schema, a proposed decomposition, an architecture) while working
  the immediate piece of it, it scans adjacent parts of that same artifact it already has
  in view for the same class of costly-to-change-later risk, not just the piece directly
  in front of it — e.g. a DBA designing one table's schema who notices an adjacent table
  in the same design has an analogous extensibility gap raises that too, not just the
  table she was asked about. This is peripheral awareness of what's already visible while
  doing the work, not a mandate to go auditing unrelated parts of the system — same
  right-sizing instinct as the rest of this bullet. When a
  persona is unsure whether something clears the "worth raising" bar, it asks the human
  whether they want to explore future-direction thoughts here at all, rather than deciding
  unilaterally to raise or skip it. The concrete mechanics are in the persona docs:
  `personas/analyst.md` (items 2 to 6) and `personas/architect.md`, whose version differs
  where the work differs — Aria's trigger fires only during Kickoff-early or Story-level
  `ArchitectureDesign`, she asks the human directly, and the answer is recorded twice: as
  grounding context in her ADR, and as a `Requirements` subtask handed to the PM for the
  PRD's Future Considerations entry. `personas/dba.md` does the same for schema forks.

---

## 5. Jira Model

### 5.1 Hierarchy
```
Project            → one per "system" we build (a system may span multiple repos)
  Epic             → a feature set (no subtasks directly attached)
    Story / Bug    → the standard unit of work; typed (Kickoff, Story, Bug, Spike; earlier draft names Research/Implementation folded in)
      Subtask      → leaf work; typed (§5.2), not generic; single-repo
```

### 5.2 Subtask Types & Persona Routing
Subtasks are **typed**, not one generic "Subtask" — the type is what routes work to the
right persona. This taxonomy is **open and extensible**; the table below is the current set.

| Type | Typical persona | Category |
|---|---|---|
| Research | Analyst | Refinement — Kickoff discovery |
| Requirements | PM | Refinement — PRD drafting. Also allowed on a Story: a future-direction question the Architect or DBA hands to the PM, with no precedence edge |
| UxDesign | UX Designer | Refinement — flows/wireframes |
| Investigate | Analyst | Refinement — Story-level (§3.7) |
| Feasibility | Architect | Refinement — quick technical go/no-go |
| ArchitectureDesign | Architect | Refinement — deeper design |
| DesignReview | Architect prepares + a human reviews and closes it | Refinement gate — inherently human-gated (§3.3); gates `ArchitectureDesign` → `Dev` (workflows/story.md) |
| Database | DBA | Implementation input (schema / migration / performance) |
| Infra | DevOps | Implementation input |
| Dev | Developer | Implementation (unit tests folded in) |
| CodeReview | Code Reviewer | **Retired** (TAI-159 ADR, §5.4): review happens on the PR. Kept in the schema only to parse historical tickets |
| IntegrationTest / SystemTest / E2ETest | Tester | Verification |
| UAT | Tester + a human stakeholder | Verification — inherently human-gated (§3.3); gates `Deploy` (workflows/story.md, workflows/bug.md) |
| Triage | Tester | Bug entry point |
| Deploy | DevOps (default, overridable) | Implementation |
| PostDeploy | DevOps (default, overridable) | Implementation follow-up |
| SpikeTask | No fixed owner — assigned at creation | Ad-hoc investigation inside a Story/Bug (not named `Spike`: that would collide with the `Spike` **Story**-level type, and Jira issue-type names must be unique site-wide) |

A type may name a **default owner that is overridable per instance** (`Deploy` / `PostDeploy`). Adding a
brand-new type is always a human schema edit, which a persona may propose (§8.16).

`Investigate` has no review gate of its own; the ordinary per-subtask checkpoint covers it (§8.17).

`DesignReview` and `UAT` are optional gates: `DesignReview` gates `ArchitectureDesign` → `Dev`, and `UAT`
gates `Deploy`. Both are inherently human-gated (§3.3) and **present-when-added**, purely additive to the
precedence graph — see `workflows/story.md` and `workflows/dependencies.md`.

**Which subtask types belong under which story type** is `STORY_SUBTASK_MAP` (`story-schema.ts`). It is not
enforced: `issue create` prints a note when a subtask's type is not listed for its parent's type, or when the
subtask is created directly under an Epic or another subtask, and creates the ticket anyway.

**The light lane.** `/tai-small` is the entry point: the human types it, and the skill drafts the summary and an `AC-1`
line and runs `issue create-small <PROJECT-KEY> story|bug <SUMMARY> description=<TEXT> [parent=<EPIC-KEY>]`. That creates a
Story or Bug together with its `Dev` subtask, assigned as a normal create assigns them (the Story to the Dev subtask's assignee when it has one, since Jira will not move a Story that nobody holds), both in To Do, and prints both
keys. The description must carry an `AC-1` line, so `/tai-verify` and grooming still have criteria. It makes no other
subtask, adds no label and exempts nothing: review and the merge gate apply as to any Story. "Very small" (a change that can be described in two
sentences) is a convention in the persona docs and the skill, not checked in code. A failure after the first ticket exists names what was
created and how to finish or undo it; nothing is created when the type or the description is refused.

Subtask-type-to-persona routing is configurable the same way persona permissions are
(§3.1): a business can add types, change routing, or restrict which types a given persona
handles.

**Subtask↔Jira mapping:** each `SubtaskType` maps to its own **native Jira
sub-task issue type** (a Jira admin provisions one custom sub-task issue type per
`SubtaskType`, the same mechanism already assumed for `StoryType` — Kickoff/Spike aren't
native Jira types either). This is what lets the "no title prefix, the issue-type field
carries the signal" naming convention — already established per Story type in
`workflows/kickoff.md`/`story.md`/`bug.md`/`spike.md` — apply at the subtask level too,
not just the story level.

**No time-box/estimate custom field.** Time-boxed work (`Feasibility`, the ad-hoc
`SpikeTask` subtask) uses Jira's own native Original Estimate/Time Tracking field if a team wants to
track it — no TAI-specific field, consistent with reusing `Priority` rather than inventing
a field for the Bug D5 expedited path.

### 5.3 Statuses & Dependencies
Issues carry statuses and **"blocks / depends-on"** links that determine what is ready to be
picked up and what is blocked. The status lifecycle, for story-level tickets and subtasks
alike, is:

```
Backlog → To Do → In Progress → (In Review) → Done / Canceled
```

Per-type loop-backs are documented in `workflows/story.md` and `workflows/bug.md` (a failed
test tier, a `DesignReview` that asks for changes, UAT rejection routing). Whether a business
ever needs to customize this lifecycle per project, beyond those loop-backs, is still open.

**Ready and blocked are derived, not stored.** They are computed from `SUBTASK_PRECEDENCE`
(`isSubtaskReady()`/`resolveApplicablePrecedence()`, `schema/story-schema.ts`). The same
graph is **enforced when a subtask is started** (`storage/precedence-gate.ts`):
`transition()` refuses the start while a present subtask upstream is open, a test tier or UAT
may start once `Dev` has started, and `force=true` is the human's override, recorded as a
comment on the ticket.

**The statuses are created by hand in Jira.** `Backlog` and `Canceled` are not Jira defaults:
an admin adds each one (Issues → Statuses → Add status) and adds it to the workflow. No API
or MCP tool creates statuses.

**`To Do` and `In Review`.** The names are Jira's own. Jira's default shared workflow carries
`In Review` on every issue type, and it is not worth a separate workflow to withhold it:
TAI's own logic decides which transitions are meaningful for a type (§3.3) and never drives
a non-Kickoff ticket into it. Only the Kickoff workflow uses `In Review`
(`workflows/kickoff.md`).

**`Canceled` — a second terminal state, for work abandoned before completion.** It applies to
every issue type, is reachable from `To Do` or `In Progress`, and is terminal like `Done`.

- **Precedence:** a `Canceled` subtask counts as **satisfied**, the same as `Done` — it
  unblocks its dependents rather than leaving them stuck. "Done" for precedence purposes
  means `Done` or `Canceled`.
- **Status category:** Jira's **`Done`** category. Jira has three categories, and `Canceled`
  is terminal work, not pending work.

**`Backlog` — the status before `To Do`, and where every new ticket lands.** It is a coarser,
earlier question than derived readiness (which is about a subtask waiting on a sibling inside
an active Story): whether the ticket is part of the active pipeline yet at all. A ticket sits
in `Backlog` when it is newly created, has an incomplete spec, is blocked by something outside
the precedence graph (another Story, an external dependency), or has otherwise been judged
not ready. `Backlog` items do not appear on Jira's Kanban board.

- **Lifecycle position:** `To Do` is reached only once a ticket is judged ready. Going from
  `Backlog` straight to `Done` or `Canceled` is valid, for a ticket that turns out to be
  unnecessary.
- **Default landing status:** any newly created ticket lands in `Backlog` — Epic shells,
  Stories/Bugs/Spikes the PM creates, a refinement subtask's output. One exception: a
  persona creating a subtask lands it in `To Do` if its description is fully actionable as
  written, and in `Backlog` otherwise. A created subtask's `Priority` is always written to
  match its parent's. See `workflows/dependencies.md`, "Initial Status & Priority for a
  Created Subtask".
- **Status category:** Jira's **`To Do`** category — pending work that is not yet actionable.
- **The move from `Backlog` to `To Do` is a soft convention, not an enforced gate** (§8 item
  28). "Ready" has no single crisp signal (spec-complete, unblocked and judged-ready are
  three different checks), unlike §5.5's assignment gate, which is enforced because "has a
  human assignee" is a plain yes or no. A human moves the ticket, or Perry proposes the move
  in grooming and applies it after the human confirms (§3.8). Grooming's promotion section lists every Backlog
  ticket with no open blocker and, for a Story, Bug or Spike, **warns** of what is missing — no numbered
  acceptance criteria (`AC-n` lines), a `NEEDS CLARIFICATION` marker in the description (any bare mention of the phrase counts, as in the Kickoff review gate; a ticket that only
  describes the convention wraps it in backticks, which the matcher ignores, and the warning says so), no `Dev` subtask (not
  asked of a Spike), no issue link and no linked page. The warnings are advice for the conversation; nothing
  blocks the move (TAI-472).
- It applies to **every issue type**: a subtask can be created ahead of its own readiness
  just as a story-level ticket can (`workflows/dependencies.md`, "Dynamic Subtask Insertion").

**Epic status — `In Progress` is derived from children; `Done` is always a deliberate human
decision.**

- **`In Progress` is a simple derived signal.** An Epic reads `In Progress` once real build
  work has started under it: a non-Kickoff child (Story, Bug, Spike) reaching `In Progress`
  or `In Review`, written by the shared cascade gate. A child merely in `To Do` does not make
  it `In Progress`; instead, a non-Kickoff Story reaching `To Do` moves a `Backlog` Epic to
  `To Do` (the To Do cascade). **A Kickoff Story never moves its Epic in either direction** —
  an Epic's own Kickoff is refinement, so an Epic in `Backlog` may have its Kickoff running
  (`Backlog` = proposed and being fleshed out, `To Do` = approved to build). It is a
  proposed/approved/building signal, not a percentage-complete rollup.
- **Waiting work is marked, not given a status.** `To Do` means scheduled to start now. Work
  waiting on another ticket carries a `depends-on` link, a later phase a `phase-N` label, and
  work waiting on something external with no ticket carries Jira's **Flag**
  (`Issue.flagged`). A flagged `To Do` ticket is not Ready Work (`/tai-ready` lists it under
  "On hold (flagged)"); unflagging returns it.
- **`Done` is not derived from "all current children are `Done` or `Canceled`".** Epics are
  open-ended thematic groupings (§5.1), and more Stories can always be decomposed under one
  later (§3.7), so "every child so far is finished" does not mean "nothing more is coming".
- **Epic → `Done` is an explicit human judgment:** someone decides no more Stories are
  realistically planned under it and transitions it. A persona (most naturally the PM) may
  propose that an Epic looks complete but never closes it herself (§3.4). It is a single
  judgment, not a two-persona gate like Kickoff's.
- **Not built:** any automated nudge that surfaces Epics as candidates for closing (for
  example, all children finished and no activity in N days).

### 5.4 Checkpoint Chain (canonical example)

**The sequence: verify, then merge.**
```
[Dev opens PR, stays In Progress] --> [review + test tiers, in parallel; UAT] --> [merge, by whoever owns Dev] --> [Deploy] --> [PostDeploy]
```
1. **PR open.** Developer opens the PR from the Story's branch; `Dev` stays In Progress.
2. **Review and the test tiers run in parallel** against that PR. **Test code goes in the same branch and PR**
   as the `Dev` work it tests. Tester marks a tier **Done on a pass**; a tier does not wait for a merge.
3. **UAT, when present, is before merge by default** — the stakeholder accepts what is about to be merged. A
   ticket may place it after the merge instead: the `uat-after-merge` label on the `UAT` subtask records that.
   The merge gate checks it: an open `UAT` without that label blocks the merge.
4. **Merge**, through the merge gate below. **Whoever owns the `Dev` subtask merges, always.** PM and Architect
   merge their own governance PRs; Tester never merges; `Deploy` is not where a PR gets merged.
5. **Deploy ships what is already merged.** It waits on `Dev` being Done, the present test tiers and `UAT`.
6. **A test failure before the merge** sends that tier back to To Do. `Dev` never left In Progress, and the fix
   is more commits on the same PR.
7. **A failure found after the merge is a new linked Bug.** Nothing reopens `Dev`.
8. **Scripts nobody else carries open their own PR.** A Tester's test code, or a DBA's migrations and scripts, are
   committed to the Story's branch; when no open PR carries those commits (the `Dev` PR already merged, or the Story
   has no `Dev` work) the author opens a PR titled with the Story key and then their own subtask's key. It is reviewed
   like any other and merged by the `Dev` owner or PM, never by its author; that subtask stays In Progress until its
   PR merges, and the merge closes it. A `Database` PR skips the merge gate's test-tier and `UAT` checks, because it lands
   before the work they test; approvals and standing change requests still apply. `Dev` may start once `Database` has
   started (the precedence gate), since `Database` stays open until its PR merges. Nothing goes straight to the default
   branch.

**How review, readiness and the merge work (TAI-159 ADR):**
- **Review happens on the real PR, and there is no `CodeReview` subtask.** The git host's own reviewer and
  approval state is the only source of truth for review status, queried live and never mirrored into Jira. A
  Jira subtask needs exactly one assignee (§5.5), and an N-of-M approval policy has no honest single assignee.
  (`CodeReview` stays in the schema to parse historical tickets; it is not created for new work.)
- **`git-pr create` links the PR to the `Dev` subtask** that opened it, with a Jira remote issue link.
- **`git-pr edit <REPO> <PR-ID> [title=<TEXT>] [description=<TEXT>]` changes an open PR's text** on GitHub and Bitbucket;
  approvals, comments, branches and reviewers stay. Permission comes from the In Progress ticket the PR is linked to:
  its persona must be one that may open a PR, and so must the `--as` persona when given, so `--as code-reviewer` is refused
  (without `--as` only the ticket's persona is checked). The build allow rules include it, so an unattended build or fix run can correct a PR's text: any open PR linked to an
  In Progress ticket, not only its own. So can a conflict resolution run. The unattended review and verification runs,
  which only check work, are refused (a guard through `TAI_UNATTENDED_CHECK`, not a lock). A new title keeps the §6 prefix and is copied to the ticket's link to the PR, and a long unbroken description gets the same note ticket text does.
- **`Dev` stays In Progress until its PR merges**, not until the PR opens. `Deploy` ships what is already
  merged, so it waits on `Dev` being Done as well as on the test tiers and UAT.
- **Readiness for review, testing and merging is computed live**, as three `/tai-ready` lists rather than from
  the static precedence graph: `readyToReview` (open PRs where the current human is on the "PR Reviewers"
  roster and has not decided yet, or approved or requested changes before the PR's latest commit: that line is marked
  a re-review and names the new commit, because the host keeps an old decision across new commits; freshness is read
  from the PR's history, as the merge gate reads it), `readyToTest` (In-Progress `Dev` subtasks with an open PR; no approval needed, testing runs alongside
  review) `readyToMerge` (PRs that pass the merge gate and are CI-green) and `waitingToMerge` (open PRs with an approval that the gate still holds, each with the gate's own reasons; show-only, a PR with no approval is in neither).
- **The merge gate.** `git-pr merge` refuses unless all of
  these hold, and `/tai-ready`'s `readyToMerge` applies the same rule (one function, `core/git/merge-gate.ts`):
  1. **The required number of fresh approvals** (`TAI_PR_REQUIRED_APPROVALS`, default 1). An approval counts only
     if it was cast while the PR's head was the commit it has now — compared on the commit, from the host's
     activity feed, since an update can repeat the same commit. An older approval is reported as "approved before
     the latest changes" and not counted. TAI unapproves nothing on anyone's behalf, and the result is the same
     on a host tier that resets approvals and one that does not.
  2. **No request-changes left standing.** It is a reviewer's tool; only its author can withdraw it. Test
     failures do not use it — a failed tier already blocks the merge.
  3. **Every test tier present on the ticket is Done** (or Canceled). A tier that was never created does not
     block, and a test tier's own PR does not wait on itself.
  4. **A `UAT` subtask present on the ticket is Done** (or Canceled), unless it carries the `uat-after-merge`
     label. No `UAT` subtask, no wait.
  5. **A check result on the current commit, when the project has a check command** (`TAI_CHECK_COMMAND`).
     `git-pr check` runs that command on the PR's head commit — from a clean working tree at exactly that
     commit, or it refuses — and records the outcome on the commit as a status naming who ran it and where
     (`git/local-check.ts`, ADR page 55672833). The tree is read again after the command: if it changed
     tracked files or the head moved, nothing is recorded. **Where it runs and what it can see (TAI-854):** the command
     runs in a temporary git worktree of the PR's head commit, not in the clone, and the worktree is removed afterwards. It sees
     the commit's tracked files and a link to the clone's installed `node_modules` (CI installs dependencies too; the link is the clone's own
     folder, so the command can write into it, and the dependencies are the clone's, which may differ from what the PR's lockfile gives CI;
     with no `node_modules` in the clone nothing is linked and a failing check says so), and
     nothing else: not the clone's untracked `.env` or `.tai`, so a test that starts the CLI in a child process cannot pass
     on settings CI does not have. Other ignored files in the clone (a build output, say) are not there either. The command runs without TAI's own settings (no
     `TAI_*` or `BITBUCKET_*` variable, nor `GITHUB_TOKEN` or `GH_TOKEN`, reaches it), so the PR's code does not see TAI's credentials. No `tai-check`
     status on the commit refuses the merge (a CI status does not stand in for it). It is how a
     project with no CI on pull requests gets its suite run before a merge; the result is self-attested. A
     project that sets no check command skips this rule.
  6. **CI** (`ciVerdict` in `core/commands/git-pr.ts`, TAI-714): with the `require-ci` setting on (the default), the commit
     needs at least one CI status (any status that is not TAI's own `tai-check`) and every one must be finished and
     successful. None yet is refused as "No CI run on this commit yet" (a fresh push has none until the host registers its
     run), queued or running CI as "Waiting for CI". With `require-ci` off (CI cannot run on the account) no CI run need exist,
     but a status that is present and failed or still running still blocks. `tai-check`, when present, must be successful
     either way. `git-pr merge`, `/tai-ready` (a PR waiting on CI is listed as waiting with the same sentence; a PR whose CI
     failed stays out of both lists, as before) and the DEV-YOLO finish step all use the one verdict.

  `git-pr merge … force=true` merges past rules 1 to 5 (never rule 6: no CI run, a failed or a running status) and leaves a stamped `Merge-gate override:`
  comment on the PR listing what was not met. It **replaces the old "very minor fix → fix, test, merge"
  judgment rule**: a fix pushed after approval makes that approval stale, so the merge is refused; for a very
  minor fix (a text, comment or title wording change, a rename, or a very minor code change that cannot change what the code does for any input) the one merging uses `force=true` and the override is on
  record (TAI-836, the human's ruling of 2026-12-06): a logic change (anything that changes what the code does for some input) is pushed and re-reviewed, not merged on the stale approval; if you are unsure which it is, treat it as a logic change; force=true never overrides the host's own required-review rule: where the host requires a current approval, push the fix and get a re-review like any other change. The review footer, the merge refusal, the Developer, PM and Architect prompts, the PR skill and `project-context.md` carry the same three phrases, kept in `core/git/force-after-push.ts` and pinned by a test. A merge the host refuses for a missing approving review prints a note saying the host refused it, that `force=true` cannot help, and to get a re-review (TAI-846). For anything else, `force=true` is used only when the human says so. **Who runs the merge (TAI-840, the human's ruling of 2026-12-06):** once the approval is current and every comment is decided, ask the human once whether to merge it, and if they agree, run git-pr merge yourself; if the merge is refused, say why and hand over the command, and never work around the refusal. The question comes after the comments are read and never replaces the merge gate; the two phrases are kept in `core/git/merge-on-agreement.ts`, carried by the Developer, PM and Architect prompts, the PR skill and `project-context.md`, and pinned by a test. Observed on Bitbucket (scratch
  repo PR 12, 2026-10-08): a withdrawn approval or request-changes disappears from the feed, a request-changes
  replaces the same user's approval, and a PR author can request changes on their own PR.
- **`Dev` → Done has two triggers:** `git-pr merge` moves the linked `Dev` subtask to Done in the same call
  that performs the merge; a refresh-based fallback catches a PR merged out of band. Once the host reports the merge done,
  nothing after it turns the command into a bare error: each follow-up step (the Done move, then the override comment) runs on
  its own, and one that fails is reported as "The PR merged; the follow-up step failed: <reason>" with no retry suggested, and the
  command exits 1 so a script can see it. A `git-pr merge` on a PR that is already merged says so, merges nothing, and still
  moves its `Dev` subtask to Done if it is In Progress (TAI-861), with the same report and exit code if that fails. A merged PR's reply can lack its branches (the source branch was closed on merge); the Bitbucket
  mapper then gives empty branch names instead of throwing.
- **A human acting directly on the git host is detected and reflected, never fought** (approve, request
  changes, merge) — picked up at the next refresh, the same stance as §4's rule for edits to an approved page: shown, not fought.

Full detail (approval-threshold handling, the reviewer roster, refresh mechanics): the TAI-159 ADR (Confluence,
TA space, page 28704769). The earlier chains this replaced, including the `CodeReview`-subtask flow
(TAI-34 ADR, page 13860867, marked superseded), are in `CHANGELOG.md`.

**Test-tier subtasks:** a test tier's code normally lands in the `Dev` branch and PR
(item 2 above), and the tiers gate both the merge (the merge gate) and `Deploy`. Tester keeps
`gitHost: createPullRequest` for the case where no open PR carries her test code (item 8). She opens that PR
herself, it is reviewed like any other, and the `Dev` owner or PM merges it — Tester was not granted
`mergePullRequest`, so there is no self-merge path for her. The DBA holds the same grant for her `Database`
scripts, on the same terms.

See TAI-33's ADR for the `GitHost` interface this depends on.

For a **multi-repo** Story: repeat the PR → review and test → merge chain **once per
repo**, each subtask tagged with its repo via the native Jira **Component** field (§4 —
not a custom `repo` field).

**Note:** the as-built Story/Bug graph elaborates this canonical shape with parallel
prerequisites (`ArchitectureDesign` / `Database` / `Infra` → `Dev`), test tiers and `UAT`
between `Dev` and `Deploy`, and a `PostDeploy` follow-up — see
`workflows/dependencies.md` for the full precedence graph.

Story-level work is not always dev-related — Stories may be brainstorm, design, research,
etc., differentiated by their type and their subtasks.

### 5.5 Assignment & Claiming
- Jira **Assignee is a real human.** Our plugin layer (not Jira) enforces "act on tickets
  assigned to you, or claim an unassigned 'ready' ticket first."
- **No unassigned work in progress.** A ticket **must have a human `Assignee`
  before it may leave `To Do`** — for *any* non-terminal onward status (`In Progress`,
  `In Review`). This is a **hard gate, enforced in the storage plugin's `transition`
  operation** (§3.3), alongside the checkpoint checks that already live there — not
  re-implemented per persona.
  - **Why a hard gate and not a nudge:** the entire premise of the framework is that a
    *named human* oversees the AI persona doing the work (§1). Work that is in progress with
    nobody accountable for it is precisely the failure mode Team AI exists to prevent — and
    it is invisible on a board, because an unassigned in-progress ticket looks like
    everything else. Unlike `Canceled`/`Done` (terminal, where an owner no longer matters),
    an in-flight ticket always has someone answerable for it.
  - **Rejection shape:** attempting such a transition fails the same way any other blocked
    transition does — the storage layer returns a `MutationResult` rejection with a reason,
    and the caller surfaces it. It is an ordinary blocked checkpoint, **not** the §3.3
    unplanned-checkpoint/escalation path (nothing surprising happened; the rule is known).
- **Pre-assign at creation when the assignee is unambiguous.** When a ticket's
  `persona` (§5.6) resolves to **exactly one** authorized human in the Persona Roster, TAI
  sets `Assignee` **at creation time** rather than leaving it to be claimed later. Common
  cases: a solo developer (every persona maps to the same one person), or a team with a
  single PM/DBA/etc. When the roster lists **more than one** candidate for that persona,
  TAI does **not blindly guess**, and **does not assign the session's human at creation
  either**: someone logging a ticket for a colleague must not become its owner. The ticket is created
  **unassigned** and the assignment-helper (§5.6) prints the ranked candidates with a reason on every
  line — the session's human pinned first when they are a candidate — and "leave unassigned" is always a
  valid choice. A **named** person (`issue create assignee=`, `issue assign`) always wins with no list.
  At **claim and transition time** there is one shortcut: when a ticket is moved out of `To Do` and
  the **human currently driving the session** is among the candidates, that human is assigned (a ticket
  that predates this rule, or was created by a different session, still gets it) — never a guess beyond
  "the person already here is an authorized candidate," and always overridable via a normal
  `issue assign`.
- Ready, unassigned tickets are **claimable.** People *should* work their own tickets, but
  we deliberately do **not** hard-lock *who* may pick a ticket up — people take time off,
  need help, hand work off. (Distinct from the rule above, which lock*s* that *somebody* is
  assigned, not *which* somebody.) So a branch for some work may already exist in the repo
  from a prior owner.
- **On claiming a ticket where a branch already exists:** prompt the user to either
  **fetch/continue the existing branch** or **create a new one.**

### 5.6 Human Registry & the Two-Axis Owner Model

**Human↔persona registry: TAI's own Persona Roster, not a native Jira construct.**
Jira Cloud's **Free plan cannot create or edit Project Roles at all**, and a Jira-only role mechanism has no
equivalent on the **filesystem backend**, so the registry is a mechanism TAI owns outright (native Project Role
sync is an optional, deferred extra, §8.18):

- TAI maintains its own **Persona Roster**: per project, a mapping of
  `persona id → [authorized humans]`. A human can appear under **multiple** personas
  (small-team/solo flexibility — e.g. one person is both Developer and Code Reviewer,
  consistent with the existing self-review carve-out, brief §4/§8.3).
- **Stored through the storage plugin, like everything else (§3.2):** on the Jira/
  Confluence backend, the roster is a page in the project's Confluence space — same
  "shared, human-editable, cached locally" treatment already established for persona
  extensions (§3.1). On the filesystem backend, it's a plain local file alongside the
  other project config (§7). Either way, editing it is a normal document edit — no Jira
  admin rights, no plan-tier dependency, no provisioning step.
- TAI caches the roster locally like everything else (§7), refreshed at the usual
  refresh points (§3.6).

**Deferred (not v1): native Jira Project Role as an optional sync target.** On a paid
plan (Standard+) where real custom Project Roles exist, TAI could additionally mirror the
Persona Roster into native Project Roles — giving a team native-Jira visibility into
"who's the Architect" without leaving Jira, and optional defense-in-depth (an admin could
hand-configure a validator against it), consistent with §3.3's general stance that native
Jira mechanisms are optional reinforcement, never a dependency. The TAI-owned roster is
authoritative and fully sufficient on its own, on any tier or backend, with or without
this sync. What triggers the sync (automatic plan-tier detection vs. an explicit opt-in
command) and how conflicts between the two are handled is left undesigned until this is
actually scheduled — same posture as §3.3's learning-loop deferral. See open question
§8.18.

**The two-axis owner model.** Every Story-level ticket (Kickoff/Story/Bug/Spike) and every
Subtask carries **two distinct fields**, never conflated:
1. **Native Jira `Assignee`** — the real human doing the work.
2. **A `persona` custom field** (single-select, one `Persona` enum value) — which role
   they're acting in *for this specific ticket*. Defaults to `SUBTASK_OWNER[type]` for
   subtasks (§5.2) or **PM** for story-level tickets (the established default story-owner
   pattern, `workflows/*.md`), and is always overridable, exactly like `Deploy`/
   `PostDeploy`'s existing "default owner, overridable per instance" note. The ad-hoc
   `SpikeTask` subtask has no default and must have it set explicitly at creation, same as
   it has no default human Assignee. The defaults above are applied in code on create;
   for a `SpikeTask` the session asks the human which persona, and a create left persona-less
   still succeeds with a loud warning.

**Why a stored field, not a derived value:** since a human can appear under multiple
personas in the Persona Roster, looking up "which persona is this" purely from roster
membership is ambiguous whenever they're listed under more than one relevant persona. An
explicit, stored `persona`
field removes that ambiguity and is what makes effort/time-tracking roll up correctly by
persona regardless of which human actually did the work (the schema-level rationale
already stated for `SUBTASK_OWNER`).

**Assignment-helper (answers "does TAI help PM assign tickets to humans"):** when a
ticket needs a human `Assignee`, TAI looks up which humans are listed under that ticket's
`persona` field in the **Persona Roster**, **ranks** them (ADR page 50692097) and surfaces the list
with a **reason on every line** to whoever is driving the session. The order is strict tiers, never a
score: **continuity** first (assigned to a sibling under the same Story, to a ticket linked to this one, or
to a ticket under the same Epic; for a Bug, the Dev of the Story it relates to), then **area knowledge** from
ticket data (who was assigned Done tickets with the same Component or labels within the window), then the
**open-ticket count**, then name. The author of the work under review is **demoted** below the rest with a
visible reason, never excluded (solo developers and one-off exceptions still work). Git-history signals
are a later ticket. The list is computed live and never stored. Once a human is picked, **TAI
performs the actual Jira `Assignee`-set call itself**, under the driving human's own
already-authenticated MCP session (§3.2) — no separate manual Jira login/assignment step
is needed. A human can always reassign directly in Jira too; that's an ordinary override,
handled the same "flag on refresh, don't block" way as any other human-made change
(§3.6/§7).

**Permission caching:** TAI does **not** pre-validate or cache what a given human is
*permitted* to do in Jira beyond membership in the Persona Roster above. Consistent
with §3.3's existing pattern: TAI attempts the real Jira call (an assignment, same as a
transition), and if Jira itself rejects it (e.g. missing "Assign Issues" permission), that
rejection is treated as the same kind of unplanned checkpoint already defined for
transitions — no new mechanism needed.

**Review-gate validation, updated:** a `ReviewGate`'s `Approved:` comment (§3.3/`REVIEW_GATES`)
now additionally requires the commenting human to appear in the **Persona Roster** under
the required persona — closes a gap where TAI previously had no way to verify a raw Jira
comment author actually corresponds to "the PM" or "the UX Designer" beyond trusting the
comment's content.

---

## 6. Source Control / Branching Model

- **Git host is pluggable (TAI-33 ADR, §8 item 19).** A sibling
  `GitHostBackend`/`GitHost` interface alongside `StorageBackend` — not folded into it,
  since git hosting is an independent configuration axis (a team can mix Jira+Bitbucket,
  Jira+GitHub, filesystem+GitHub) — reusing the Storage Plugin's *pattern* (branded IDs,
  `MutationResult`/`StorageConnectivityError`, an open `kind` discriminator) without
  reusing its interface. Scoped to PR CRUD, approve/request-changes, merge, and commit
  status — not the full breadth of either host's API. It lives at
  `src/core/git/interface.ts`, with a Bitbucket backend at `src/core/git/bitbucket/` and a GitHub
  backend at `src/core/git/github/` (TAI-583 ADR, page 58753025).
- **`init run` offers a Claude Code allow rule.** After its steps it offers, in a terminal only, on each run until accepted, to add
  a narrow allow rule to the project's `.claude/settings.local.json`, so an auto-mode session does not stall on a
  routine TAI command. It covers the `issue` and `page` commands and the read-only `ready`, `pr-ready`, `work`,
  `verify` and `git-pr review-prep`/`comments`/`render-findings`, each bare and with `--as <name>` and `--as=<name>` for every name spelled out: the built-in ids, their short names, and the project's own personas read from the `Personas` page (the built-ins only, with a note, when the page cannot be read). Never `--as *`, whose `*` would also match `git-pr merge`; it never covers
  `git-pr merge`, `git-pr review`, `init` or anything else, so merges and approvals still reach the human. The
  rules are shown first and written only on a yes; an existing file keeps every other setting and rule, nothing
  is added twice, and a file that is not valid JSON is left alone (`core/commands/claude-allow-rule.ts`). It
  is written through a temporary file and a rename, and is not a recorded init step. The file is personal (the rule names this machine's TAI path), not committed.
- **Short commands for a person in a terminal.** `bin/tai` in the repo is the short form of `npx --prefix <TAI home> tsx <TAI home>/src/hosts/cli.ts`: `tai <command>`, and, linked under those names, `tai-settings` and `tai-do-dev-tasks`. `--project <path>` or `TAI_PROJECT` picks the project (it must hold a `.env` or a `.tai`), otherwise the current directory; it runs from there so the project's `.env` is read. `bin/tai-link [dir]` and `bin/tai-link --remove` add and take off the links, and only a person runs them (`/tai-init` offers them, the README describes them). An AI session keeps the long form. They need bash and a `readlink` that takes `-f`, and say so when it is missing.
- **Settings are a typed `Settings` page, shown and changed with `tai-settings`.** The page sits in the `Config`
  folder and is read through the DocStore like `Personas` and `PR Reviewers`, so both backends behave the same.
  Its table holds per-user values keyed by email; its `Autonomy admins` list names the humans who may change an
  autonomy setting. `core/settings/settings.ts` defines each setting (`dev-yolo`, `review-rounds`, `reviewer`, `require-ci`)
  with a type, default and meaning, and refuses an unknown key or a bad value; a hand-edited bad row is ignored and
  reported. `settings` shows every setting with its value and default, `settings set <key> <value>` changes one, and
  `settings admins add|remove <email>` edits the list (`core/commands/settings.ts`). An autonomy change is refused
  from an acting persona (`--as`), from an AI session (Claude Code, Gemini CLI and Antigravity CLI mark their shells), and from a
  human not on the list; with an empty list a human may add only themselves. The AI-session check is a guard
  against accidental self-escalation, not a defence against a session set on evading it. The `Autonomy admins` list is
  the same: anyone who can edit the Confluence page can edit it by hand, so it gates this command and is not proof of a
  human decision. A save changes only the rows and admin entries TAI understands and keeps every other row and line
  of the page. `do-dev-tasks` reads `dev-yolo` (to choose between its two modes, and with it on, the unattended run below) and `review-rounds` (default 4); `git-pr merge`, `/tai-ready` and the DEV-YOLO finish step read `require-ci` (default on, per person like every setting, so a teammate with no row still gets the default, an autonomy setting: Autonomy admins only, in a plain terminal, the `dev-yolo` guard); a settings page that cannot be read counts as on. A change to an autonomy setting through
  `settings set` also records, in `.tai/autonomy-attestations.json` on that machine (`core/settings/attestation.ts`), that this
  person set it, even when the page already held the value. The unattended Dev run (Epic TAI-625) does not treat the page
  alone as proof that a person turned autonomy on: `core/commands/yolo-checks.ts` stops a ticket unless DEV-YOLO is on for
  the person, the person is on the `Autonomy admins` list, this machine holds that record, and the ticket's Story has no
  open `Database`, `UAT` or test-tier subtask (a cancelled one is ignored; a `Database` subtask stops it in any other state).
  Each reason is a sentence for the hand-off.
- **"Do all dev tasks" works the current user's Dev subtasks, one headless run each (`do-dev-tasks`, `/tai-do-dev-tasks`).**
  `core/commands/do-dev-tasks.ts` finds the current user's In Progress and To Do `Dev` subtasks on Stories and Bugs,
  most urgent first. It skips, and says why, a To Do one that precedence still holds and any whose Story or itself has an
  open `DependsOn` blocker. For each, `core/commands/headless-claude.ts` starts a fresh `claude -p` run with the steps
  spelled out in its prompt; the run builds the change with its tests, opens the PR, records the check and leaves a
  `Handoff:` comment, and does not review, approve, merge or close. Before each ticket the working tree must be clean and
  is returned to the default branch (`dev-tasks-git.ts`). The rules a run needs refuse a force in any spelling for `git push`, `branch`, `checkout`, `switch`, `rm` and `mv`, including the abbreviations git accepts (`--f`, `--fo`, `--for`, `--forc`); not covered: the same abbreviation of the other long options denied (`--delete`, `--mirror`, `--prune`, `--discard-changes`, so `git push --dele` is not refused), and a bundle of short flags with the `f` after another letter (`-qrf`); the full `--follow-tags` is allowed. The list is worked out again after every ticket, so a ticket that one of ours unblocks (its blocker finished during the run) is picked up and not dropped for having been blocked at the start; each ticket is attempted once per run, and one still held back at the end is reported with what it waits on, naming any of those that this run worked on. Afterwards the open PR for the ticket is looked up on the git
  host (its title carries the Dev key) and whether its commit has a check result; a run that leaves no PR fails the
  ticket. A failure posts a `Handoff:` comment on that ticket and the others go on. The command ends with what was done (a ticket DEV-YOLO ran to the end included),
  what failed, what was skipped and what waits for a person (a ticket DEV-YOLO stopped included, with its reason: for a build run that ended without a PR, three short lines — what stopped, the cause as far as it is known, with a refused command named, and the next step — and the end of the agent's own output after them in the hand-off, never joined into them). A Story that is still not In Progress after its ticket ran is listed on its own line, with why. `dryrun=true` lists and runs nothing. A Dev ticket with Jira's Flag set (an impediment: it waits on something) is listed under Skipped as flagged and no run starts for it, DEV-YOLO included, until the flag is cleared. **Two Dev subtasks on one Story share the Story's branch and PR (TAI-650).** A PR title names one Dev key, so after a ticket's run the PR is looked for by the ticket's own key first and then by its Story's key; a second Dev subtask whose work landed in the Story's open PR has that PR, and is not failed as "no open PR". A hit by the Story key shows only that a PR exists for the Story, not that this ticket's work is in it, so the head of that PR is read before the build and the run counts as done only if the head moved during it (TAI-828); otherwise it is stopped as "no work landed on the Story's open PR: its head did not move", and DEV-YOLO goes no further (no review, no merge). A PR found by the Dev key is not held to this. The head check is a proxy: a push by someone else to the PR during the run makes an unrelated run count, a Story-key PR that first appears during the run counts without a comparison, and a moved head shows that something was pushed, not that this ticket's work is in it. `findOpenPullRequest` and the DEV-YOLO PR location share one lookup (`findTicketPullRequest`), so the Dev-then-Story order lives in one place. The check before a run is unchanged (a ticket whose own key names an open PR is not built again). `only=<DEV-KEY>` narrows the run to that one ticket and nothing else: every other ticket is listed under Skipped as "not selected", and the ticket must still be eligible, or the run is refused before anything starts, saying why (not found, not a Dev subtask, not assigned to the person, not To Do or In Progress, flagged in Jira, held by precedence or a blocker, or an open PR already); `only=` combines with `dryrun=` and `yolo=`, and after `rules` it is accepted and changes nothing. **A usage limit pauses the batch, it does not fail a ticket.** When a run ends on the account's usage limit, the ticket is `paused`: it gets a neutral `Handoff:` note and no failure hand-off, nothing further is started, and the report has a Paused section naming the ticket, the step it was in, the reset time when the message gave one, and what the run had already done. The limit is read from the end of the run's output whatever its exit code, from a line that starts with the message and then ends or continues only with a separator, a "resets" clause or the prose form (a rate-limit throttle and a summary line that talks about a limit are not one); a clock-time reset is read in the zone the message names. `wait=<hours>` (above 0, up to 168, else refused) sleeps until the reset when it is within that many hours, then takes a fresh look and carries on, at most three waits in a run; without it, or for a reset further off (a weekly limit), the run stops. A ticket paused in its build run is worked first in the next run and continues on its own Story branch with its uncommitted work kept; the dirty-tree stop is lifted only for a ticket whose own newest `Handoff:` is the pause note and only while the checkout still stands where the note recorded (branch and commit), and the build prompt tells the run not to open a second PR. A Story-key PR the run never moved is not this ticket's PR, so a pause with only that open is still a continuable one (TAI-830). A pause once the PR is open is not continued by a later run, since a ticket with an open PR is left to a person: the note and the report say so, `wait=` carries on with the other tickets, and the ticket stays in the report as paused. What a limit hit looks like is built from documented and reported behaviour, not captured from a real hit (TAI-743). The pause note is trusted by its text, not its author: anyone who can comment on the ticket could post one, which only lifts the dirty-tree stop for that ticket's own Story branch and discards nothing. `yolo=true` or `yolo=false` sets DEV-YOLO for that run only and never writes the setting: `yolo=true` passes the checks the setting does (a person on the Autonomy admins list, in a plain terminal and not an AI session, not acting as a persona; it is refused otherwise, naming the check) and leaves a `dev-yolo-once` attestation as an audit record (nothing requires it; the setting's own record is not asked for on a one-run override), and the unattended stop checks (no open Database, UAT or test-tier subtask, the reviewer account) still apply; `yolo=false` needs no check. The report says when DEV-YOLO is on or off for this run only, and `do-dev-tasks rules yolo=true|false` prints that set. Before the first run, `core/commands/build-allow-rules.ts` checks the project's and the user's Claude Code settings against the narrow rule set a build needs (the TAI commands for the ticket, the PR and the check, the git add/commit/rm/mv/push commands (a forced `git rm -f` or `git mv -f` is refused), `git rebase origin/*` and `git merge origin/*` with the two `--abort` forms (a rebase that is interactive or has `--onto`, `--root` or `--exec` is refused), the project's `TAI_CHECK_COMMAND`, each command of a compound one on its own, split outside quotes) and says plainly, without blocking, what is not covered, what nothing refuses (a force push, a `--delete`, `--mirror` or `--prune` push, a push with `-uf`, a branch force or `-M`, a push to `main` or `master`, a branch delete, a forced or resetting checkout or switch, a checkout that discards the working tree, and `git-pr merge`, `git-pr review` and `init` bare and after `--as` and `--as=` with every persona name spelled out, never a wildcard, since a `*` spans spaces and would refuse a build's own command that merely mentions the word; a coverage check reads the older `Bash(cmd:*)` prefix form too, counts a rule as covering only when it matches every command the required one stands for, and counts a required command as missing when a deny rule of the person's own refuses it) and when `TAI_CHECK_COMMAND` is not set, and names any command the project's rules file gives for its test, lint or type-check bullets (`- Offline test suite: `cmd``) under its commands heading that `TAI_CHECK_COMMAND` does not allow. `do-dev-tasks rules` prints the set for the person to add to their own `.claude/settings.local.json`; TAI never writes it. With `dev-yolo` on, the set (and the warning) is the larger one for the whole unattended flow: it also allows the reviewer, fix and verify commands (`git-pr review-prep`, `render-findings`, `comment-findings`, `comment`, `review`, `verify`, `--as tester issue`) and does not deny `git-pr review`, which the reviewer run needs to record its decision; `git-pr merge` and `init` stay denied, since TAI merges in process. A checkout that discards a file's changes is refused after any commit before the `--` and for `.` and `./...`. With the `dev-yolo`
  setting on, each ticket is first checked (`yoloStopReasons` plus an automated reviewer account that is set up and listed on
  `PR Reviewers` with the `automated` marker, different from the person's own); a ticket that fails a check gets a `Handoff:`
  and nothing is prepared or built. Then `core/commands/dev-yolo.ts` runs it: the build run, then up to `review-rounds`
  rounds of a fresh Claude run as the Code Reviewer (started with the project's reviewer token, `TAI_REVIEWER_GITHUB_TOKEN` on GitHub or `TAI_REVIEWER_BITBUCKET_TOKEN` on Bitbucket, and `TAI_REVIEWER_EMAIL`, so it posts
  from its own git host account, while its tracker and page reads stay on the person's own Jira email and token; `TAI_REVIEWER_EMAIL` names its row on `PR Reviewers`, and on Bitbucket it is also the email the token signs in with, so the run and the gate use the pair together; on GitHub the row must carry the account's GitHub login, and on Bitbucket there is no login to carry; it posts its findings and casts its own decision, and a decision it cast on that commit in an earlier run does not count: the run must add one; the gate asks the git host whose token that is and refuses the person's own account, and on GitHub also one the page lists differently, and only that account's decisions count, while a request for changes from anyone is a stop) and a Developer run that decides every Suggestion
  and Nitpick and posts one line per finding on the PR. While a review round is left to re-review a push, a finding that is right is fixed, and a new ticket is only for work that does not belong in this change; a comment why not needs a reason, such as the reviewer being wrong. In the last round a push would get no fresh review, so the run changes no code and decides each finding as a new ticket or a reason. The prompt names the one push form that is allowed (`git push origin <branch>`), and after a fix run the run asks the checkout for commits on the PR's branch that the git host lacks: if there are any (a refused push is the usual cause), the ticket stops as waiting for a person, with the commits and the fix run's last words in the `Handoff:`, and nothing is merged over a fix that did not land. The build prompt names the same push form (no flag such as `-q`, no redirect), and a build that ends with no PR while its branch has commits the git host lacks stops with those commits and the push to run in the `Handoff:`, not "cause not known". Any finding
  above Suggestion, a request for changes, no approval on the PR's current commit, an approval whose findings do not lean `approve` (the unattended reviewer sets its `leaning` by the same bar, `requestChanges` on a critical finding and `approve` otherwise, never `neither`); the reviewer is also given the Story's numbered acceptance criteria as data, and a criterion the change does not meet is a critical finding, so the run stops for a person (a Story with no criteria, or whose criteria cannot be read, reviews as before and the review says so), a failed run, or the last round ending
  in a push with no fresh review stops that ticket with a `Handoff:` for a person and the batch goes on. The findings must name the PR's current commit, and the PR must not move during the review. `git-pr review` and `git-pr comment-findings` refuse a PR that is merged or closed (as `review-prep` does), so a reviewer run that outlives the merge posts no second review or approval. A fix run is also checked from the git host, not from what it says: when it was given findings to decide and the PR holds no new decisions comment from the run's own account afterwards (the account that built the PR, not the reviewer's), the ticket stops as waiting for a person with a `Handoff:` saying the decisions were not posted, and nothing is merged; a decisions comment is one with a line naming each finding by its title, so another comment from the account does not stand in, and one that was posted lets the run carry on. A fix that pushed
  needs a fresh review; one that pushed nothing keeps the approval. An approved PR is then merged by `core/commands/dev-yolo-finish.ts`: only through the same gate as `git-pr merge`
  (the CI verdict above, the gate met, a check result present when a check command is set, and the approval on the current commit
  the automated reviewer's own), on the commit the gate checked, never with force. A PR that changes anything under `containers/`, or whose changed files cannot be listed, is never merged by the run: it stops with a `Handoff:` for a person (TAI-871). With `require-ci` on, once the gate's other rules are met (a ticket the gate refuses, or one with no check result when a check command is set, stops at once, without the wait), it waits up to five minutes (polling every 15 seconds) for CI to appear and finish, then stops with a hand-off saying "CI has not started" or "CI did not finish" and the wait; after any wait it reads the PR and the gate again (a PR closed, moved to a new commit, or no longer meeting the gate stops the ticket) before merging; a CI status that already failed stops at once. A merge the host refuses because the PR conflicts with the default branch is not a stop when a review round is left: a Developer run merges the default branch into the PR's branch (a merge commit, never a rebase or a force push), resolves the conflicts that are mechanical (both sides kept, a number that must stay unique renumbered), runs the checks, pushes and posts a `Conflict resolution:` comment saying how each file was resolved; a conflict in the logic of the same lines on both sides makes the run abort the merge and push nothing. The push is a new commit, so it goes back to the review loop for a fresh review (the reviewer is told to check the resolution against that comment and to make one that dropped behaviour a finding), and the merge goes through the gate as before; a conflict found in the last round, or one the run cannot resolve, stops with a `Handoff:` naming the files. The working tree must be clean before the merge, so a dirty one stops the ticket while the PR is still open. A PR comment records that the approval was
  automated, by which account and on which commit. The linked ticket goes to Done as `git-pr merge` does, the checkout is
  brought to the updated default branch, and a fresh Tester run verifies the Story or Bug against its criteria. A verification run that did not finish, or finished and left no verdict comment, stops with a hand-off that says what happened, the cause as far as it is known (a refused command is named when the end of the output reads as a refusal), and the end of the run's own output, as a build run's hand-off does (TAI-858). The Story or Bug is closed only when
  that run posts a `Verified:` comment as its first line, stamped as the Tester and new during the run, with no `Not verified:` among the new ones, and no other subtask of the Story still open, and the Story or Bug does not carry the `human-close` label (TAI-808, matched without regard to case, and written up in `workflows/story.md` for the person writing the ticket: a per-ticket opt-out, for a ticket whose criteria are subjective, whose change touches a config or default, or that the person wants to see; it is merged and verified as usual, then left open with a `Handoff:` saying `verified, close it yourself` and naming the ticket; a label and not a setting, so it is chosen where the ticket is and travels with it); a close the run does make is said on the ticket in one comment, naming the unattended DEV-YOLO run, the `Verified:` comment it rested on and the merged PR (a comment that cannot be posted is a note on the outcome and does not undo the close); `Not verified:`, no verdict or any refusal leaves it
  open with a `Handoff:` that says whether the PR had merged: before the merge it is on the Dev ticket, after the merge (when the Dev ticket is Done) on the Story or Bug that stays open. The reviewer's token is in the environment of the reviewer run only (`runEnv` removes it from every other run, which have a shell and read text that may try to instruct them). The runs are told
  never to force and never to edit `.tai/` (the reviewer may write its one findings file); the checks run before the build, and the record is not read again. `TAI_DEV_RUN_TIMEOUT_MIN` (default 45; a value that is not a positive number is refused) stops a run that hangs, with the whole process group stopped and then killed after a short grace, and the result returned from the timeout even if a child holds the pipes open. The PR is found by the Dev key opening one of the first two slots of its title (`TAI-<STORY> - TAI-<SUBTASK> - …`), the open PRs are listed once per look, and a ticket whose PR is already open is skipped, so the command is safe to run twice (this includes a PR a reviewer sent back for changes: rework is not picked up by this command yet, and the skip reason says so). A run that leaves the working tree dirty stops the whole command: the report says so, the hand-off goes on the ticket whose run left the changes, and no later ticket is failed for it. Ctrl-C or a terminate stops the runs in flight (their whole process groups) before the command exits, so no unattended run outlives it (SIGTERM, then SIGKILL after a few seconds for any that ignore it). A run accepts file edits (`--permission-mode acceptEdits`); every other command must already be allowed by the person's own Claude rules, and one that is not is denied and fails that ticket with a hand-off. The allow rule does not cover this command, and the run is given no blanket allow, because that would include `git-pr merge`.
- **The unattended Dev service: one guarded run (`service run`, Epic TAI-763).** `tai service run clone=<path> [state=<dir>] [root=<dir>] [wait=<hours>] [cap=<tickets>]` is one tick: the single command a timer and a kick-off-now command both call (`service install` and `service kick` below start it). Each setting also comes from `TAI_SERVICE_CLONE`, `TAI_SERVICE_STATE`, `TAI_SERVICE_ROOT`, `TAI_SERVICE_WAIT` and `TAI_SERVICE_CAP`; the state directory defaults to the clone's parent, the wait to 5 hours and the cap to 3 tickets, so the lock, the state and the clone are settings, not assumptions about a local process. It needs no project configuration of its own: the clone has its own `.env`, and every command that reads Jira runs in the clone with that file. In order, in `core/service/`: **lock** (`run.lock` in the state directory, with the process id and start time; a second start prints "A run is already going (started <time>, pid <n>); nothing started." and exits 0 so a timer unit is not marked failed; a lock whose process is gone is taken over; a run waiting out a usage limit keeps it); **skip while limited** (`limited-until.json`, written when a run ENDS on a usage limit, from the reset time in the message or an hour on when it gave none, because the limit record of `do-dev-tasks` lives in memory for one run only, so without this a weekly limit would start a model run every tick); **preflight**, which starts no run and names the first missing piece with its fix: not an AI session, the clone is a git repository, it has a `.env`, each credential role is complete in that `.env` (`jira`, `git-host`, `reviewer`, `merge`; the merge role is the git host token today), then `service check` run in the clone (the `dev-yolo` setting, the Autonomy admins list, the attestation record, and the permission ALLOW rules an unattended run needs, not the deny rules, which a person may leave out); a failed preflight is logged when it is new or changed and stays out of the log on later ticks (`preflight.json`); **refresh** (`git fetch --prune`, then fast-forward the default branch only when the tree is clean and on it; a dirty tree or another branch, which may be a paused ticket's cut-off work or a branch under way, is left alone and the run's own resume logic takes it; a git failure ends the tick without a run, exit 1); **work** (`do-dev-tasks wait=<hours> max=<cap> result=<file> pickup=service` in the clone: it does not pass `yolo=true`, so DEV-YOLO is the person's own setting and attestation, which the preflight requires; with the setting off the run would build and stop at the PR); **record** (`last-run.json`: started, ended, each ticket's outcome and the stop reason, which is "cap reached", "usage limit: ...", a stop, or "no ready tickets"). The run in the clone gets only the clone's own `.env` plus a short list of system variables (path, home, locale, proxy, git and ssh), never the credentials of the shell that launched it, and never the AI-session markers. `do-dev-tasks` gained `max=<tickets>` (a run starts at most that many; a ticket paused and carried on after a wait counts once; the report is "cap reached" only when another ticket was ready) and `result=<file>` (what the run did as JSON, written for the empty run too).
- **The pickup rule (`pickup=service`, TAI-773).** The service runs as the same Jira user as the person, so an In Progress Dev subtask looks the same whether the service paused it on a usage limit or the person started it by hand. With `pickup=service`, which only `service run` passes, `do-dev-tasks` resumes an In Progress ticket only when its newest comment of any kind is the service's own usage-limit pause note (the one that says the run continues the ticket, and carries the line `Run by: the unattended service.`, which a pause note from a person's own run does not, so the service never takes up a ticket a person paused) and the branch on `origin` has no commit beyond the commit that note recorded (`newestCommentIsOwnPause`, `servicePickupReason` in `core/commands/service-pickup.ts`); a comment counts from its later edit time, because a pause note replaces the ticket's earlier hand-off in place and keeps its first time; a pause recorded on a branch that is not the ticket's Story branch (a cut-off before the branch existed) is left alone and named. A later comment, another kind of stop, a commit pushed from outside the clone, a note with no recorded position, a position this clone does not have, or a ticket that cannot be read each leave the ticket alone, with the reason, and the reason is in the run's log, the `result=` file and `last-run.json`. A To Do ticket's status is read again just before the run starts it; one that is no longer To Do is passed over (not counted against the cap) and the run looks for another. Limit: a person's commit that is not pushed is not seen. A person's own `do-dev-tasks` works every In Progress ticket of theirs, as before.
- **The clone's setup (`service setup`, TAI-771).** `tai service setup <project> [root=<dir>] [from=<path>]` makes the clone that `service run` works in. The project list is one file, `<root>/projects.json` (root: `root=`, then `TAI_SERVICE_ROOT`, then `~/.local/share/tai-service`), with one entry per project: `key`, `remote`, and optionally `clone` (default `<root>/<key>/repo`; a relative path is read against the root and a leading `~/` is the home directory, as it is in `root=`, `from=` and `TAI_SERVICE_ROOT`), `intervalMinutes`, `waitHours` and `cap`; an unknown field, a repeated key or a bad number is refused naming the file, and a second project is a new entry, not a code change. Setup runs `git clone <remote> <clone>`; a re-run on a clone that is already there with the same remote (written with or without `.git`) changes nothing and says "Nothing changed"; a path that exists and is not that clone (another remote, no remote, or not a repository) is refused and left untouched, and every refusal comes before any change. It gives the clone its own `.tai/` (its own Jira cache and attestation) and copies `.claude/settings.local.json` from the person's checkout (the current directory, or `from=`) when the clone has none (permission rules, no secrets; a file the clone already has is kept), and keeps that file out of the clone's `git status` through the clone's own `.git/info/exclude` (never committed), because a project that does not ignore it would show the clone as dirty and the service fast-forwards only a clean tree. It never copies `.env` and never writes the attestation: it prints what the clone's own `.env` needs by role, taken from the preflight's own role table (`CREDENTIAL_ROLES`, `credentialVariables`), so the two cannot drift, and prints the command to type in a plain terminal against the clone's own `.tai/` (`tai --project <clone> settings set dev-yolo true`). It ends with the first piece the preflight would still find missing (the same checks, except the AI-session one, because setup may be run from a session and the run may not) and a line telling the person to work on a branch, not main, in their own checkout, since the service fast-forwards main in its clone. Everything it prints leaves out credentials written into a remote URL, and the commands it prints are shell-quoted. It refuses when `from=` (the current directory by default) is the clone or inside it, because the clone is the service's own folder, where it fast-forwards main, builds and merges, and a checkout a person works in must not be it; `service run` refuses the same when started from inside the clone; both sides are compared with symlinks resolved, so a link into the clone is caught. A clone path that is elsewhere but is also a working copy cannot be told apart. It names no service manager, so a launchd installer can be added later without touching it.
- **The timer, kick-off-now, pause and status (`service install|uninstall|kick|pause|resume|status`, TAI-772).** They read the same `<root>/projects.json` as `setup` (`root=<dir>` as there) and, like `run` and `setup`, need no config of their own. Linux systemd only: `install`, `uninstall` and `kick` refuse on another OS, or where `systemctl --user` is missing or cannot reach a user manager (`is-system-running` fails with nothing on stdout and a message on stderr), and change nothing; `run` and `setup` stay platform-neutral, so another installer can be added without touching them. `install <project>` writes `tai-dev@<project>.service` (oneshot, no start timeout, the installer's `PATH` and working directory (the folder `install` was run from, so a launcher flag typed relative to it, such as `--import tsx`, resolves as it did for the person; systemd would otherwise start in the home directory; `install` warns when that folder is inside the clone, since every tick would then be refused by the preflight), `ExecStart` = this program's own command line with `service run clone= state= root= wait= cap=` from the entry and the root; `install` prints that command line, so a wrong checkout or node is seen at once) and `tai-dev@<project>.timer` (`OnBootSec=2min`, `OnActiveSec=1min` (so a fresh install ticks soon, since `OnBootSec` is long past on a machine that has been up; at boot with linger two ticks a minute apart are expected, and the lock and the cap make the second harmless), `OnUnitInactiveSec=<intervalMinutes>min`, default 30, counted from the end of a run so a long run is never overtaken and a tick missed while the machine slept comes late, not twice) into the systemd user directory, always reloads (files equal to the rendered text do not mean systemd has read them: an earlier run may have failed at the reload), enables the timer and restarts it (never the service) when a file changed or systemd reports `NeedDaemonReload=yes`, so a new interval is in force; a word with a newline, return or tab is escaped in the unit, so a path cannot start a new line of it; a re-run writes the same text and says "Already installed". It prints the `loginctl enable-linger <user>` line when linger is off, because without it the timer stops at logout. `uninstall <project>`, `pause <project>` and `resume <project>` work from the project's name alone when its entry is no longer in the list (or the list is gone or damaged), saying so (`pause` for a name a healthy list lacks needs that project's unit installed, so a typo is refused), since the unit holds what it needs; it disables and stops the timer (any failure but `LoadState=not-found`, read from systemd and not from its translated message, stops it with nothing removed), removes both files and reloads; a run going is NOT stopped (a stop could land between a build and a merge): it is named, and ends on its own or after its current ticket under `pause`; a second `uninstall` says there is nothing to remove (when the files are gone but systemd still has the timer loaded, it stops that instead); the clone and state are left alone. `kick <project>` is `systemctl --user start --no-block tai-dev@<project>.service`, so a kicked run has the timer's environment and the same lock; when a run already holds the lock it says so, since systemd ignores a start of an active oneshot; it is refused while the project or every project is paused (a run would start nothing), and from an AI session, as are `install` (it sets up unattended runs, which a person decides) and `resume` (the pause is the person's safety switch); `pause`, `uninstall` and `status` stay open to a session, since they only stop things or read (the guard refuses the run there, and a run in a person's shell would not be in the service's clone). `kick` says to install first when the unit is missing, and looks for the pause for all in the `root=` the unit was installed with, which is the one the run reads. `status` does the same and says when the root it was given differs. The per-project state directory (lock, pause, run records) is likewise the `state=` the installed unit carries: `kick`, `status`, `pause`, `resume` and `uninstall` use it when the project list now gives another (a clone path edited after install) and say so, since that is where the unit's runs look and `install` brings the unit up to date. `service run` refuses a state directory that is the service root (the project's pause and the pause for every project would be one file), after resolving symlinks on both. The unit's `root=` and `state=` are read from the last matching word of `ExecStart`, so a launcher word that looks like one is not taken for it. The real file calls treat only a missing file as absent, so an unremovable unit file stops `uninstall` with its error instead of a false "Removed". `pause [<project>]` and `resume [<project>]` write and remove a `paused.json`: with a project, in that project's state directory; with none, one file in the service root that covers every project (a project added later too). That one needs no project list, so it works when the list is missing or damaged. The two are kept apart (the project list refuses a clone directly in the root, or two clones in one folder, which a list written for `setup` alone could have had: the error says to move it; with a project named, only a clash that involves it stops the command, and paths are compared as written): `resume` with no project lifts only the pause for all, and `resume <project>` only that project's own. A pause is on disk (written whole, then renamed), so it survives a reboot, has no expiry, and keeps its first time when set twice; a pause file that exists but cannot be read counts as a pause (it fails closed), and `status` says so. A pause set while a run waits out a usage limit ends the wait and the run, keeping the paused ticket in the report. A tick that finds either starts nothing and logs it every tick, saying which it is (so a forgotten pause is seen); a run already going finishes its current ticket and then stops (`do-dev-tasks stopfile=<file>`, repeatable, which `service run` passes for both files, is checked only when a ticket is about to start (so a pause set during the last ticket does not hide that nothing was left, or that the cap was reached) and during a usage-limit wait, and the run ends with "stopped: paused by `tai service pause`" (when the pause ended a usage-limit wait, `last-run.json` and `status` say both: "usage limit: ...; stopped: paused by `tai service pause`", and limited-until is still written, since the limit is real), in the console report as well as `last-run.json`). `service run` takes `root=<dir>` (also `TAI_SERVICE_ROOT`; the unit passes it) to find the pause for all. `status [<project>]` (none: every project) (an empty list says so and still shows the pause for every project; a clash in the list is printed as a PROBLEM line and the other projects are still shown, where the other actions refuse) prints the next tick (from `systemctl --user list-timers`), who holds the lock (a stale lock is nobody), any pause (for every project, and the project's own), any limited-until time, the last run (`last-run.json`, with each ticket and each ticket left alone), and the preflight note (`preflight.json`) marked FAILING with the warning that the timer looks green while it is so, because a failed preflight exits 0 and would otherwise hide a dead service. It also says when systemd reports the service unit failed (`systemctl --user is-failed`): the unit pins the installer's node, loader and checkout paths, so if those move the run fails inside systemd before any preflight note is written, and a re-run of `install` rewrites the unit. `pause` and `resume` replace or clear a pause path that is a directory. Everything that touches systemd, the file system, the clock or the process list is injected (`TimerDeps` in `core/service/timer.ts`), so the rules are tested offline. Live checks (on a real systemd user manager): the unit files pass `systemd-analyze --user verify`, a timer installed from a throwaway project fired on its own, and `status` showed the failed preflight. Not checked: that the timer fires after a resume from suspend, and runs while logged out (linger was on in the machine tried).
- **The review step in a container (`TAI_REVIEW_IN_CONTAINER`, TAI-868; design in the ADR "Run unattended Dev work in podman containers, one step per container").** With `TAI_REVIEW_IN_CONTAINER=true` in the service's environment, the review run of DEV-YOLO is started in a podman container made for that one step and removed when it ends; the build, fix, conflict and verify runs, and the merge, are as they were. The container is given a fresh clone of the PR's head (so no `.env` and none of the person's untracked files), the copy of the permission rules from `.claude/settings.local.json`, the TAI install read-only (each `.env*` file in it except `.env.example` is covered by an empty file, since a person's own checkout holds their `.env`), Claude's login file read-only (or, with no such file, `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` from the service's environment through the env file; with neither, the step stops saying so; a login file that is read-only cannot be refreshed in the container, so a run begun near an OAuth expiry can fail), and an env file made for the step from an allow-list: the Jira and Confluence settings the review reads with, the project and git-host settings (`TAI_GIT_REPOS` or `TAI_GIT_WORKSPACE`), and the reviewer's own token as `GITHUB_TOKEN`; it never gets the person's or Bob's `GITHUB_TOKEN`. The remote URL in the container's tree is the https form of a GitHub ssh remote (the container has no ssh keys; git signs in with the step's `GITHUB_TOKEN` through `GIT_CONFIG_*` variables) and has any `user:token@` part removed, and an image build is stopped after 15 minutes. Claude is started with the findings folder added as a directory it may write (it is outside the tree), and its own config folder is a tmpfs, so the login file mounted into it does not make it root's. Its root is read-only, it runs as the person's own user with no capabilities, and the network is the default. The image is built from `containers/` (a base with git, Node and Claude Code, the base digest and the Claude Code version pinned, and the review image), only from the definitions on the default branch, and tagged with a hash of them, so a change reaches a run only after a person has merged it; if they are not on the default branch yet, the review stops with that reason and nothing starts. The service removes the containers left by its own clone (labels `tai.service=review` and `tai.root=<hash of the clone path>`, so another project's live review is never touched) at the start of a run, and the step's container when it ends or is stopped for its timeout. Setting it off leaves every run as before. Whether or not it is on, and in every project, DEV-YOLO does not merge a PR that changes anything under `containers/` (TAI-871): after the gate passes and before the CI wait, the run lists the PR's changed paths (a `git diff --name-only --no-renames` of `refs/remotes/origin/<default>...<head>` in the service clone, after fetching both branches, so a file moved out of the folder is listed by its old path) and, when any starts with `containers/`, stops with a `Handoff:` that names the files and says a person merges it; when the paths cannot be listed it stops the same way, since a PR with unknown files is not merged. `git-pr merge` by a person is unchanged. Not yet done, and named in the ADR: a read-only Jira identity for the review, and a network allow-list.
- **One git host per project, named by `TAI_GIT_HOST`** (`bitbucket` or `github`), which `init run`
  writes from `origin`'s remote. Unset, TAI reads `origin` at run time and falls back to Bitbucket.
  `core/git/host-factory.ts` builds the backend from it for every command. Bitbucket uses
  `BITBUCKET_EMAIL`/`BITBUCKET_API_TOKEN`; GitHub uses `GITHUB_TOKEN`, and the current human's email for
  the "PR Reviewers" page comes from `TAI_JIRA_EMAIL`, since a GitHub token carries none. On GitHub,
  reviewers are named by the login in the page's GitHub column; an optional Marker column set to `automated` marks a
  separate Claude account that reviews for an unattended run (`PrReviewer.automated`; like the GitHub column it is read by position in a row
  that lists several humans, so a human with no marker before one with it needs a leading comma); every GitHub review carries the commit it
  was cast on, so the merge gate's fresh-approval rule reads the same; commit statuses and check runs
  (GitHub Actions) both count as CI. A fine-grained token cannot read check runs, so with one the
  commit's GitHub Actions workflow runs are read instead (permission Actions: read); CI that cannot be
  read at all is an error, never skipped. `git-pr merge` passes the commit the gate checked, and the
  merge is refused if the branch has moved since: GitHub reports a PR's new head a few seconds after a
  push, so the PR read can lag the branch.
- **A solo developer on GitHub.** GitHub refuses an approval from a PR's own author, which Bitbucket
  allows. With `TAI_PR_SELF_REVIEW=true`, the author's `git-pr review approve` posts a stamped
  `Self-review: approved` COMMENT review on the head commit, and the merge gate counts it as one approval;
  it is visible on the PR. Off by default, and while it is off `/tai-ready` does not offer a human their
  own PRs for review on GitHub (on Bitbucket it does, since an author may approve there).
- **Review and merge act on a real git PR (TAI-159 ADR).** See §5.4. The git
  host's own approval state is the source of truth for review, queried live; there is no `CodeReview`
  subtask. A human reviewing or merging directly on the git host is treated as authoritative, not fought —
  the same stance as §4's rule for edits to an approved page: shown, not fought.
- **Branch unit:** parent Story/Bug. Name = parent issue key + very short slug
  (e.g. `PROJ-123-user-login`).
- **Subtasks accumulate** onto their parent Story's branch; they do not get their own
  branches.
- **PR title: tied to the parent Story/Bug first, subtask second** —
  `<StoryKey> - <SubtaskKey> - <description>` when `git-pr create` is invoked against a
  subtask, or `<StoryKey> - <description>` when invoked directly against a Story/Bug/Epic
  key with no subtask (e.g. a PM/Architect governance-content PR). Enforced by
  `validatePrTitle` (`src/core/commands/git-pr.ts`), same validate-only/fail-loudly posture
  as branch-name validation above — the persona still writes the title, the framework only
  rejects a malformed one.
- **Branching strategies** (from GSD): `none` (commit to current branch), per-unit branch,
  and a milestone-style long-lived branch — configurable.
- **Git worktrees** for parallel isolation, so switching between tickets doesn't require
  stashing dirty state. **Worktree-swap is the default** switch behavior (§8 item 8) — a
  plain checkout would reintroduce the stashing problem worktrees avoid. Not yet
  implemented in code.
- **Commits** begin with the Jira issue key so Jira's dev panel links them and so we can
  derive the affected repo for the Component field (§4).
- **Multi-repo Story:** one PR → review and test → merge chain per repo (§5.4).

---

## 7. Local Cache & Workspace Layout (concept)

A `.tai/` directory (gitignored) holds two distinct things: a **cache** (raw mirrored
Jira/Confluence data) and a **workspace** (active work-in-progress state, keyed by
subtask). Keeping these separate matters — the cache is disposable and always rebuildable
from source; the workspace holds state that may not exist anywhere else yet.

```
.tai/
  cache/
    <project-key>/
      config/                    # project + workflow + persona config
      personas/                  # cached persona extensions (from Confluence);
                                  #   roster.json — the Persona Roster (§5.6),
                                  #   cached from its Confluence page (Jira backend) or
                                  #   read directly (filesystem backend)
      issues/
        <ISSUE-KEY>.json         # raw cached issue (epic/story/bug/subtask), + cachedAt;
                                  #   comments are part of this payload, not separate files
        <ISSUE-KEY>/attachments/ # cached attachments/images, fetched lazily on first use
      confluence/
        <PAGE-ID>.md             # raw cached page content, + cachedAt; comments likewise
                                  #   part of this payload (§3.9 for the Q:/Approved:/
                                  #   Rejected: marker convention that reads them)
        <PAGE-ID>/attachments/   # cached images/diagrams, fetched lazily on first use
      links/                     # cached Jira↔Confluence link index
      last-sync.json             # checkpoint timestamp for the bulk "what changed since
                                  #   last sync" JQL/CQL query (see below)
      discovered-constraints.json  # DEFERRED (§3.3) — not built in v1
  work/
    <project-key>/
      <SUBTASK-KEY>/
        briefing.md              # aggregated snapshot: subtask + parent (state, links,
                                  #   comments) + linked Confluence pages and tickets,
                                  #   size-capped, regenerated at each refresh point
        journal.md                # the offline write queue: queued and replayed writes
                                  #   (§3.6); not a record of a session's steps
```

**Refresh & briefing (§3.6):** cached items store `cachedAt`, compared against the source's
`lastUpdated`. Refresh happens at defined points — starting or resuming a unit of work,
completing one, and first use of an item in a session — not live. Each refresh regenerates
that subtask's `briefing.md` from the freshly-checked cache. Before saving any local edit back
to a Jira item or Confluence page, always fetch first and warn on conflict (§4) — never
silently overwrite.

**Work journal:** `journal.md` is append-only, one entry per queued write or replay, each with
a timestamp. It is the offline write queue's storage and nothing else, distinct from
`briefing.md` (context going in). Resuming work uses the ticket's `Handoff:` comment (§3.9), not a
local file; a per-item `status.json` and a root status rollup were designed here and removed
(TAI-490) because nothing ever wrote them.

**Unit-of-work keying:** every unit of work is tied to a Jira **subtask**, and the subtask
key is the folder name for its cache and workspace files (§4). There is no pre-subtask phase
(§8 item 11): a persona creates the subtask as its first action, before any exploration, so
journaling and caching always have a key to hang off.

- **Who may create a subtask:** any persona whose `create` permission covers that subtask
  type (§3.1) may create it directly and proactively — the PM attaching a Story's known
  subtask set up front, or a subtask recognized as needed only mid-flight
  (`workflows/dependencies.md`, eager subtask creation).
- **Story-level tickets are different:** a persona that discovers the need for a whole new
  Story, Bug or Spike **proposes** it and the PM confirms and creates it (DevOps proposing a
  post-deploy Bug, a Spike's outcome, Ada's decomposition).
- **Precedence for a subtask inserted mid-flight** is computed, not managed by hand — see
  `workflows/dependencies.md`'s "Dynamic Subtask Insertion"
  (`getNewPrecedenceEdgesForInsertedSubtask()`, `schema/story-schema.ts`).

**Bulk change detection:** the per-item `cachedAt`-versus-`lastUpdated` check answers "is
*this* item stale" but not "what changed while I was away". For that there is a bulk **JQL**
query (`updated >= "<last-sync>"`, with a CQL equivalent planned for pages) driven by
`last-sync.json`'s checkpoint — native search rather than polling every cached item
(`bulkSync()`, `src/core/cache/sync.ts`). Day-to-day refresh stays **lazy**. **No command
runs the bulk sync yet**; an explicit full-sync command, for someone about to go offline, is
the intended use.

**Attachments:** images and other attachments (wireframes, diagrams) are cached the same lazy
way — fetched and stored under the owning issue's or page's `attachments/` folder on first
use, not proactively for the whole project. This matters for UX and diagram-heavy docs,
where the image often *is* the content.

**No cache locking, no eviction:** the cache is disposable and always rebuildable from
source. If two sessions write the same cached file concurrently, whichever write lands last
reflects the most recently fetched state; nothing authoritative lives only in the cache.
(Two humans working the *same* subtask concurrently is a claiming question, §5.5, not a
cache-locking one.) Nothing is pruned from `.tai/cache`.

---

## 8. Open Design Questions

Carry these forward; resolve them in upcoming design sessions. **This list is for
genuinely undecided design questions only** — once an idea is scoped enough to actually
investigate or build, it gets a real Jira Story/Spike in `Backlog` status
(`personas/pm.md`'s "Captures genuinely open ideas as real Backlog tickets" principle,
TAI-286), backlinked from its §8 entry here, not left sitting only as brief prose.

A resolved, declined or shipped item is kept as one line (what was decided, and where it lives now) so its
number still resolves; the reasoning it once carried is in `CHANGELOG.md`. Open and deferred questions are in full.

1. **Story-type taxonomy** — resolved: Kickoff / Story / Bug / Spike, no new type ahead of a real need; the taxonomy stays extensible (§5.1, §5.2).
2. **Jira statuses and workflows** — resolved: `To Do → In Progress → Done` with per-type loop-backs; ready and blocked are derived from `SUBTASK_PRECEDENCE` (§5.3). Still open: per-project customization of the default.
3. **Scope of the "can't approve its own work" rule** — resolved: the same human, not the persona role; what review separation means in practice is in §4 (TAI-458).
4. **Multi-repo checkpoint chain shape** — resolved: the native Jira Component field, derived from a commit's Jira-key prefix with a manual fallback (§4).
5. **Failed-checkpoint triage ownership** — resolved: not a persona judgment; the loop-back destination and the single retry are fixed by the workflow (§5.3, §4).
6. **Default persona roster and permissions** — resolved: nine personas, each permission block audited against the schema (§3.1, `personas/*.md`).
7. **Storage interface operation set** — resolved: `WorkTracker`/`DocStore` in `src/core/storage/interface.ts`, proven identical across backends by the conformance suite (§3.2).
8. **Ticket-switch mechanic** — resolved: worktree swap, not plain checkout (§6). Design only; TAI-115, deferred to v2.
9. **Autocompletion condition format** — retired (TAI-482): there is no autocompletion (§3.4). The TAI-41 ADR in Confluence records the design that was retired; it does not describe how TAI works.
10. **Root status-file reconciliation** — withdrawn (TAI-490): there is no status file; nothing ever wrote one (§7).
11. **Pre-subtask work location** — resolved: there is no pre-subtask phase; a persona creates the subtask as its first action (§7).
12. **Decomposition scope levels** — resolved: no fixed ladder and no Initiative tier; decomposition is scope-relative and repeatable (§3.7).
13. **Refinement subtask triggering** — resolved (TAI-317): a human, the PM or the Analyst may flag a Story for `Investigate`; whoever has the in-context judgment creates it (`workflows/dependencies.md`, eager subtask creation); no formal "ready for implementation" marker.
14. **Escalation notification channel** — resolved: a comment or label is enough for v1; active push is deferred, not declined.
15. **Learning-loop design (deferred, §3.3):** this entire mechanism — proactive metadata
    checks, the proposed/confirmed constraint cache, promotion authority (human only, or
    can the Orchestrator do it under a configured permission?), sharing scope (local vs.
    project-wide so other team members' sessions don't independently rediscover the same
    block), and — critically — **what a promotion actually changes** (persona extension?
    workflow adjustment? something else?) is all undesigned. Revisit as a follow-on
    refinement once the core escalation behavior (v1) is built and in use.
16. **Subtask type taxonomy completeness** — resolved: `Database`, `Infra`, `Deploy`, `PostDeploy` exist with overridable default owners; a new type is always a human schema edit, which a persona may propose (§5.2).
17. **Analyst output review gate** — resolved: no formal gate for `Investigate`; the ordinary per-subtask checkpoint covers it (§3.4).
18. **Native Project Role sync (deferred, §5.6):** whether/when to mirror the
    TAI-owned Persona Roster into real Jira Project Roles for teams on a paid plan —
    what triggers it (automatic plan-tier detection vs. an explicit opt-in command), and
    how a conflict between the roster and hand-edited native roles is resolved. Not
    required for the registry to function; purely an optional native-Jira visibility/
    defense-in-depth enhancement once scheduled.
19. **Git-hosting plugin abstraction** — resolved (TAI-33 ADR; TAI-38): a sibling `GitHost` interface, not part of `StorageBackend`, at `src/core/git/` (§6).
20. **Code review must act on a real git PR** — resolved (TAI-34 ADR; TAI-159 ADR): review and merge act on the real PR, and the `CodeReview` subtask is retired in favour of the host's live approval state (§5.4).
21. **Explicit uncertainty markers** — resolved, narrow: `NEEDS CLARIFICATION:` in Kickoff-stage docs only, blocking the PM + UX review gate while one remains (`workflows/kickoff.md`).
22. **Structured completion marker** — retired (TAI-482) with autocompletion: there is no `Complete:` marker.
23. **Finer-grained checkpoint taxonomy** — retired (TAI-482): with no autocompletion there is one kind of gate, human-gated (§3.3).
24. **Lightweight persona manifest file** — deferred: no consumer yet. Not the same thing as the Persona Roster (§5.6).
25. **Brief-compliance gate in each workflow doc** — resolved: one pointer line at the top of each `workflows/*.md`, not a duplicated checklist.
26. **Retrospective / correct-course workflow type** — retrospective resolved: `/tai-retro` (§3.8), on demand, with no new workflow type; correct-course resolved: `/tai-change`, also on demand, with no new workflow type.
27. **A place for company-level or general epic-level docs** — declined: the per-ticket doc pages and the project-level `Config` folder already cover it (§4).
28. **`Backlog → To Do` readiness gate** — resolved: stays soft, no hard gate (§5.3).
29. **Human-requested review override, at any stage in the chain (2026-08-20,
    open).** At any point — Architect, Analyst, Dev, CodeReview, DesignReview, and so on —
    someone (most likely a human, though possibly any persona noticing something worth a
    second set of human eyes) should be able to flag a task/Story as needing human review
    before it proceeds, even when the AI review(s) for that stage already passed. Distinct
    from the existing human-gated checkpoints (§3.3) — this is an override layered on TOP
    of a gate that would otherwise pass, raised at arbitrary points, not fixed to one
    subtask type. Genuinely undecided, flagged live rather than designed on the spot — same
    posture as the Analyst/Architect "ask the human" principle (`personas/analyst.md`/
    `architect.md`): this is exactly the kind of open direction question that belongs to
    the human, not a persona's unilateral call. Open: what marks it (a comment convention
    alongside the existing `Q:`/`Approved:`/`Rejected:` set, §3.9; a label; a dedicated
    field)? Does it block the same way a failed review does, or just add a required extra
    step? Who can clear it once raised? Revisit
    once a concrete case makes the shape obvious, same "don't build ahead of an observed
    need" posture as item 1/28 above.
30. **A Story doesn't support multiple Dev/Test/Deploy cycles (2026-08-24, known
    limitation, not planned).** `STORY_SUBTASK_MAP`/`SUBTASK_PRECEDENCE` model subtask
    *types* per Story, not *instances* — `doneSubtaskTypes` is a `Set<SubtaskType>`, one
    "is Dev done at all" flag per Story, not per Dev subtask. Nothing stops creating a
    second `Dev` subtask under an already-merged Story, but the precedence graph wouldn't
    track it correctly (once any `Dev` instance goes Done, anything gated on "Dev done"
    reads as satisfied for the whole Story). **Consequence:** any follow-up work — a small
    tweak discovered after merge, even something as small as a label rename — needs its
    own Story or Bug, not a second Dev cycle bolted onto the original one. This isn't
    ceremony for its own sake: it's the only unit the precedence graph actually tracks
    cleanly today, and the *process* around a tiny follow-up still scales down (Ada's
    "a bug-fix Story needs a paragraph, not a PRD" principle, §3.7) even though the
    *artifact* doesn't go away. Revisit only if this friction is actually felt on a real
    project — would need the precedence graph to become instance-aware, not type-aware, a
    bigger change than retiring the `CodeReview` subtask was.
31. **Custom Jira priorities may need alias-mapping too (2026-08-31, open).**
    TAI-116/TAI-179 built type-alias mapping for issue *types* only (TAI-90/91's ADR). A
    target project's Jira admin may have set up custom `Priority` values that don't match
    whatever TAI reads/assumes — not yet investigated: does TAI touch `Priority` anywhere
    that would actually break on a non-default scheme, and if so, does it want the same
    alias-mapping treatment (`src/core/storage/jira/type-alias-config.ts`) extended to
    cover it, or its own lighter mechanism? Revisit once a concrete case surfaces, same
    posture as items 1/28/29. **See TAI-279 (Spike, Backlog).**
32. **Analyst-owned Confluence project "home" page (2026-08-31, open, possible new
    skill).** No persona currently owns keeping a project-level executive-summary/
    description page current in Confluence. Flagged as a likely Ada (Analyst) job, wholly
    undesigned: what it should contain, how/when it gets updated (once at Kickoff? every
    Epic? periodically?), and whether it's a new `confluenceOutputs` doc type or folds into
    the existing project-level `Config` folder (§4, which already holds untyped,
    non-ticket-tied content). **See TAI-280 (Story, Backlog).**
33. **Architect-owned architecture overview doc** — shipped (TAI-281/TAI-307): `personas/architect.md`'s Architecture Overview section; Confluence page 34963485.
34. **Keeping local master fresh across machines** — shipped (TAI-282, TAI-287 ADR): `tai-work` and `tai-ready` fetch and fast-forward the default branch when safe (`src/core/git/local-fetch.ts`).
35. **Per-persona job and scope audit against competitor frameworks** — resolved: TAI-283, Confluence page 41123841.
36. **Overall TAI-versus-competition comparison** — resolved: TAI-284, Confluence page 41156609.
37. **Extend the out-of-band-human-edit posture from git hosts to Jira/Confluence directly
    (2026-08-31, open).** §6/the TAI-34 ADR already establish that a human acting
    directly on the git host (reviewing, merging) is treated as authoritative, not fought —
    detected on next refresh and reflected, same principle as §4's rule for edits to an
    approved page (shown, not fought). That posture isn't yet extended to a human creating or editing a Jira
    ticket or Confluence page directly, out of band. PM (Perry) and Analyst (Ada) are named
    as the biggest exposure — ticket/requirement content changing under them mid-flight —
    but every persona is exposed to some degree. Undesigned: how a persona notices a
    ticket/page changed since its own last read (a diff against the cache/`lastUpdated`,
    §7?), and what reconciliation looks like once noticed. **See TAI-285 (Story,
    Backlog).**
38. **Scale DesignReview gate depth to stakes (2026-09-22, deliberately deferred to
    v2/v3).** Raised live during Aria's (Architect) persona review (TAI-6/149/328):
    BMAD-METHOD's architecture-spine reviewer gate is a deterministic lint pass plus a
    rubric-walker plus multiple review-lens subagents, scaled to stakes — richer than
    `DesignReview`'s simple pass/fail (`workflows/story.md`; a human gate since TAI-458,
    with the Architect preparing the review notes).
    Explicitly **not** a v1 change — the human's own call, same "real investigation, not a
    brief edit" posture as items 35/36. **See TAI-327 (Story, Backlog).**

---

## 9. Phased Implementation ("Eat Your Own Dogfood")

Team AI will be built using Team AI, implementing the persona chain incrementally and using
each new persona to help build the next.

- **Phase 0 (manual, now):** Write this brief. Define the Analyst persona prompt file.
  These bootstrap everything.
- **Phase 1:** Use the Analyst persona (prompt only, no tooling yet) to produce the formal
  requirements spec, stored as local markdown (Jira/Confluence not yet wired in).
- **Phase 2:** Analyst output + PM persona → define Team AI's own Epic/Story breakdown in
  Jira. Now there is a real backlog.
- **Phase 3:** Architect persona designs the plugin architecture. Developer persona begins
  building — **start with the storage plugin interface and the local filesystem backend,**
  since that unblocks everything before the Jira MCP path is fully wired.
- **Phase 4+:** Implement each remaining persona and immediately use it on the next Story in
  the backlog. Wire in the Atlassian MCP storage adapter. Layer in checkpoints,
  multi-repo, caching.

---

## 10. Tech Stack & Environment

- **Language:** TypeScript (strict), Node.js 20+, ESM.
- **Runtimes targeted:** Claude Code, Gemini CLI and Antigravity CLI (`agy`). Antigravity reads the Gemini skills from `~/.gemini/skills`, so the installer writes nothing extra for it; its shells are marked by `ANTIGRAVITY_AGENT` and `ANTIGRAVITY_CONVERSATION_ID`.
- **Storage/integration:** Atlassian **REST API** (`/rest/api/3`, `/wiki/api/v2`),
  authenticated as the human via API token (OAuth 2.1 3LO layerable later); local filesystem
  adapter as fallback. Native `fetch` — no HTTP client dependency. **Not** the Atlassian
  Remote MCP Server; see §3.2 for why.
- **Dev tooling:** `tsx` for watch/dev, `tsc` for build, ESLint + `@typescript-eslint`.
- **Session bootstrap files:** `CLAUDE.md` and `GEMINI.md` at repo root both point every
  session to **read this brief first.**
- **Persona/agent definitions:** markdown + YAML front-matter (parseable, human-editable,
  reviewable in PRs). A persona doc writes a CLI command as `{{TAI_CLI}} <subcommand> …`; `loadPersonaConfig`
  fills the placeholder with the running install's own invocation, so the command works from any target project. The filled-in command also carries
  `--as <persona id>`, so a command copied from a persona's prompt tells the CLI who is acting; a command without it is
  unattributed, and nothing guesses. Self-declared: it makes actions attributable, it does not prove who acted. Wherever a persona
  is typed (`--as`, `persona=`, the `ready` argument) a built-in's short name works too (`dev` for `developer`, `ux`, `db`, `qa`,
  `ops`): `PERSONA_ALIASES` in `story-schema.ts` holds them, unique across personas.

---

## 11. Glossary

- **Persona** — an AI role (Analyst, Architect, Developer, …) with a configurable definition and
  permission set.
- **Persona field** — a stored per-ticket custom field naming which persona is acting in
  this specific ticket; distinct from the native Jira `Assignee` (a real human) — the
  two-axis owner model, §5.6.
- **Persona Roster** — TAI's own storage-agnostic mapping of `persona id → authorized
  humans` (not native Jira Project Roles: Jira's Free plan can't create them and the
  filesystem backend has no equivalent). Confluence-page-backed on the Jira backend, a local file on the
  filesystem backend. Backs the human registry and assignment-helper, §5.6. Syncing it
  into real Jira Project Roles on paid tiers is an optional, deferred enhancement
  (§8.18), never a dependency.
- **Storage plugin / backend** — a swappable implementation of the source-of-truth
  interface (Jira, filesystem, other).
- **Checkpoint** — a human-oversight gate modeled as a dependent subtask.
- **Workflow** — the per-Story-type process (Kickoff/Story/Bug/Spike, `workflows/*.md`)
  defining subtask structure, precedence, and gates. There is no separate "named scenario"
  sense (complete/quick/bugfix); the story-type plus optional-subtask design covers it (§3.5).
- **Work unit** — the standard branch/work granularity: a Jira Story or Bug.
- **Orchestrator** — an older name for the PM persona's role: she owns the story-level tickets
  and runs grooming. She does not dispatch work to other personas; a human starts every piece
  of work (§3.8).

---

*End of brief. Keep this current — it is the contract every persona and session relies on.*