/**
 * TAI Framework — connects the unattended Dev run to the real parts (TAI-634): the git host, the reviewer's own account and
 * the headless Claude runs. The order of the steps is in `dev-yolo.ts`; this file only finds the PR, starts the runs and reads
 * what they left.
 */

import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";

import type { DocStore, IssueKey, WorkTracker } from "../storage/interface.js";
import type { GitHost, PullRequestRef, RepoId } from "../git/interface.js";
import { isEligibleReviewer, loadPrReviewers } from "../git/pr-reviewers.js";
import { REVIEWER_TOKEN_KEYS, reviewerHostEnv, type GitHostKind } from "../git/host-factory.js";
import { acceptanceCriteria } from "../storage/verification.js";
import { parseReviewFindings, sameCommitHash } from "../git/review-findings.js";
import { buildConflictPrompt, buildDevPrompt, buildFixPrompt, buildReviewerPrompt, buildVerifyPrompt, runHeadlessClaude, UNATTENDED_CHECK_ENV, type HeadlessRunOptions, type HeadlessRunResult } from "./headless-claude.js";
import { findOpenPullRequest, findTicketPullRequest, limitStageTracker, listOpenPullRequests, type DevTask, type DevTaskOutcome } from "./do-dev-tasks.js";
import { runYolo, reviewDecisionOnHead, ownDecisionCount, isDecisionsComment, type YoloDeps } from "./dev-yolo.js";
import { yoloStopReasons } from "./yolo-checks.js";
import { finishApproved } from "./dev-yolo-finish.js";
import { changedPaths, checkoutPosition, resumeBranchFor, unpushedCommits, unpushedOnCheckout } from "./dev-tasks-git.js";
import type { ReviewContainer, ReviewContainerRun } from "./container-run.js";
import { pausedAwareHandoff, wasPausedOnLimit, type UsageLimitLatch } from "./usage-limit.js";

export interface YoloWiring {
    readonly gitHost: GitHost;
    readonly repos: readonly RepoId[];
    readonly workTracker: Pick<WorkTracker, "search" | "getRemoteLinks" | "getIssue" | "transition" | "addComment">;
    readonly docStore: DocStore;
    readonly spaceKey: string;
    readonly projectKey: string;
    /** The resolved `.tai` directory, the same one `settings set` writes its record to. */
    readonly taiDir: string;
    /** TAI-706: where a run that ended on the usage limit is recorded (the same latch the batch loop reads). */
    readonly limitLatch?: UsageLimitLatch;
    /** TAI-706: whether the ticket was paused on a usage limit, as already read for this attempt. Without it the ticket is read here. */
    readonly pausedOnLimit?: (key: IssueKey) => Promise<boolean>;
    /** TAI-777: this run is the unattended service's (`pickup=service`), so its pause note carries the service's own line. */
    readonly byService?: boolean;
    readonly email: string | null;
    /** DEV-YOLO is on for this run only (`do-dev-tasks yolo=true`), not by the stored setting. */
    readonly oneRun?: boolean;
    readonly cli: string;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly rounds: number;
    readonly checkConfigured: boolean;
    /** The automated reviewer's own git host account and the email the PR Reviewers page lists it under. */
    readonly reviewer: { readonly token: string | undefined; readonly email: string | undefined };
    /** The git host as the reviewer's own token, so who it is can be asked of the host and not taken from a setting. Null when no token. */
    readonly reviewerHost: Pick<GitHost, "getCurrentUser"> | null;
    /** The git host of the project (TAI-824): decides the reviewer's token variable and whether its account is matched by a login. GitHub when absent. */
    readonly gitHostKind?: GitHostKind;
    readonly handoff: (key: string, body: string) => Promise<void>;
    readonly afterApproved?: YoloDeps["afterApproved"];
    /** The merge, verification and close of an approved PR (part 3). Without it, and without `afterApproved`, the run ends at the approval. */
    readonly finish?: {
        readonly checkCommand: string | null;
        readonly requiredApprovals?: number;
        readonly requireCi?: boolean;
        readonly stamp: (body: string) => string;
        readonly assertClean: () => Promise<void>;
        readonly prepare: () => Promise<void>;
    };
    /** TAI-871: the paths a PR changes, read in the service's clone unless a test supplies them. */
    readonly changedPaths?: (pr: PullRequestRef) => Promise<readonly string[]>;
    readonly runClaude?: (prompt: string, options: HeadlessRunOptions) => Promise<HeadlessRunResult>;
    /** TAI-869: when set, the review run happens in a container made for it, and not in this process. */
    readonly reviewContainer?: ReviewContainer;
}

/** Why the ticket needs a person before anything runs: the stop checks, and a reviewer account that is not set up. */
export function yoloGate(w: YoloWiring): (task: DevTask) => Promise<readonly string[]> {
    return async (task) => {
        const reasons = [...(await yoloStopReasons({ workTracker: w.workTracker, docStore: w.docStore, spaceKey: w.spaceKey, projectKey: w.projectKey, taiDir: w.taiDir, email: w.email, ...(w.oneRun ? { oneRun: true } : {}) }, task))];
        const kind = w.gitHostKind ?? "github";
        const tokenVariable = REVIEWER_TOKEN_KEYS[kind];
        if (!w.reviewer.token || !w.reviewer.email || !w.reviewerHost) {
            reasons.push(`no automated reviewer account is configured (set ${tokenVariable} and TAI_REVIEWER_EMAIL)`);
        } else {
            const listed = await loadPrReviewers(w.docStore, { spaceKey: w.spaceKey, projectKey: w.projectKey, cacheRoot: null });
            const entry = listed.find((r) => r.email?.toLowerCase() === w.reviewer.email!.toLowerCase());
            if (!entry || !isEligibleReviewer(listed, entry)) reasons.push(`${w.reviewer.email} is not on the PR Reviewers page`);
            else if (!entry.automated) reasons.push(`${w.reviewer.email} is on the PR Reviewers page without the automated marker`);
            if (w.email && w.reviewer.email.toLowerCase() === w.email.toLowerCase()) reasons.push("the automated reviewer must be a different account from yours");
            // The token decides who posts the review, so ask the host whose it is, and compare that with the page and with the person.
            const account = await w.reviewerHost.getCurrentUser();
            const mine = await w.gitHost.getCurrentUser();
            if (sameAccount(account, mine)) reasons.push(`${tokenVariable} belongs to your own account, so the reviewer would be you`);
            else if (kind === "github") {
                // GitHub has no account id that matches an email, so the page names the account's login. Bitbucket signs in with the
                // reviewer's email and token as a pair, so the email is the account's name and there is no login to compare (TAI-824).
                if (!entry?.githubLogin) {
                    reasons.push(`${w.reviewer.email} has no GitHub login on PR Reviewers, which is how the reviewer account is recognised`);
                } else if (entry.githubLogin.toLowerCase() !== String(account.id).toLowerCase()) {
                    reasons.push(`${tokenVariable} belongs to ${account.id}, but ${w.reviewer.email} is listed on PR Reviewers as ${entry.githubLogin}`);
                }
            }
        }
        return reasons;
    };
}

function sameAccount(a: { readonly id: unknown }, b: { readonly id: unknown }): boolean {
    return String(a.id).toLowerCase() === String(b.id).toLowerCase();
}

async function locate(w: YoloWiring, task: DevTask): Promise<PullRequestRef | null> {
    const listed = await listOpenPullRequests(w.gitHost, w.repos);
    // TAI-650/828: the Dev key first, then the Story's PR, by the one shared lookup.
    return findTicketPullRequest(listed, task.issue.key, task.parent.key)?.pr ?? null;
}

/** The run for one ticket: build, review by a fresh reviewer run, decide, fix. */
export function yoloRun(w: YoloWiring): (task: DevTask) => Promise<DevTaskOutcome> {
    const baseRun = w.runClaude ?? runHeadlessClaude;
    // TAI-706: a run that ended on the usage limit is recorded once, with the step it was in, so the batch can pause instead of failing.
    const run = (stage: string | (() => Promise<string>)) => async (prompt: string, options: HeadlessRunOptions): Promise<HeadlessRunResult> => {
        const result = await baseRun(prompt, options);
        if (result.limit) w.limitLatch?.hit(result.limit, typeof stage === "string" ? stage : await stage());
        return result;
    };
    const handoff = pausedAwareHandoff(w.limitLatch, w.handoff, () => checkoutPosition(w.cwd), w.byService === true);
    // The PR is listed once per ticket; every later read of it is by id, and the head is always read the same way.
    const found = new Map<string, PullRequestRef>();
    let account: Promise<string> | undefined;
    const ownAccount = (): Promise<string> => (account ??= w.gitHost.getCurrentUser().then(
        (u) => String(u.id).toLowerCase(),
        (e: unknown) => ((account = undefined), Promise.reject(e)),
    ));
    const pullRequest = async (task: DevTask): Promise<PullRequestRef> => {
        const known = found.get(task.issue.key);
        if (known) return known;
        const pr = await locate(w, task);
        if (!pr) throw new Error("the PR is no longer open");
        found.set(task.issue.key, pr);
        return pr;
    };
    const liveHead = async (pr: PullRequestRef): Promise<string> => {
        const live = await w.gitHost.getPullRequest(pr.repo, pr.id);
        if (!live || live.state !== "open") throw new Error("the PR is no longer open");
        return live.sourceCommit;
    };
    const limits = limitStageTracker(w.gitHost, w.repos, { checkConfigured: w.checkConfigured });
    const deps: YoloDeps = {
        rounds: w.rounds,
        build: async (task) => {
            const readPause = async (key: IssueKey): Promise<boolean> => wasPausedOnLimit(w.workTracker, key, await checkoutPosition(w.cwd));
            const paused = await (w.pausedOnLimit ?? readPause)(task.issue.key);
            const resumeBranch = await resumeBranchFor(w.cwd, task.parent.key, paused);
            // A limit that ends the build run is recorded with whether the PR is already open, since a later run does not continue such a ticket.
            const stage = () => limits.stage(task);
            return run(stage)(buildDevPrompt(task.issue.key, w.cli, resumeBranch), { cwd: w.cwd, timeoutMs: w.timeoutMs });
        },
        headBefore: limits.read,
        findPullRequest: (task, headBefore) => findOpenPullRequest(w.gitHost, w.repos, task.issue.key, { checkConfigured: w.checkConfigured, storyKey: task.parent.key, headBefore }),
        review: async (task) => {
            const pr = await pullRequest(task);
            const headBefore = await liveHead(pr);
            const reviewerAccount = await w.reviewerHost!.getCurrentUser();
            // A decision the reviewer cast on this commit in an earlier, abandoned run is not this run's: this run must add one.
            const decisionsBefore = ownDecisionCount(await w.gitHost.listPullRequestActivity(pr.repo, pr.id), reviewerAccount);
            // Under the .tai directory, which is inside the run's working area and ignored by git, so the run may write it.
            await mkdir(w.taiDir, { recursive: true });
            const dir = await mkdtemp(path.join(w.taiDir, "yolo-review-"));
            const findingsPath = path.join(dir, "findings.json");
            // The Story's numbered criteria go into the prompt; a Story that cannot be read reviews as before, and the prompt says so.
            const criteria = await w.workTracker.getIssue(task.parent.key).then((story) => (story ? acceptanceCriteria(story.description) : null), () => null);
            // Only the git host identity is the reviewer's; the tracker and page reads stay on the person's own Jira email and token, a pair that matches.
            const reviewEnv = { ...reviewerHostEnv(w.gitHostKind ?? "github", w.reviewer.token, w.reviewer.email), [UNATTENDED_CHECK_ENV]: "1" };
            let boxed: ReviewContainerRun | null = null;
            try {
                try {
                    boxed = w.reviewContainer ? await w.reviewContainer.start({ sourceBranch: pr.sourceBranch, sourceCommit: headBefore, findingsDir: dir, extraEnv: reviewEnv }) : null;
                } catch (err) {
                    return { ok: false, reason: `the review container could not be started: ${err instanceof Error ? err.message : String(err)}` };
                }
                const ran = await run("review run")(buildReviewerPrompt({ repo: pr.repo, prId: String(pr.id), cli: w.cli, findingsPath, storyKey: task.parent.key, criteria }), {
                    cwd: w.cwd,
                    timeoutMs: w.timeoutMs,
                    env: reviewEnv,
                    ...(boxed ? { launch: boxed.launch } : {}),
                });
                if (!ran.ok) return { ok: false, reason: `the reviewer run did not finish: ${ran.summary}` };
                let raw: string;
                try {
                    raw = await readFile(findingsPath, "utf8");
                } catch {
                    return { ok: false, reason: `the reviewer run left no findings file. Last output:\n${ran.summary}` };
                }
                let findings;
                try {
                    findings = parseReviewFindings(raw);
                } catch (err) {
                    return { ok: false, reason: `the reviewer's findings could not be read: ${err instanceof Error ? err.message : String(err)}` };
                }
                // The findings, the decision and the PR must all be of the same commit: a push during the review, or a reviewer that read an older one, is not a review of this code.
                const head = await liveHead(pr);
                if (!sameCommitHash(head, headBefore)) return { ok: false, reason: `the PR moved from ${headBefore} to ${head} during the review` };
                if (!sameCommitHash(findings.reviewOf.commit, head)) return { ok: false, reason: `the review is of commit ${findings.reviewOf.commit}, but the PR is at ${head}` };
                if (findings.reviewOf.repo !== String(pr.repo) || findings.reviewOf.pr !== String(pr.id)) {
                    return { ok: false, reason: `the review is of ${findings.reviewOf.repo} PR ${findings.reviewOf.pr}, not ${pr.repo} PR ${pr.id}` };
                }
                const activity = await w.gitHost.listPullRequestActivity(pr.repo, pr.id);
                const decision = ownDecisionCount(activity, reviewerAccount) > decisionsBefore ? reviewDecisionOnHead(activity, reviewerAccount) : "none";
                return { ok: true, review: { findings, decision, head } };
            } finally {
                await boxed?.cleanup();
                await rm(dir, { recursive: true, force: true });
            }
        },
        fix: async (task, _prUrl, findings, round) => {
            const pr = await pullRequest(task);
            const slim = findings.map((f) => ({ severity: f.severity, title: f.title, file: f.file, ...(f.line !== undefined ? { line: f.line } : {}), issue: f.issue }));
            return run("fix run")(buildFixPrompt({ key: task.issue.key, repo: pr.repo, prId: String(pr.id), branch: pr.sourceBranch, cli: w.cli, roundsLeft: w.rounds - round, findings: slim }), { cwd: w.cwd, timeoutMs: w.timeoutMs });
        },
        unpushedOnCheckout: () => unpushedOnCheckout(w.cwd),
        unpushed: async (task) => unpushedCommits(w.cwd, (await pullRequest(task)).sourceBranch),
        // TAI-814, TAI-822: the decisions comments the run's own account (the building run's, not the reviewer's) has on the PR. The
        // account is read once, not on each count; the comments are read each time, since the count is of what was posted since.
        ownComments: async (task, _prUrl, findings) => {
            const pr = await pullRequest(task);
            const me = await ownAccount();
            return (await w.gitHost.listPullRequestComments(pr.repo, pr.id)).filter((c) => String(c.author.id).toLowerCase() === me && isDecisionsComment(c.body, findings)).length;
        },
        head: async (task) => liveHead(await pullRequest(task)),
        handoff,
        ...(w.finish && !w.afterApproved
            ? {
                  resolveConflict: async (task) => {
                      const pr = await pullRequest(task);
                      return run("conflict resolution run")(buildConflictPrompt({ key: task.issue.key, repo: pr.repo, prId: String(pr.id), branch: pr.sourceBranch, base: pr.destinationBranch, cli: w.cli }), { cwd: w.cwd, timeoutMs: w.timeoutMs });
                  },
              }
            : {}),
        ...(w.afterApproved
            ? { afterApproved: w.afterApproved }
            : w.finish
              ? {
                    afterApproved: finishApproved({
                        gitHost: w.gitHost,
                        workTracker: w.workTracker,
                        projectKey: w.projectKey,
                        pullRequest,
                        changedPaths: w.changedPaths ?? ((pr) => changedPaths(w.cwd, pr)),
                        checkCommand: w.finish.checkCommand,
                        ...(w.finish.requiredApprovals !== undefined ? { requiredApprovals: w.finish.requiredApprovals } : {}),
                        ...(w.finish.requireCi !== undefined ? { requireCi: w.finish.requireCi } : {}),
                        reviewer: () => w.reviewerHost!.getCurrentUser(),
                        stamp: w.finish.stamp,
                        assertClean: w.finish.assertClean,
                        prepare: w.finish.prepare,
                        verify: (task) => run("verification run")(buildVerifyPrompt({ key: task.parent.key, cli: w.cli }), { cwd: w.cwd, timeoutMs: w.timeoutMs, env: { [UNATTENDED_CHECK_ENV]: "1" } }),
                        handoff,
                        resolveConflicts: true,
                    }),
                }
              : {}),
    };
    return (task) => runYolo(task, deps);
}
