/**
 * TAI Framework — "Do all dev tasks" (TAI-633, Story TAI-628; ADR page 64782337 decision 8).
 *
 * Takes every In Progress and To Do `Dev` subtask assigned to the current user, on Stories and Bugs, and works through
 * them one at a time. Each ticket gets its own run, so one failing leaves a hand-off on that ticket and the rest go on.
 * With `dev-yolo` off a run builds the change, opens the PR and records the check, and leaves review and merge to people.
 * With it on the ticket goes to the unattended run (`dev-yolo.ts`), which this module only calls through `yoloRun`.
 *
 * Pure orchestration: the work tracker is read here, and everything that touches a shell, the git host or Claude is a
 * dependency, so the order, the skips and the reporting are tested without any of them.
 */

import { CHECK_STATUS_KEY } from "../git/local-check.js";
import { Status, StoryType, SubtaskType } from "../schema/story-schema.js";
import { DirtyTreeError, PrepareStopError } from "./dev-tasks-git.js";
import { describeStop, forJira, outputSection, stopLines, type RunEnd, type StopReason } from "./stop-reason.js";
import { buildStageAfterLimit, decideWait, isContinuableStage, MAX_WAITS_PER_RUN, parseWaitHours, type UsageLimit, type UsageLimitLatch } from "./usage-limit.js";
import { sameHuman } from "../personas/roster.js";
import type { GitHost, PullRequestRef, RepoId } from "../git/interface.js";
import { isFlagged, type HumanRef, type Issue, type IssueKey, type WorkTracker } from "../storage/interface.js";
import { openPrerequisites } from "../storage/precedence-gate.js";
import { findOpenDependsOnBlockers, priorityRank } from "./ready.js";

/**
 * Does a PR title name `key` as the ticket it is for? The project's title is `TAI-<STORY> - TAI-<SUBTASK> - what changed`
 * (`validatePrTitle`), so the key must open one of the first two slots, as a whole key: TAI-10 is not TAI-100, and a key
 * that only appears later in the words ("fix the TAI-10 regression") does not count.
 */
export function titleNamesKey(title: string, key: string): boolean {
    const safe = key.replace(/[^A-Za-z0-9-]/g, "");
    return title
        .split(" - ")
        .slice(0, 2)
        .some((slot) => new RegExp(`^\\s*${safe}(?![A-Za-z0-9])`).test(slot));
}

export type OpenPullRequests = ReadonlyMap<RepoId, readonly PullRequestRef[]>;

/** Every open PR in `repos`, listed once so a look at many tickets asks the git host once and not once per ticket. */
export async function listOpenPullRequests(gitHost: Pick<GitHost, "listPullRequests">, repos: readonly RepoId[]): Promise<OpenPullRequests> {
    const listed = new Map<RepoId, readonly PullRequestRef[]>();
    for (const repo of repos) listed.set(repo, await gitHost.listPullRequests(repo, "open"));
    return listed;
}

/** What the lookup found: the open PR, and whether it was found by the Story key (a sibling's PR) and not the Dev key. */
export interface TicketPullRequest {
    readonly repo: RepoId;
    readonly pr: PullRequestRef;
    readonly byStoryKey: boolean;
}

/**
 * TAI-828: the one place the Dev-then-Story ordering lives. TAI-650: a Story's branch carries all its Dev subtasks and a PR title
 * names one of them, so when no PR names this Dev key, the open PR that names the Story is the one this ticket's work goes to.
 */
export function findTicketPullRequest(listed: OpenPullRequests, key: string, storyKey?: string): TicketPullRequest | null {
    const keys = storyKey && storyKey !== key ? [key, storyKey] : [key];
    for (const k of keys) {
        for (const [repo, prs] of listed) {
            const pr = prs.find((p) => titleNamesKey(p.title, k));
            if (pr) return { repo, pr, byStoryKey: k !== key };
        }
    }
    return null;
}

export interface FoundPullRequest {
    readonly prUrl: string | null;
    readonly checkRecorded: boolean | null;
    /** TAI-828: found by the Story key, so its head says whether this run's work reached it. Absent when found by the Dev key or not found. */
    readonly byStoryKey?: true;
    /** TAI-828: the PR's head commit when it was found. */
    readonly head?: string;
    /** TAI-828: found by the Story key and its head is still `headBefore`: nothing of this run landed on it. `prUrl` is null then. */
    readonly noWorkLanded?: true;
}

/**
 * The git host's side of "does this ticket have a PR": the open PR whose title names the Dev key (or, failing that, the Story key),
 * and its check result. `headBefore` is the head a Story-key PR had before the run; a Story-key PR still at it got nothing from the run.
 */
export async function findOpenPullRequest(
    gitHost: Pick<GitHost, "listPullRequests" | "getCommitStatuses">,
    repos: readonly RepoId[],
    key: string,
    options: { readonly checkConfigured: boolean; readonly listed?: OpenPullRequests; readonly storyKey?: string; readonly headBefore?: string | null }
): Promise<FoundPullRequest> {
    const listed = options.listed ?? (await listOpenPullRequests(gitHost, repos));
    const hit = findTicketPullRequest(listed, key, options.storyKey);
    if (!hit) return { prUrl: null, checkRecorded: null };
    const via = hit.byStoryKey ? ({ byStoryKey: true } as const) : {};
    const head = hit.pr.sourceCommit;
    if (hit.byStoryKey && options.headBefore !== undefined && options.headBefore !== null && head === options.headBefore) {
        return { prUrl: null, checkRecorded: null, ...via, head, noWorkLanded: true };
    }
    const statuses = options.checkConfigured ? await gitHost.getCommitStatuses(hit.repo, head) : null;
    return { prUrl: hit.pr.url, checkRecorded: statuses === null ? null : statuses.some((st) => st.key === CHECK_STATUS_KEY), ...via, head };
}

/** The head a Story-key PR has now, read before a run; null when the ticket's PR is found by its own key or there is none. */
export async function storyPullRequestHead(
    gitHost: Pick<GitHost, "listPullRequests" | "getCommitStatuses">,
    repos: readonly RepoId[],
    key: string,
    storyKey: string
): Promise<string | null> {
    const found = await findOpenPullRequest(gitHost, repos, key, { checkConfigured: false, storyKey });
    return found.byStoryKey && found.head ? found.head : null;
}

/**
 * TAI-830: the Story PR's head as it stood before each ticket's build, kept for the usage-limit stage check that follows the build.
 * `read` is the `headBefore` dependency (it also remembers what it read); `stage` is the check, using what `read` remembered.
 */
export function limitStageTracker(
    gitHost: Pick<GitHost, "listPullRequests" | "getCommitStatuses">,
    repos: readonly RepoId[],
    options: { readonly checkConfigured: boolean }
): {
    readonly read: (task: DevTask) => Promise<string | null>;
    readonly stage: (task: DevTask) => Promise<string>;
} {
    const heads = new Map<string, string | null>();
    return {
        read: async (task) => {
            const head = await storyPullRequestHead(gitHost, repos, task.issue.key, task.parent.key);
            heads.set(task.issue.key, head);
            return head;
        },
        stage: (task) => limitStage(gitHost, repos, task, { ...options, headBefore: heads.get(task.issue.key) ?? null }),
    };
}

/**
 * TAI-830: where a build run that hit the usage limit stood: "PR open" only when the ticket's PR is its own (found by the Dev key) or a
 * Story-key PR the run moved. A sibling's Story-key PR the run never touched is not this ticket's, so the pause stays continuable.
 */
export function limitStage(
    gitHost: Pick<GitHost, "listPullRequests" | "getCommitStatuses">,
    repos: readonly RepoId[],
    task: DevTask,
    options: { readonly checkConfigured: boolean; readonly headBefore: string | null }
): Promise<string> {
    return buildStageAfterLimit(() => findOpenPullRequest(gitHost, repos, task.issue.key, { ...options, storyKey: task.parent.key }));
}

export interface DevTask {
    readonly issue: Issue;
    readonly parent: Issue;
}

export interface SkippedDevTask {
    readonly issue: Issue;
    readonly reason: string;
    /** The tickets it waits on, so the report can say when one of them is a ticket this run worked. */
    readonly waitingOn?: readonly IssueKey[];
    /** TAI-777: left alone by the service's pickup rule (a person's own ticket), so the service's record can say so. */
    readonly byPickupRule?: true;
}

export interface FoundDevTasks {
    readonly tasks: readonly DevTask[];
    readonly skipped: readonly SkippedDevTask[];
}

export interface FindDevTasksDeps {
    readonly workTracker: WorkTracker;
    readonly projectKey: string;
    readonly currentHuman: HumanRef | null;
    /** Called once at the start of each look; returns the open PR URL for a ticket, when it has one. A ticket with its PR
     *  already open is waiting for review and is not built again. */
    readonly openPullRequests?: () => Promise<(issue: Issue) => string | null>;
    /** `only=<KEY>` (TAI-695): work this one ticket. Every other ticket is listed as skipped, "not selected". */
    readonly only?: IssueKey;
    /**
     * TAI-777: the unattended service's pickup rule (`pickup=service`). Asked for each In Progress ticket: a reason to leave it alone,
     * or null when it is the service's own paused ticket. Absent for a person's own run, which works every In Progress ticket of theirs.
     */
    readonly servicePickup?: (issue: Issue) => Promise<string | null>;
}

/**
 * The current user's In Progress and To Do `Dev` subtasks, most urgent first, and the ones left out with the reason.
 * A flagged subtask is skipped (TAI-735). A To Do subtask that precedence still holds is skipped (an In Progress one has started, so precedence no longer
 * gates it), and so is any whose Story, or itself, has an open `DependsOn` blocker.
 */
export async function findDevTasks(deps: FindDevTasksDeps): Promise<FoundDevTasks> {
    if (!deps.currentHuman) {
        throw new Error("No user is configured for this session (TAI_JIRA_EMAIL, or TAI_HUMAN_EMAIL on the filesystem backend), so there is no one whose Dev tasks to do.");
    }
    const me = deps.currentHuman;
    const candidates = await deps.workTracker.search({
        projectKey: deps.projectKey,
        statuses: [Status.ToDo, Status.InProgress],
        exhaustive: true,
    });
    const openPrFor = deps.openPullRequests ? await deps.openPullRequests() : null;
    const mine = candidates.filter((i) => i.issueType === SubtaskType.Dev && i.assignee !== null && sameHuman(i.assignee, me));

    const tasks: DevTask[] = [];
    const skipped: SkippedDevTask[] = [];
    const siblingsOf = new Map<IssueKey, readonly Issue[]>();
    for (const issue of mine) {
        if (deps.only && issue.key !== deps.only) {
            skipped.push({ issue, reason: `not selected (only=${deps.only})` });
            continue;
        }
        // TAI-735: a flag is an impediment a person set; no run, YOLO included, starts a ticket until it is cleared.
        if (isFlagged(issue)) {
            skipped.push({ issue, reason: "it is flagged (an impediment is set on it), so nobody works it until the flag is cleared" });
            continue;
        }
        if (!issue.parentKey) {
            skipped.push({ issue, reason: "it has no parent Story or Bug" });
            continue;
        }
        const parent = await deps.workTracker.getIssue(issue.parentKey);
        if (!parent || (parent.issueType !== StoryType.Story && parent.issueType !== StoryType.Bug)) {
            skipped.push({ issue, reason: `its parent ${issue.parentKey} is not a Story or a Bug` });
            continue;
        }
        if (issue.status === Status.InProgress && deps.servicePickup) {
            let leave: string | null;
            try {
                leave = await deps.servicePickup(issue);
            } catch (err) {
                leave = `the pickup rule could not read it (${errorText(err)}), so it is left alone`;
            }
            if (leave) {
                skipped.push({ issue, reason: `${leave} (service pickup rule)`, byPickupRule: true });
                continue;
            }
        }
        if (issue.status === Status.ToDo) {
            let siblings = siblingsOf.get(parent.key);
            if (!siblings) {
                siblings = await deps.workTracker.search({ projectKey: deps.projectKey, parentKey: parent.key, exhaustive: true });
                siblingsOf.set(parent.key, siblings);
            }
            const open = openPrerequisites(issue, parent, siblings);
            if (open.length > 0) {
                skipped.push({ issue, reason: `precedence holds it until ${open.map((s) => `${s.key} (${s.issueType}, ${s.status})`).join(", ")} is done`, waitingOn: open.map((s) => s.key) });
                continue;
            }
        }
        const openPr = openPrFor ? openPrFor(issue) : null;
        if (openPr) {
            skipped.push({ issue, reason: `it has an open PR, so this command leaves it to review, merge or rework by a person (it does not pick up a PR sent back for changes): ${openPr}` });
            continue;
        }
        const blockers = [...(await findOpenDependsOnBlockers(deps.workTracker, issue)), ...(await findOpenDependsOnBlockers(deps.workTracker, parent))];
        if (blockers.length > 0) {
            const waitingOn = [...new Set(blockers)];
            skipped.push({ issue, reason: `${waitingOn.join(", ")} must finish first (DependsOn)`, waitingOn });
            continue;
        }
        tasks.push({ issue: issue.priority !== undefined ? issue : { ...issue, priority: parent.priority }, parent });
    }
    tasks.sort((a, b) => priorityRank(a.issue.priority) - priorityRank(b.issue.priority) || a.issue.key.localeCompare(b.issue.key));
    return { tasks, skipped };
}

/**
 * Why `only=<KEY>` cannot be worked (TAI-695), or null when `found` has it to work. Run on the first look, before anything starts:
 * the ticket is not found, is not a Dev subtask, is not assigned to the person or is not To Do or In Progress, or `findDevTasks`
 * skipped it (a flag, precedence, a blocker, an open PR) and says why.
 */
export async function onlyRefusal(found: FoundDevTasks, only: IssueKey, deps: Pick<FindDevTasksDeps, "workTracker" | "currentHuman" | "projectKey">): Promise<string | null> {
    if (found.tasks.some((t) => t.issue.key === only)) return null;
    const skipped = found.skipped.find((s) => s.issue.key === only);
    if (skipped) return `${only} cannot be worked now: ${skipped.reason}.`;
    const issue = await deps.workTracker.getIssue(only);
    if (!issue) return `${only} was not found.`;
    if (issue.issueType !== SubtaskType.Dev) return `${only} is a ${issue.issueType}, not a Dev subtask.`;
    if (!issue.assignee || !deps.currentHuman || !sameHuman(issue.assignee, deps.currentHuman)) return `${only} is not assigned to you.`;
    if (issue.status === Status.ToDo || issue.status === Status.InProgress) return `${only} is not among your To Do and In Progress Dev subtasks in this project (${deps.projectKey}).`;
    return `${only} is ${issue.status}; only an In Progress or To Do Dev subtask can be worked.`;
}

export type DevTaskOutcome =
    | { readonly state: "pr-opened"; readonly prUrl: string; readonly checkRecorded: boolean | null }
    | { readonly state: "handed-on"; readonly note: string }
    /** `cause` and `next` (TAI-710) are the second and third line of a stop reason; `reason` is the first. */
    | { readonly state: "waiting"; readonly reason: string; readonly cause?: string; readonly next?: string }
    | { readonly state: "failed"; readonly reason: string; readonly cause?: string; readonly next?: string; readonly output?: string }
    /** TAI-706: the account's usage limit was reached. Not a failure of the ticket; the batch stops here (or waits for the reset). */
    | { readonly state: "paused"; readonly limit: UsageLimit; readonly stage: string; readonly notWaited?: string; readonly carriedOn?: boolean; readonly before?: string; readonly noteNotPosted?: boolean }
    | { readonly state: "stopped"; readonly reason: string; readonly dirtyTree?: boolean };

export interface RunDevTasksDeps {
    /** Called before each ticket: the working tree must be clean and on the default branch. Throws to fail the ticket. */
    readonly prepare: (task: DevTask) => Promise<void>;
    /** Runs the build for one ticket (`dev-yolo` off). `ok: false` fails the ticket. */
    readonly build: (task: DevTask) => Promise<{ readonly ok: boolean; readonly summary: string } & Partial<RunEnd>>;
    /** What the build left: the open PR for the ticket, and whether a check result is on its head commit. */
    readonly inspect: (task: DevTask, headBefore: string | null) => Promise<FoundPullRequest>;
    /** TAI-828: the head of the Story's open PR before the build, when that is the ticket's PR (found by the Story key); else null. */
    readonly headBefore?: (task: DevTask) => Promise<string | null>;
    /** The full unattended run (`dev-yolo` on), when this version has one. */
    readonly yoloRun?: (task: DevTask) => Promise<DevTaskOutcome>;
    /** Why a ticket needs a person even with `dev-yolo` on (empty when it may run). Asked before anything is prepared or built. */
    readonly yoloGate?: (task: DevTask) => Promise<readonly string[]>;
    /** Posts the ticket's `Handoff:` comment. */
    readonly handoff: (key: IssueKey, body: string) => Promise<void>;
    readonly yolo: boolean;
    /** True once the command has been interrupted: nothing new is looked up, prepared or started. */
    readonly interrupted?: () => boolean;
    /** TAI-772: why the run should end after the ticket it is on (a pause was set), or null. Checked between tickets only, so a ticket under way is never cut off mid-merge. */
    readonly stopRequested?: () => Promise<string | null>;
    /** TAI-706: where a run that ended on a usage limit is recorded. A ticket whose run hit one is `paused`, not `failed`. */
    readonly limitLatch?: UsageLimitLatch;
    /** TAI-706: `wait=<hours>`: sleep until the reset when it is within this many hours. Without it a limit stops the batch. */
    readonly waitHours?: number;
    /** TAI-777: for the service, a To Do ticket's status read again just before it is started: why to skip it (a person started it), or null. */
    readonly recheckToDo?: (task: DevTask) => Promise<string | null>;
    /** TAI-770: `max=<n>`: the most tickets this run starts. A ticket that is paused and carried on after a wait counts once. The rest wait for the next run. */
    readonly maxTickets?: number;
    /** TAI-706: sleeps for the given milliseconds; ends early (resolving) on an interrupt. Without it nothing is waited for. */
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => Date;
    /** TAI-706: whether the ticket's own newest hand-off says it was paused on a usage limit. Such a ticket is worked first, because its cut-off work is still in the tree. */
    readonly pausedOnLimit?: (task: DevTask) => Promise<boolean>;
    /** TAI-706: called when a ticket paused in its build run is about to be tried again in this same run, so the retry does not depend on its pause note having been posted. */
    readonly rememberPause?: (key: IssueKey) => void;
    /** TAI-710: after a ticket's run, why its parent Story is not In Progress (null when it is, or cannot be read). Reported as its own line. */
    readonly storyProblem?: (task: DevTask) => Promise<string | null>;
    /** TAI-706: a line for the person watching, such as "waiting until ...". */
    readonly say?: (line: string) => void;
}

export interface DevTaskResult {
    readonly task: DevTask;
    readonly outcome: DevTaskOutcome;
    /** TAI-710: set when the ticket's run started but its parent Story is still not In Progress, with the reason. */
    readonly storyProblem?: string;
}

/**
 * Why a Story the run worked under is not In Progress, or null when it is (or further on, or cannot be read). Moving a Dev subtask to
 * In Progress moves its Story too, and a Story with nobody assigned cannot be moved: the run carries on, so this is what tells the person.
 */
export function storyNotInProgress(story: Pick<Issue, "key" | "status" | "assignee"> | null, dev?: Pick<Issue, "status"> | null): string | null {
    if (story === null || (story.status !== Status.Backlog && story.status !== Status.ToDo)) return null;
    // A Dev ticket that never reached In Progress did not ask to move its Story, so the Story staying put is not news.
    if (dev && (dev.status === Status.Backlog || dev.status === Status.ToDo)) return null;
    return story.assignee
        ? `${story.key} is still ${story.status}. Move it to In Progress by hand.`
        : `${story.key} is still ${story.status}: it has no assignee, so it could not be moved. Assign it, then move it to In Progress by hand.`;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** A build run that stopped without a PR (TAI-710): the failure carries the three-line reason and the agent's own output apart from it. */
export class StopError extends Error {
    constructor(readonly stop: StopReason) {
        super(stopLines(stop).join(" "));
        this.name = "StopError";
    }
}

/** The hand-off for a ticket that stopped on a reason of three lines (TAI-710). */
export function stopHandoff(stop: StopReason, also = ""): string {
    return (
        `Handoff: "Do all dev tasks" stopped on this ticket.\n\n${forJira(stop.what)}\nCause: ${forJira(stop.cause)}\nNext: ${forJira(stop.next)}\n\n` +
        (also ? `${forJira(also)}\n\n` : "") +
        `Nothing was reviewed, merged or closed.${outputSection(stop.output)}`
    );
}

export function failureHandoff(reason: string): string {
    return (
        `Handoff: "Do all dev tasks" stopped on this ticket. ${reason}\n\n` +
        "Nothing was reviewed, merged or closed. Next: read the reason, fix what it names, and run the ticket again with /tai-work, or put it right by hand."
    );
}

/** Runs one ticket. It never throws: a failure becomes a `failed` outcome with a hand-off comment on the ticket. */
export async function runDevTask(task: DevTask, deps: RunDevTasksDeps): Promise<DevTaskResult> {
    let outcome: DevTaskOutcome;
    let handoffFailed = false;
    let started = false;
    try {
        if (deps.yolo && deps.yoloGate) {
            const reasons = await deps.yoloGate(task);
            if (reasons.length > 0) {
                const reason = `needs a person: ${reasons.join("; ")}`;
                await deps.handoff(task.issue.key, `Handoff: DEV-YOLO did not start on this ticket. ${reason}.\n\nNothing was built, reviewed, merged or closed. Next: put right what is named, or do the ticket by hand.`);
                return { task, outcome: { state: "waiting", reason } };
            }
        }
        try {
            // Until the full run exists (TAI-634), DEV-YOLO on builds nothing, so it does not move the person's checkout either.
            if (!(deps.yolo && !deps.yoloRun)) await deps.prepare(task);
        } catch (err) {
            // A dirty tree or a branch that will not update is not this ticket's fault: it is not marked failed and gets no hand-off (workDevTasks stops the run).
            if (err instanceof PrepareStopError) return { task, outcome: { state: "stopped", reason: err.message, dirtyTree: err instanceof DirtyTreeError } };
            throw err;
        }
        started = true;
        if (deps.yolo) {
            outcome = deps.yoloRun
                ? await deps.yoloRun(task)
                : { state: "waiting", reason: "DEV-YOLO is on, but the full unattended run is not in this version (TAI-634), so nothing was built" };
        } else {
            const headBefore = deps.headBefore ? await deps.headBefore(task) : null;
            const built = await deps.build(task);
            if (!built.ok) throw new StopError(describeStop(built, "unfinished"));
            const found = await deps.inspect(task, headBefore);
            if (found.noWorkLanded) throw new StopError(describeStop(built, "no-work"));
            if (!found.prUrl) throw new StopError(describeStop(built, "no-pr"));
            outcome = { state: "pr-opened", prUrl: found.prUrl, checkRecorded: found.checkRecorded };
        }
    } catch (err) {
        const stop = err instanceof StopError ? err.stop : null;
        const reason = stop ? stop.what : errorText(err);
        const lines = stop ? { cause: stop.cause, next: stop.next, output: stop.output } : {};
        outcome = { state: "failed", reason, ...lines };
        try {
            await deps.handoff(task.issue.key, stop ? stopHandoff(stop) : failureHandoff(reason));
        } catch (handoffErr) {
            handoffFailed = true;
            outcome = { state: "failed", reason: `${reason} (and the hand-off comment could not be posted: ${errorText(handoffErr)})`, ...lines };
        }
    }
    // TAI-706: a run that ended on the usage limit is paused whatever else it went on to report; the hand-off it left (or this
    // function's own) was already turned into the neutral note by the caller's `handoff`.
    const hit = deps.limitLatch?.current();
    if (hit) {
        // What the run had already done is kept, so the report and the note agree (a merge, then a limit in the verification run).
        const before = outcome.state === "pr-opened" ? `PR opened: ${outcome.prUrl}` : outcome.state === "handed-on" ? outcome.note : undefined;
        outcome = { state: "paused", limit: hit.limit, stage: hit.stage, ...(before ? { before } : {}), ...(handoffFailed ? { noteNotPosted: true } : {}) };
    }
    // TAI-710: the run carries on when its Story could not be moved to In Progress, so say it here.
    let storyProblem: string | null = null;
    if (started && outcome.state !== "paused" && deps.storyProblem) {
        try {
            storyProblem = await deps.storyProblem(task);
        } catch {
            storyProblem = null; // a Story that cannot be read is not news about this ticket
        }
    }
    return { task, outcome, ...(storyProblem ? { storyProblem } : {}) };
}

export interface WorkedDevTasks {
    readonly results: readonly DevTaskResult[];
    /** What `find` last returned: the tickets still held back once the run is over, with what each waits on. */
    readonly found: FoundDevTasks;
    /** TAI-770: the run stopped because it had started `maxTickets` tickets and another was ready. */
    readonly capReached?: boolean;
    /** TAI-777: To Do tickets the run did not start because their status had changed since the search (a person started them). */
    readonly passedOver?: readonly SkippedDevTask[];
    /** TAI-772: the run ended between tickets because `stopRequested` named a reason (a pause). */
    readonly stoppedBy?: string;
}

/**
 * The next ticket to work: the first not yet attempted, except that one whose own newest hand-off is a usage-limit pause comes first.
 * Its cut-off work is still in the working tree, and any other ticket prepared before it would stop the run on that dirty tree.
 */
async function pickNext(tasks: readonly DevTask[], attempted: ReadonlySet<IssueKey>, deps: RunDevTasksDeps, known: Map<IssueKey, boolean>): Promise<DevTask | undefined> {
    const open = tasks.filter((t) => !attempted.has(t.issue.key));
    if (open.length > 1 && deps.pausedOnLimit) {
        for (const t of open) {
            // Read once per ticket for the run: a ticket's own note changes only when its own attempt ends (the entry is dropped then).
            let paused = known.get(t.issue.key);
            if (paused === undefined) {
                try {
                    paused = await deps.pausedOnLimit(t);
                    known.set(t.issue.key, paused);
                } catch {
                    paused = false; // an unreadable ticket keeps its place; its own run reports the problem
                }
            }
            if (paused) return t;
        }
    }
    return open[0];
}

/**
 * Works the tickets one at a time and looks again after each. A ticket that one of ours unblocks (its blocker finished
 * while this run was going) was skipped at the start but is found by the next look, so it is not dropped. A ticket is
 * attempted once per run, so a failed one is never retried in a loop and one whose PR is still open is not rebuilt.
 */
export async function workDevTasks(find: () => Promise<FoundDevTasks>, deps: RunDevTasksDeps, firstLook?: FoundDevTasks): Promise<WorkedDevTasks> {
    const passedOver: SkippedDevTask[] = [];
    const worked = await workLoop(find, deps, firstLook, passedOver);
    return passedOver.length > 0 ? { ...worked, passedOver } : worked;
}

async function workLoop(find: () => Promise<FoundDevTasks>, deps: RunDevTasksDeps, firstLook: FoundDevTasks | undefined, passedOver: SkippedDevTask[]): Promise<WorkedDevTasks> {
    const attempted = new Set<IssueKey>();
    const pausedKnown = new Map<IssueKey, boolean>();
    const results: DevTaskResult[] = [];
    let waits = 0;
    let pending = firstLook;
    let last: FoundDevTasks = firstLook ?? { tasks: [], skipped: [] };
    for (;;) {
        // An interrupt ends the run with what it has: no new look, which would only add calls on the way out.
        if (deps.interrupted?.()) return { results, found: last };
        const found = pending ?? (await find());
        pending = undefined;
        last = found;
        const passed = new Set(passedOver.map((p) => p.issue.key));
        const next = await pickNext(found.tasks, new Set([...attempted, ...passed]), deps, pausedKnown);
        if (!next) return { results, found };
        if (deps.maxTickets !== undefined && attempted.size >= deps.maxTickets) return { results, found, capReached: true };
        // Asked only once a ticket is about to start, so a pause set while the last one was building does not replace the real reason the run ended (no ticket left, or the cap).
        const stoppedBy = await deps.stopRequested?.();
        if (stoppedBy) return { results, found, stoppedBy };
        // TAI-777: a To Do ticket is read again just before it is started; a person may have started it since the search. It is passed over
        // (not counted against the cap) and the run looks for another.
        if (deps.recheckToDo && next.issue.status === Status.ToDo) {
            let why: string | null;
            try {
                why = await deps.recheckToDo(next);
            } catch (err) {
                why = `its status could not be read again (${errorText(err)})`;
            }
            if (why) {
                deps.say?.(`Passing over ${next.issue.key}: ${why}.`);
                passedOver.push({ issue: next.issue, reason: `${why} (service pickup rule)`, byPickupRule: true });
                continue;
            }
        }
        attempted.add(next.issue.key);
        deps.limitLatch?.clear();
        const result = await runDevTask(next, deps);
        pausedKnown.delete(next.issue.key);
        results.push(result);
        if (result.outcome.state === "paused") {
            // TAI-706: no further ticket is started. With wait=<hours> and a reset within that cap, sleep until it and take a fresh look;
            // the cut-off ticket is tried again (it continues on its branch). Otherwise the run ends here.
            const { limit } = result.outcome;
            const now = deps.now?.() ?? new Date();
            const decision = deps.waitHours === undefined || !deps.sleep ? ({ wait: false, why: "no wait= was given" } as const) : decideWait(limit, deps.waitHours, now);
            // A ticket that cannot be continued (its PR is open) buys nothing from a wait when no other ticket is left to carry on with.
            const worthWaiting = isContinuableStage(result.outcome.stage) || found.tasks.some((t) => t.issue.key !== next.issue.key && !attempted.has(t.issue.key));
            if (decision.wait && !worthWaiting) {
                results[results.length - 1] = { task: next, outcome: { ...result.outcome, notWaited: "no other ticket is left to carry on with, and this one cannot be continued by a later run" } };
                return { results, found };
            }
            if (decision.wait && waits < MAX_WAITS_PER_RUN && !deps.interrupted?.()) {
                waits++;
                const continuable = isContinuableStage(result.outcome.stage);
                deps.say?.(`Usage limit reached (${limit.text}). Waiting ${Math.round(decision.ms / 60000)} minutes for the reset, then ${continuable ? `carrying on with ${next.issue.key}` : `carrying on with the other tickets (${next.issue.key} ${result.outcome.stage === "verification run" ? "is merged and only its verification is left, so it is left to a person" : "has an open PR, so it is left to a person"})`}.`);
                await deps.sleep!(decision.ms);
                // An interrupt ends the wait early: keep the paused ticket in the report instead of dropping it.
                if (deps.interrupted?.()) {
                    results[results.length - 1] = { task: next, outcome: { ...result.outcome, notWaited: "the run was interrupted during the wait" } };
                    return { results, found };
                }
                // A pause set during the wait ends the run here too, with the paused ticket kept in the report.
                const stoppedDuringWait = await deps.stopRequested?.();
                if (stoppedDuringWait) {
                    results[results.length - 1] = { task: next, outcome: { ...result.outcome, notWaited: `the run was stopped during the wait: ${stoppedDuringWait}` } };
                    return { results, found, stoppedBy: stoppedDuringWait };
                }
                // A ticket that will be tried again is replaced by how it ends; one that will not (its PR is open) stays in the report as paused.
                if (continuable) {
                    results.pop();
                    attempted.delete(next.issue.key);
                    // Known from this run, whether or not the pause note could be posted: the retry carries on from the cut-off work.
                    pausedKnown.set(next.issue.key, true);
                    deps.rememberPause?.(next.issue.key);
                } else {
                    results[results.length - 1] = { task: next, outcome: { ...result.outcome, carriedOn: true } };
                }
                deps.limitLatch?.clear();
                continue;
            }
            const why = decision.wait ? (waits >= MAX_WAITS_PER_RUN ? `the limit was hit again after ${waits} waits` : "the run was interrupted") : decision.why;
            results[results.length - 1] = { task: next, outcome: { ...result.outcome, notWaited: why } };
            return { results, found };
        }
        if (result.outcome.state === "stopped") {
            // Do not go on to fail the rest. A dirty tree is the previous ticket's run's doing, so say so on that ticket,
            // keeping the reason it already failed for (one current Handoff: per ticket); a branch that will not update is not.
            const previous = results.length > 1 ? results[results.length - 2]! : null;
            if (previous && result.outcome.dirtyTree) {
                const failed = previous.outcome.state === "failed" ? previous.outcome : null;
                const earlier = failed ? `${failed.reason} ` : "";
                // Only a ticket that failed gets a replacement Handoff:. One that opened its PR, or whose own run left a hand-off, keeps it: the note is a plain comment.
                const note = `Its run also left uncommitted changes in the working tree, so "Do all dev tasks" stopped before the next ticket. ${result.outcome.reason}`;
                try {
                    // A stop keeps its cause, next step and output: the replacement is the same hand-off with the note added, not a rebuild from the reason alone.
                    const replacement = failed?.cause !== undefined && failed.next !== undefined ? stopHandoff({ what: failed.reason, cause: failed.cause, next: failed.next, output: failed.output ?? "" }, note) : failureHandoff(`${earlier}${note}`);
                    await deps.handoff(previous.task.issue.key, failed ? replacement : `Note: ${note}\n\nThe outcome recorded for this ticket is unaffected.`);
                } catch {
                    // the report below still says it
                }
            }
            return { results, found };
        }
    }
}

interface StopLines {
    readonly reason: string;
    readonly cause?: string;
    readonly next?: string;
}

/** A report bullet for a stopped ticket: the first line of its reason, and the cause and next step under it when it has them (TAI-710). */
function reasonBullet(who: string, o: StopLines, tail = ""): string[] {
    if (o.cause === undefined || o.next === undefined) return [`- ${who}: ${o.reason}${tail}`];
    return [`- ${who}: ${o.reason}${tail}`, `  - Cause: ${o.cause}`, `  - Next: ${o.next}`];
}

function line(issue: Issue): string {
    return `**${issue.key}** ${issue.summary}`;
}

function waitingNote(skipped: SkippedDevTask, worked: ReadonlySet<IssueKey>): string {
    const mine = (skipped.waitingOn ?? []).filter((k) => worked.has(k));
    return mine.length ? ` Waiting on ${mine.join(", ")}, which this run worked on: it starts once that is merged and done.` : "";
}

export function renderDevTasksReport(found: FoundDevTasks, results: readonly DevTaskResult[] | null, options: { readonly yolo: boolean; readonly openPullRequestsChecked?: boolean; readonly yoloThisRunOnly?: boolean; readonly only?: IssueKey; readonly stoppedBy?: string }): string {
    const worked = new Set((results ?? []).flatMap((r) => [r.task.issue.key, r.task.parent.key]));
    const out = ["# Do all dev tasks", "", `DEV-YOLO is ${options.yolo ? "on" : "off"}${options.yoloThisRunOnly ? " for this run only (yolo=" + options.yolo + "); the stored setting is unchanged" : ""}.`, ""];
    if (options.only) out.push(`Only ${options.only} was selected (only=${options.only}); every other ticket is listed under Skipped as not selected.`, "");
    if (results === null) {
        if (options.openPullRequestsChecked === false) {
            out.push("_The git host is not configured here, so a ticket that already has an open PR could not be left out of this list._", "");
        }
        out.push(`## Would work (${found.tasks.length})`, "");
        out.push(...(found.tasks.length ? found.tasks.map((t) => `- ${line(t.issue)} [${t.issue.status}] under ${t.parent.key}`) : ["None."]));
    } else {
        const allOpened = results.filter((r) => r.outcome.state === "pr-opened");
        const noCheck = allOpened.filter((r) => (r.outcome as Extract<DevTaskOutcome, { state: "pr-opened" }>).checkRecorded === false);
        const opened = allOpened.filter((r) => !noCheck.includes(r));
        const failed = results.filter((r) => r.outcome.state === "failed");
        const finished = results.filter((r) => r.outcome.state === "handed-on");
        const waitingOnPerson = results.filter((r) => r.outcome.state === "waiting");
        out.push(`## Done (${opened.length + finished.length})`, "");
        const doneLines = [
            ...opened.map((r) => {
                const o = r.outcome as Extract<DevTaskOutcome, { state: "pr-opened" }>;
                const check = o.checkRecorded === null ? "check not looked up" : o.checkRecorded ? "check recorded" : "no check result on the PR";
                return `- ${line(r.task.issue)}: PR opened, ${check} — ${o.prUrl}`;
            }),
            ...finished.map((r) => `- ${line(r.task.issue)}: ${(r.outcome as { note: string }).note}`),
        ];
        out.push(...(doneLines.length ? doneLines : ["None."]));
        if (noCheck.length) {
            out.push("", `## PR opened, no check result (${noCheck.length})`, "");
            out.push(...noCheck.map((r) => `- ${line(r.task.issue)}: ${(r.outcome as { prUrl: string }).prUrl} — the run did not record its check, so the merge gate will not pass until it is run`));
        }
        out.push("", `## Failed (${failed.length})`, "");
        out.push(...(failed.length ? failed.flatMap((r) => reasonBullet(line(r.task.issue), r.outcome as StopLines, " (hand-off left on the ticket)")) : ["None."]));
        const paused = results.filter((r) => r.outcome.state === "paused");
        if (paused.length) {
            out.push("", `## Paused (${paused.length})`, "");
            out.push(
                ...paused.map((r) => {
                    const o = r.outcome as Extract<DevTaskOutcome, { state: "paused" }>;
                    const reset = o.limit.resetsAt ? `resets ${o.limit.resetsAt.toISOString()}` : "reset time not known";
                    const why = (o.notWaited ? ` The run did not wait: ${o.notWaited}.` : "") + (o.before ? ` Before the pause it had done: ${o.before}.` : "") + (o.noteNotPosted ? " The pause note could not be posted to the ticket." : "");
                    return `- ${line(r.task.issue)}: the usage limit was reached during its ${o.stage} ("${o.limit.text}"; ${reset}).${why} ${o.carriedOn ? "The run waited for the reset and carried on with the other tickets." : "No further ticket was started."} ${isContinuableStage(o.stage) ? 'Run "Do all dev tasks" again after the reset: it continues this ticket (note left on the ticket).' : o.stage === "verification run" ? "The PR is already merged: run /tai-verify on the Story by hand after the reset (note left on the ticket)." : "The PR is already open, so a later run skips this ticket: continue it with /tai-work, or review and merge the PR by hand (note left on the ticket)."}`;
                })
            );
        }
        const stopped = results.filter((r) => r.outcome.state === "stopped");
        if (stopped.length || options.stoppedBy) {
            out.push("", "## Stopped", "");
            out.push(...stopped.map((r) => `- Before ${r.task.issue.key}: ${(r.outcome as { reason: string }).reason}`));
            if (options.stoppedBy) out.push(`- The run ended early: ${options.stoppedBy}. No further ticket was started.`);
        }
        const waiting = allOpened.map((r) => r.task.issue.key);
        const storyProblems = results.filter((r) => r.storyProblem);
        if (storyProblems.length) {
            out.push("", `## Story not In Progress (${storyProblems.length})`, "");
            out.push(...storyProblems.map((r) => `- ${r.storyProblem} (for ${r.task.issue.key})`));
        }
        out.push("", "## Waiting for a person", "");
        const waitingLines = [
            ...(waiting.length ? [`- Review, approval and merge of the PRs for ${waiting.join(", ")}.`] : []),
            ...waitingOnPerson.flatMap((r) => reasonBullet(line(r.task.issue), r.outcome as StopLines)),
        ];
        out.push(...(waitingLines.length ? waitingLines : ["Nothing."]));
    }
    // A ticket this run worked is listed above; the look after it skips it for its now-open PR, which is not news.
    const ran = new Set((results ?? []).map((r) => r.task.issue.key));
    const skipped = found.skipped.filter((s) => !ran.has(s.issue.key));
    out.push("", `## Skipped (${skipped.length})`, "");
    out.push(...(skipped.length ? skipped.map((s) => `- ${line(s.issue)}: ${s.reason}.${waitingNote(s, worked)}`) : ["None."]));
    return out.join("\n");
}

/**
 * The command's arguments: `dryrun=true`, `yolo=true` or `yolo=false` for this run only (TAI-693), and `only=<DEV-KEY>` to work one
 * ticket (TAI-695), and `wait=<hours>` to sleep until a usage limit resets (TAI-706). Anything else is refused, because a mistyped flag must not start real builds. After `rules` (which prints a rule set
 * and runs nothing) only `yolo=` is taken, `only=` is accepted and has no effect, since the set does not depend on the ticket, and `wait=` is refused.
 */
export function parseDevTasksArgs(
    args: readonly (string | undefined)[],
    options: { readonly rules?: boolean } = {}
): { readonly dryRun: boolean; readonly yolo?: boolean; readonly only?: IssueKey; readonly waitHours?: number; readonly maxTickets?: number; readonly resultPath?: string; readonly pickup?: "service"; readonly stopFiles?: readonly string[] } {
    const given = args.filter((a): a is string => a !== undefined && a !== "");
    const known = options.rules ? ["yolo=true", "yolo=false"] : ["dryrun=true", "yolo=true", "yolo=false"];
    const onlyArgs = given.filter((a) => a.startsWith("only="));
    const waitArgs = options.rules ? [] : given.filter((a) => a.startsWith("wait="));
    const maxArgs = options.rules ? [] : given.filter((a) => a.startsWith("max="));
    const resultArgs = options.rules ? [] : given.filter((a) => a.startsWith("result="));
    const pickupArgs = options.rules ? [] : given.filter((a) => a.startsWith("pickup="));
    const stopArgs = options.rules ? [] : given.filter((a) => a.startsWith("stopfile="));
    const unknown = given.filter((a) => !known.includes(a) && !pickupArgs.includes(a) && !stopArgs.includes(a) && !a.startsWith("only=") && !(waitArgs.length > 0 && a.startsWith("wait=")) && !maxArgs.includes(a) && !resultArgs.includes(a));
    if (unknown.length > 0) {
        throw new Error(
            `do-dev-tasks ${options.rules ? "rules takes only yolo=true, yolo=false and only=<DEV-KEY>" : "takes only dryrun=true, yolo=true, yolo=false, only=<DEV-KEY>, wait=<hours>, max=<tickets>, result=<file>, pickup=service and stopfile=<file>"} (got: ${unknown.join(" ")}).`
        );
    }
    if (onlyArgs.length > 1) throw new Error(`do-dev-tasks takes only one only=<DEV-KEY> (got: ${onlyArgs.join(" ")}).`);
    if (waitArgs.length > 1) throw new Error(`do-dev-tasks takes only one wait=<hours> (got: ${waitArgs.join(" ")}).`);
    if (maxArgs.length > 1) throw new Error(`do-dev-tasks takes only one max=<tickets> (got: ${maxArgs.join(" ")}).`);
    if (resultArgs.length > 1) throw new Error(`do-dev-tasks takes only one result=<file> (got: ${resultArgs.join(" ")}).`);
    const stopFiles = stopArgs.map((a) => a.slice("stopfile=".length));
    if (stopFiles.includes("")) throw new Error("stopfile= takes a file path.");
    if (pickupArgs.length > 1) throw new Error(`do-dev-tasks takes only one pickup=service (got: ${pickupArgs.join(" ")}).`);
    if (pickupArgs.length === 1 && pickupArgs[0] !== "pickup=service") throw new Error(`pickup= takes only service (got: ${pickupArgs[0]!.slice("pickup=".length) || "nothing"}).`);
    let maxTickets: number | undefined;
    if (maxArgs.length === 1) {
        const value = maxArgs[0]!.slice("max=".length);
        if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`max= takes a whole number of tickets, 1 or more (got: ${value === "" ? "nothing" : value}).`);
        maxTickets = Number(value);
    }
    const resultPath = resultArgs.length === 1 ? resultArgs[0]!.slice("result=".length) : undefined;
    if (resultPath === "") throw new Error("result= takes a file path.");
    // TAI-706: a mistyped or empty value is refused, because it would otherwise silently mean "do not wait" or "wait forever".
    const waitHours = waitArgs.length === 1 ? parseWaitHours(waitArgs[0]!.slice("wait=".length)) : undefined;
    let only: IssueKey | undefined;
    if (onlyArgs.length === 1) {
        const value = onlyArgs[0]!.slice("only=".length);
        if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(value)) throw new Error(`only= takes one ticket key such as TAI-12 (got: ${value === "" ? "nothing" : value}).`);
        only = value as IssueKey;
    }
    const wantsOn = given.includes("yolo=true");
    const wantsOff = given.includes("yolo=false");
    if (wantsOn && wantsOff) throw new Error("do-dev-tasks takes yolo=true or yolo=false, not both.");
    let yolo: boolean | undefined;
    if (wantsOn) yolo = true;
    else if (wantsOff) yolo = false;
    return { dryRun: given.includes("dryrun=true"), ...(yolo === undefined ? {} : { yolo }), ...(only === undefined ? {} : { only }), ...(waitHours === undefined ? {} : { waitHours }), ...(maxTickets === undefined ? {} : { maxTickets }), ...(resultPath === undefined ? {} : { resultPath }), ...(pickupArgs.length === 1 ? { pickup: "service" as const } : {}), ...(stopFiles.length === 0 ? {} : { stopFiles }) };
}

/**
 * Whether DEV-YOLO is on for this run (TAI-693): the `yolo=` argument when given, otherwise the stored setting. The argument wins in
 * both directions and is never written back; the setting is read only when no argument is given. `oneRun` is `yolo=true`, the case
 * that has to pass the guards the setting does.
 */
export async function resolveYolo(arg: boolean | undefined, stored: () => Promise<boolean>): Promise<{ readonly yolo: boolean; readonly oneRun: boolean; readonly thisRunOnly: boolean }> {
    return { yolo: arg ?? (await stored()), oneRun: arg === true, thisRunOnly: arg !== undefined };
}

/** TAI-770: what a run did, in the plain shape the unattended service reads from `result=<file>` (the file is JSON of this). */
export interface RunSummary {
    readonly tickets: readonly { readonly key: string; readonly state: DevTaskOutcome["state"]; readonly detail?: string }[];
    /** The run stopped at `max=<tickets>` with another ticket ready. */
    readonly capReached: boolean;
    /** Set when the run ENDED on the account's usage limit (a limit it waited through is not here). `resetsAt` is an ISO time when the message gave one. */
    readonly limit: { readonly text: string; readonly resetsAt?: string } | null;
    /** The reason a ticket's stop ended the whole run (a tree that cannot be prepared), when one did. */
    readonly stopReason: string | null;
    /** TAI-777: tickets the service's pickup rule left alone (a person's own), with why. Empty for a person's own run. */
    readonly skipped: readonly { readonly key: string; readonly reason: string }[];
}

function outcomeDetail(outcome: DevTaskOutcome): string | undefined {
    switch (outcome.state) {
        case "pr-opened":
            return outcome.prUrl;
        case "handed-on":
            return outcome.note;
        case "waiting":
        case "failed":
        case "stopped":
            return outcome.reason;
        case "paused":
            return `paused at ${outcome.stage}: ${outcome.limit.text}`;
    }
}

/**
 * The tickets the service's pickup rule left alone. A ticket passed over before its start can be skipped again by a later look (it is
 * In Progress by then), so each key is listed once, with the first reason. A ticket this run worked and stopped is In Progress too, but it is
 * in `tickets`, not "left alone".
 */
function leftAlone(worked: Partial<Pick<WorkedDevTasks, "found" | "passedOver" | "results">>): { readonly key: string; readonly reason: string }[] {
    const byKey = new Map<string, string>();
    const workedKeys = new Set((worked.results ?? []).map((r) => r.task.issue.key as string));
    for (const s of [...(worked.passedOver ?? []), ...(worked.found?.skipped ?? [])]) {
        if (s.byPickupRule && !workedKeys.has(s.issue.key) && !byKey.has(s.issue.key)) byKey.set(s.issue.key, s.reason);
    }
    return [...byKey].map(([key, reason]) => ({ key, reason }));
}

/** What `worked` came to, for `result=<file>`. A pure function of the run's results. */
export function summarizeWorked(worked: Pick<WorkedDevTasks, "results" | "capReached"> & Partial<Pick<WorkedDevTasks, "stoppedBy">> & Partial<Pick<WorkedDevTasks, "found" | "passedOver">>): RunSummary {
    const last = worked.results.at(-1)?.outcome;
    const ended = last?.state === "paused" && !last.carriedOn ? last : null;
    return {
        tickets: worked.results.map((r) => {
            const detail = outcomeDetail(r.outcome);
            return { key: r.task.issue.key, state: r.outcome.state, ...(detail === undefined ? {} : { detail }) };
        }),
        capReached: worked.capReached === true,
        limit: ended ? { text: ended.limit.text, ...(ended.limit.resetsAt ? { resetsAt: ended.limit.resetsAt.toISOString() } : {}) } : null,
        stopReason: last?.state === "stopped" ? last.reason : (worked.stoppedBy ?? null),
        skipped: leftAlone(worked),
    };
}
