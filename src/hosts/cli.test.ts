import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    toHumanId,
    toIssueKey,
    toPageId,
    type CascadeWarning,
    type Comment,
    type HumanRef,
    type Issue,
    type IssueLink,
    type Page,
} from "../core/storage/interface.js";
import { DependencyRelation, Persona, retiredSubtaskRefusal, Status, StoryType, SubtaskType } from "../core/schema/story-schema.js";
import {
    normalizeStatusArg,
    parseReadyPersonaArg,
    parseIssueSearchFilter,
    parseIssueUpdatePatch,
    renderPullRequestComments,
    parsePageGetRef,
    resolveCreatePriority,
    resolveMergePersona,
    renderChangeNotes,
    renderIssueSearchResults,
    PERSONA_LESS_CREATE_WARNING,
    parsePersonaArg,
    tryResolveCreateAssignee,
    resolveNamedAssignee,
    renderGroomTurn,
    renderKickoffTurn,
    renderLinkedIssues,
    renderIssueDetail,
    renderCommentPosted,
    renderIssueRef,
    renderPageDetail,
    renderPageLinked,
    renderPageRef,
    renderReadyWork,
    renderPRReadyWork,
    FLAG_MARKER,
    renderCascadeWarnings,
    renderInitStepResult,
    renderInitStatus,
    createdSubtaskMapNote,
    reviewOfMismatch,
    extractActingPersona,
    actingPersonaOf,
    renderMergeRefused,
    actingHumanLabel,
    unlinkIssues,
    isHelpRequest,
    renderUsage,
    postReviewDecision,
    editPullRequest,
    type EditPullRequestDeps,
    postReviewFindings,
    gitPrActionNeedsRoster,
    type ReviewerHostAction,
    assertRosterAccess,
    resolvePrActionGitHost,
    REVIEWER_HOST_RESOLVERS,
    type ResolvedConfig,
} from "./cli.js";
import type { IssueFilter, IssueKey, WorkTracker } from "../core/storage/interface.js";
import type { GitHost } from "../core/git/interface.js";
import { loadPersonaConfig } from "../core/persona/config.js";
import { PersonaPermissionError } from "../core/persona/scoped-work-tracker.js";
import { isUnattendedCheck, runEnv, UNATTENDED_CHECK_ENV } from "../core/commands/headless-claude.js";
import type { InitState } from "../core/commands/target-init.js";

const AUTHOR: HumanRef = { id: toHumanId("del@example.com"), displayName: "Del", email: "del@example.com" };

function makeIssue(overrides: Partial<Issue> = {}): Issue {
    return {
        key: toIssueKey("TAI-1"),
        projectKey: "TAI",
        issueType: SubtaskType.Dev,
        summary: "A test issue",
        status: Status.ToDo,
        assignee: null,
        persona: null,
        labels: [],
        createdAt: "2026-08-28T00:00:00.000Z",
        updatedAt: "2026-08-28T00:00:00.000Z",
        comments: [],
        ...overrides,
    };
}

function makeComment(overrides: Partial<Comment> = {}): Comment {
    return {
        id: "c1",
        author: AUTHOR,
        body: "A comment.",
        createdAt: "2026-08-28T00:00:00.000Z",
        updatedAt: "2026-08-28T00:00:00.000Z",
        ...overrides,
    };
}

describe("renderPullRequestComments (TAI-383)", () => {
    const author = { id: toHumanId("acct-1"), displayName: "Del" };
    const comment = (id: string, body: string, createdAt: string, inline?: { path: string; line?: number }) => ({
        id,
        author,
        body,
        createdAt,
        updatedAt: createdAt,
        ...(inline ? { inline } : {}),
    });

    it("says so plainly when there are no comments, still telling the reader to confirm that is intended", () => {
        assert.match(renderPullRequestComments("126", []), /No comments on PR 126/);
    });

    it("lists EVERY comment in order with author, time and the full body, under a count", () => {
        const out = renderPullRequestComments("126", [
            comment("1", "first body\nsecond line", "2026-10-02T14:49:49Z"),
            comment("2", "another review", "2026-10-02T15:10:00Z"),
        ]);
        assert.match(out, /Comments on PR 126 \(2\)/);
        assert.ok(out.indexOf("first body") < out.indexOf("another review"));
        assert.match(out, /second line/);
        assert.match(out, /Del/);
        assert.match(out, /2026-10-02 14:49 UTC/);
    });

    it("normalizes a non-UTC timestamp to UTC instead of mislabeling local time as UTC (PR #127 review)", () => {
        const out = renderPullRequestComments("126", [comment("1", "x", "2026-10-02T16:49:49.500060+02:00")]);
        assert.match(out, /2026-10-02 14:49 UTC/);
    });

    it("keeps a Bitbucket-style +00:00 timestamp as is", () => {
        const out = renderPullRequestComments("126", [comment("1", "x", "2026-10-02T14:49:49.500060+00:00")]);
        assert.match(out, /2026-10-02 14:49 UTC/);
    });

    it("shows an unparseable timestamp as given rather than guessing", () => {
        assert.match(renderPullRequestComments("126", [comment("1", "x", "not-a-date")]), /not-a-date/);
    });

    it("labels an inline comment with its file and line", () => {
        const out = renderPullRequestComments("126", [comment("1", "bug", "2026-10-02T14:49:49Z", { path: "src/db.ts", line: 42 })]);
        assert.match(out, /src\/db\.ts:42/);
    });

    it("ends with the decision prompt: fix only if very minor, ticket, or skip with a reason; ask if review-worthy", () => {
        const out = renderPullRequestComments("126", [comment("1", "x", "2026-10-02T14:49:49Z")]);
        assert.match(out, /very minor/i);
        assert.match(out, /merge with force=true/);
        assert.match(out, /ticket/i);
        assert.match(out, /review-worthy/i);
        assert.match(out, /ask the human/i);
    });
});

describe("parseIssueUpdatePatch (TAI-372/379)", () => {
    it("maps the existing fields through unchanged", () => {
        assert.deepEqual(
            parseIssueUpdatePatch({ summary: "s", description: "d", persona: "developer", priority: "Low", component: "c", severity: "x" }),
            { summary: "s", description: "d", persona: "developer", priority: "Low", component: "c", severity: "x" }
        );
    });

    it("parent= becomes parentKey", () => {
        assert.deepEqual(parseIssueUpdatePatch({ parent: "TAI-370" }), { parentKey: "TAI-370" });
    });

    it("labels= is the whole list: comma-split, trimmed, empties dropped; an empty value clears", () => {
        assert.deepEqual(parseIssueUpdatePatch({ labels: "a, b ,,c" }), { labels: ["a", "b", "c"] });
        assert.deepEqual(parseIssueUpdatePatch({ labels: "" }), { labels: [] });
    });

    it("an empty parent= is rejected: detaching from an Epic is not supported", () => {
        assert.throws(() => parseIssueUpdatePatch({ parent: "" }), /parent=/);
    });

    it("rejects a key it does not know, so a typo like lables= is not silently ignored", () => {
        assert.throws(() => parseIssueUpdatePatch({ lables: "a" }), /lables/);
    });
});

describe("flagged= and flag markers (TAI-390)", () => {
    const noLinks = {
        workTracker: { getLinkedIssues: async () => [], getLinkedPages: async () => [] },
        docStore: { getPage: async () => null },
    };

    // TAI-749: a person cannot open a bare id, so a backend with web addresses has them printed.
    const links = {
        issue: (key: string) => `https://x.atlassian.net/browse/${key}`,
        page: (page: { id: string; spaceKey: string }) => `https://x.atlassian.net/wiki/spaces/${page.spaceKey}/pages/${page.id}`,
    };

    it("issue and page references print the backend's URL, and are unchanged without one (TAI-749)", () => {
        const issue = makeIssue();
        assert.ok(renderIssueRef(issue, links as never).endsWith(`\nhttps://x.atlassian.net/browse/${issue.key}`));
        assert.ok(!renderIssueRef(issue).includes("http"));
        const page = { id: "68747265", spaceKey: "TA", title: "Draft" } as never;
        assert.ok(renderPageRef("Page created", page, links as never).endsWith("\nspace: TA\nhttps://x.atlassian.net/wiki/spaces/TA/pages/68747265"));
        assert.equal(renderPageRef("Page created", page), "# Page created\n\n**Draft**\nid: 68747265\nspace: TA");
    });

    it("page link prints the page's title and both URLs, and falls back to the bare ids (TAI-749)", () => {
        const page = { id: "68747265", spaceKey: "TA", title: "Draft" } as never;
        assert.equal(
            renderPageLinked("68747265", "TAI-9", page, links as never),
            "# Page linked\n\nDraft (68747265) linked to TAI-9.\nPage: https://x.atlassian.net/wiki/spaces/TA/pages/68747265\nIssue: https://x.atlassian.net/browse/TAI-9",
        );
        assert.equal(renderPageLinked("68747265", "TAI-9", page), "# Page linked\n\nDraft (68747265) linked to TAI-9.");
        // The page could not be fetched: the issue's URL is still known, the page's is not.
        assert.equal(renderPageLinked("68747265", "TAI-9", null, links as never), "# Page linked\n\n68747265 linked to TAI-9.\nIssue: https://x.atlassian.net/browse/TAI-9\n(The page could not be read back, so its title and URL are not shown; the link itself was made.)");
    });

    it("page get shows the page's URL under the id line, and nothing extra without one (TAI-749)", () => {
        const page = { id: "68747265", spaceKey: "TA", title: "Draft", updatedAt: "2026-11-07", content: "Body", comments: [] } as never;
        const url = "https://x.atlassian.net/wiki/spaces/TA/pages/68747265";
        assert.equal(renderPageDetail(page, links as never), `# Draft\n\nid: 68747265 | space: TA | updated: 2026-11-07\n${url}\n\nBody\n\n## Comments (0)\n\n_(no comments)_`);
        assert.ok(!renderPageDetail(page).includes("http"));
    });

    it("issue get shows the issue's URL and each linked page with its URL (TAI-749)", async () => {
        const withPage = {
            workTracker: { getLinkedIssues: async () => [], getLinkedPages: async () => ["68747265"] },
            docStore: { getPage: async () => ({ id: "68747265", spaceKey: "TA", title: "Draft" }) },
            links,
        };
        const out = await renderIssueDetail(withPage as never, makeIssue());
        assert.match(out, /https:\/\/x\.atlassian\.net\/browse\/[A-Z]+-\d+/);
        assert.match(out, /- Draft \(id: 68747265, space: TA\) — https:\/\/x\.atlassian\.net\/wiki\/spaces\/TA\/pages\/68747265/);
        const bare = await renderIssueDetail({ ...withPage, links: undefined } as never, makeIssue());
        assert.ok(!bare.includes("http"), "no URL when the backend has none");
    });

    it("flagged=true/false parse to a boolean patch field", () => {
        assert.deepEqual(parseIssueUpdatePatch({ flagged: "true" }), { flagged: true });
        assert.deepEqual(parseIssueUpdatePatch({ flagged: "false" }), { flagged: false });
    });

    it("rejects any other flagged= value instead of guessing", () => {
        assert.throws(() => parseIssueUpdatePatch({ flagged: "yes" }), /flagged= must be true or false/);
        assert.throws(() => parseIssueUpdatePatch({ flagged: "" }), /flagged= must be true or false/);
    });

    it("issue get and issue search show the marker only on a flagged issue", async () => {
        const flagged = makeIssue({ flagged: true });
        const plain = makeIssue();
        assert.ok((await renderIssueDetail(noLinks, flagged)).includes(FLAG_MARKER));
        assert.ok(!(await renderIssueDetail(noLinks, plain)).includes(FLAG_MARKER));
        assert.ok(renderIssueSearchResults([flagged], { projectKey: "TAI" }).includes(FLAG_MARKER));
        assert.ok(!renderIssueSearchResults([plain], { projectKey: "TAI" }).includes(FLAG_MARKER));
    });
});

describe("renderReadyWork flagged view (TAI-390)", () => {
    const emptyResult = {
        ready: [],
        onHold: [],
        inProgress: [],
        unblockedSubtaskHints: [],
        readyToReview: [],
        readyToTest: [],
        readyToMerge: [], waitingToMerge: [],
        blockedBy: new Map(),
        staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [],
        assigneeSuggestions: new Map(),
    };

    it("a ready ticket with a suggestion shows 'needs an assignee' and the best candidate with the reason (TAI-419)", () => {
        const issue = makeIssue({ key: toIssueKey("TAI-5") });
        const out = renderReadyWork({
            ...emptyResult,
            ready: [issue],
            assigneeSuggestions: new Map([[issue.key, "Ann (worked on this Story (TAI-1))"]]),
        });
        assert.match(out, /TAI-5\*\*.*needs an assignee — suggest: Ann \(worked on this Story \(TAI-1\)\)/);
        assert.doesNotMatch(renderReadyWork({ ...emptyResult, ready: [issue] }), /needs an assignee/);
    });

    it("an In Progress Kickoff, a Ready one and a held one each say how their Approved: comments were made; others say nothing (TAI-500)", () => {
        const approved = (body: string) => makeIssue({ issueType: StoryType.Kickoff, status: Status.InProgress, comments: [makeComment({ body })] });
        const inProgress = approved("Approved: ok\n\nPosted via the TAI CLI as Perry (pm).");
        const out = renderReadyWork({ ...emptyResult, inProgress: [{ issue: { ...inProgress, key: toIssueKey("TAI-2") } }] });
        assert.match(out, /TAI-2\*\*.*— sign-off: Kickoff approval: .* through the TAI CLI as Perry \(pm\)/);

        const ready = renderReadyWork({ ...emptyResult, ready: [{ ...approved("Approved: ok"), key: toIssueKey("TAI-3"), status: Status.ToDo }] });
        assert.match(ready, /TAI-3\*\*.*— sign-off: Kickoff approval: .* directly/);

        const held = renderReadyWork({ ...emptyResult, onHold: [{ ...approved("Approved: ok"), key: toIssueKey("TAI-4"), flagged: true }] });
        assert.match(held, /TAI-4\*\*.*— sign-off: .* directly/);

        const plain = renderReadyWork({ ...emptyResult, ready: [makeIssue({ issueType: SubtaskType.Uat }), makeIssue({ key: toIssueKey("TAI-6"), issueType: StoryType.Story })] });
        assert.doesNotMatch(plain, /sign-off/);
    });

    it("has no On hold section when nothing is held", () => {
        assert.ok(!renderReadyWork({ ...emptyResult, ready: [makeIssue()] }).includes("On hold"));
    });

    it("lists held items in a numbered On hold section after Ready Work, with the latest comment's first line", () => {
        const out = renderReadyWork({
            ...emptyResult,
            ready: [makeIssue({ key: toIssueKey("TAI-1") })],
            onHold: [
                makeIssue({
                    key: toIssueKey("TAI-2"),
                    flagged: true,
                    comments: [makeComment({ body: "old" }), makeComment({ body: "\nWaiting on the vendor's API key.\nMore detail." })],
                }),
            ],
        });
        assert.ok(out.indexOf("## Ready Work") < out.indexOf("## On hold (flagged)"));
        assert.match(out, /1\. \*\*TAI-1\*\*/);
        assert.match(out, /2\. \*\*TAI-2\*\*.*🚩 flagged — latest comment: Waiting on the vendor's API key\./);
        assert.ok(!out.includes("More detail."));
        assert.match(out, /Reply with a number/);
    });

    it("a held item with no comments still renders (no reason shown)", () => {
        const out = renderReadyWork({ ...emptyResult, onHold: [makeIssue({ flagged: true })] });
        assert.match(out, /## On hold \(flagged\)/);
        assert.ok(!out.includes("latest comment"));
    });

    it("the In Progress heading is exactly 'In Progress', with no 'resume this' (TAI-567)", () => {
        const out = renderReadyWork({ ...emptyResult, inProgress: [{ issue: makeIssue({ status: Status.InProgress }) }] });
        assert.match(out, /^## In Progress$/m);
        assert.doesNotMatch(out, /resume this/);
    });

    it("a flagged In Progress item stays under In Progress with the marker", () => {
        const out = renderReadyWork({
            ...emptyResult,
            inProgress: [{ issue: makeIssue({ status: Status.InProgress, flagged: true }) }],
        });
        assert.match(out, /## In Progress/);
        assert.ok(out.includes(FLAG_MARKER));
        assert.ok(!out.includes("On hold"));
    });

    it("an In Progress Story that is not verified carries a short marker; a verified one does not (TAI-546, TAI-548)", () => {
        const story = makeIssue({ status: Status.InProgress, issueType: StoryType.Story });
        const flagged = renderReadyWork({ ...emptyResult, inProgress: [{ issue: story }], notVerified: new Set<IssueKey>([story.key]) });
        assert.match(flagged, /\(persona: [^)]*\) ⚠️ not verified\s*$/m);
        assert.doesNotMatch(flagged, /run `verify/);
        const plain = renderReadyWork({ ...emptyResult, inProgress: [{ issue: story }] });
        assert.ok(!plain.includes("not verified"));
    });

    it("lists a not-verified Story under a numbered Ready to verify section that names /tai-verify (TAI-548)", () => {
        const story = makeIssue({ key: toIssueKey("TAI-7"), summary: "Finish the thing", status: Status.InProgress, issueType: StoryType.Story });
        const out = renderReadyWork({ ...emptyResult, inProgress: [{ issue: story }], notVerified: new Set<IssueKey>([story.key]) });
        assert.match(out, /^## Ready to verify$/m);
        assert.match(out, /^2\. \*\*TAI-7\*\* \[story\] Finish the thing — verify it with `\/tai-verify TAI-7`$/m);
    });

    it("has no Ready to verify section when nothing is not verified, and counts only the not-verified ones (TAI-548)", () => {
        const done = makeIssue({ key: toIssueKey("TAI-7"), status: Status.InProgress, issueType: StoryType.Story });
        const other = makeIssue({ key: toIssueKey("TAI-8"), status: Status.InProgress, issueType: StoryType.Story });
        assert.ok(!renderReadyWork({ ...emptyResult, inProgress: [{ issue: done }] }).includes("Ready to verify"));
        const out = renderReadyWork({
            ...emptyResult,
            inProgress: [{ issue: done }, { issue: other }],
            notVerified: new Set<IssueKey>([other.key]),
        });
        assert.match(out, /tai-verify TAI-8`/);
        assert.doesNotMatch(out, /tai-verify TAI-7`/);
    });

    it("Ready to verify shares one counter with the other sections: it continues after Ready Work and before the PR sections (TAI-548)", () => {
        const story = makeIssue({ key: toIssueKey("TAI-7"), status: Status.InProgress, issueType: StoryType.Story });
        const ready = makeIssue({ key: toIssueKey("TAI-9"), status: Status.ToDo });
        const out = renderReadyWork({ ...emptyResult, inProgress: [{ issue: story }], ready: [ready], notVerified: new Set<IssueKey>([story.key]) });
        assert.match(out, /^1\. \*\*TAI-7\*\*.*not verified$/m);
        assert.match(out, /^2\. \*\*TAI-9\*\*/m);
        assert.match(out, /^3\. \*\*TAI-7\*\* .*tai-verify/m);
    });

    it("an In Progress line carries no local-history note (TAI-490: nothing wrote the file it came from)", () => {
        const out = renderReadyWork({ ...emptyResult, inProgress: [{ issue: makeIssue({ status: Status.InProgress }) }] });
        assert.match(out, /## In Progress/);
        assert.ok(!/local (session )?history/.test(out));
    });
});

describe("parseIssueSearchFilter", () => {
    it("defaults to the given projectKey when none is passed in fields", () => {
        assert.deepEqual(parseIssueSearchFilter({}, "TAI"), { projectKey: "TAI" });
    });

    it("an explicit projectKey field overrides the default", () => {
        assert.deepEqual(parseIssueSearchFilter({ projectKey: "OTHER" }, "TAI"), { projectKey: "OTHER" });
    });

    it("splits status/type on commas", () => {
        const filter = parseIssueSearchFilter({ status: "To Do,In Progress", type: "dev,bug" }, "TAI");
        assert.deepEqual(filter.statuses, ["To Do", "In Progress"]);
        assert.deepEqual(filter.issueTypes, ["dev", "bug"]);
    });

    it("passes through persona/parent/updatedSince/limit", () => {
        const filter = parseIssueSearchFilter(
            { persona: "developer", parent: "TAI-1", updatedSince: "2026-01-01", limit: "200" },
            "TAI"
        );
        assert.equal(filter.persona, "developer");
        assert.equal(filter.parentKey, "TAI-1");
        assert.equal(filter.updatedSince, "2026-01-01");
        assert.equal(filter.limit, 200);
    });

    it("omits a field entirely when not given -- unfiltered on that axis, not narrowed", () => {
        const filter = parseIssueSearchFilter({}, "TAI");
        assert.equal("statuses" in filter, false);
        assert.equal("issueTypes" in filter, false);
        assert.equal("limit" in filter, false);
    });
});

describe("resolveCreatePriority", () => {
    it("an explicit priority always wins, regardless of the parent's priority", () => {
        assert.equal(resolveCreatePriority("Low", SubtaskType.Dev, "High"), "Low");
    });

    it("an explicit priority wins even with no parent priority available", () => {
        assert.equal(resolveCreatePriority("Low", SubtaskType.Dev, undefined), "Low");
    });

    it("inherits the parent's priority for a subtask when none was given explicitly", () => {
        assert.equal(resolveCreatePriority(undefined, SubtaskType.Dev, "High"), "High");
    });

    it("resolves to undefined (Jira's own default) when neither an explicit nor a parent priority exists", () => {
        assert.equal(resolveCreatePriority(undefined, SubtaskType.Dev, undefined), undefined);
    });

    it("does NOT inherit for a Story/Bug/Spike -- only actual subtask issue types", () => {
        assert.equal(resolveCreatePriority(undefined, StoryType.Story, "High"), undefined);
        assert.equal(resolveCreatePriority(undefined, StoryType.Bug, "High"), undefined);
        assert.equal(resolveCreatePriority(undefined, "epic", "High"), undefined);
    });
});

describe("parsePageGetRef", () => {
    it("parses an id=<PAGE-ID> first argument as the by-id form", () => {
        assert.deepEqual(parsePageGetRef("id=12345", undefined), { id: toPageId("12345") });
    });

    it("parses <SPACE-KEY> <TITLE> as the by-space-and-title form", () => {
        assert.deepEqual(parsePageGetRef("TA", "Persona Roster"), { spaceKey: "TA", title: "Persona Roster" });
    });

    it("returns null when neither id= nor a title is given -- caller's job to error", () => {
        assert.equal(parsePageGetRef("TA", undefined), null);
    });
});

describe("renderIssueSearchResults", () => {
    it("renders \"No matches.\" for an empty result set, without a limit-hit warning", () => {
        const out = renderIssueSearchResults([], { projectKey: "TAI" });
        assert.match(out, /No matches\./);
        assert.doesNotMatch(out, /Hit the search limit/);
    });

    it("renders each issue's key/type/status/summary, persona, parent, and description", () => {
        const issue = makeIssue({
            key: toIssueKey("TAI-99"),
            issueType: StoryType.Bug,
            status: Status.InProgress,
            summary: "Something broke",
            persona: Persona.Developer,
            parentKey: toIssueKey("TAI-9"),
            description: "The actual broken behavior.",
        });
        const out = renderIssueSearchResults([issue], { projectKey: "TAI" });
        assert.match(out, /## TAI-99 \[bug\] In Progress — Something broke/);
        assert.match(out, /Persona: developer/);
        assert.match(out, /Parent: TAI-9/);
        assert.match(out, /The actual broken behavior\./);
    });

    it("falls back to a placeholder for a missing description", () => {
        const out = renderIssueSearchResults([makeIssue()], { projectKey: "TAI" });
        assert.match(out, /_\(no description\)_/);
    });

    it("includes the filter's scope line (status/type/persona/parent/updatedSince) when given", () => {
        const out = renderIssueSearchResults([], {
            projectKey: "TAI",
            statuses: [Status.ToDo],
            issueTypes: [SubtaskType.Dev],
            persona: Persona.Developer,
            parentKey: toIssueKey("TAI-1"),
            updatedSince: "2026-01-01",
        });
        assert.match(out, /status: To Do/);
        assert.match(out, /type: dev/);
        assert.match(out, /persona: developer/);
        assert.match(out, /parent: TAI-1/);
        assert.match(out, /updatedSince: 2026-01-01/);
    });

    it("warns when the result count hits the effective limit (explicit or default)", () => {
        const issues = [makeIssue({ key: toIssueKey("TAI-1") }), makeIssue({ key: toIssueKey("TAI-2") })];
        const hit = renderIssueSearchResults(issues, { projectKey: "TAI", limit: 2 });
        assert.match(hit, /Hit the search limit \(2\)/);

        const notHit = renderIssueSearchResults(issues, { projectKey: "TAI", limit: 3 });
        assert.doesNotMatch(notHit, /Hit the search limit/);
    });

    it("counts rows the backend skipped as unreadable toward the limit hint (TAI-405)", () => {
        const one = [makeIssue({ key: toIssueKey("TAI-1") })];
        assert.doesNotMatch(renderIssueSearchResults(one, { projectKey: "TAI", limit: 2 }), /Hit the search limit/);
        assert.match(renderIssueSearchResults(one, { projectKey: "TAI", limit: 2 }, 1), /Hit the search limit \(2\)/);
    });
});

describe("renderLinkedIssues", () => {
    it("renders \"None.\" when both directions are empty", () => {
        assert.equal(renderLinkedIssues([], []), "None.");
    });

    it("renders outgoing links with an arrow-right and incoming with an arrow-left", () => {
        const outgoing: readonly IssueLink[] = [{ relation: DependencyRelation.DependsOn, key: toIssueKey("TAI-2") }];
        const incoming: readonly IssueLink[] = [{ relation: DependencyRelation.RelatesTo, key: toIssueKey("TAI-3") }];
        const out = renderLinkedIssues(outgoing, incoming);
        assert.match(out, /- depends-on → TAI-2 \(outgoing\)/);
        assert.match(out, /- relates-to ← TAI-3 \(incoming\)/);
    });
});

describe("renderIssueDetail", () => {
    it("renders full detail: description, comments, linked issues, linked pages", async () => {
        const issue = makeIssue({
            key: toIssueKey("TAI-42"),
            summary: "A fully-linked ticket",
            description: "Full description text.",
            persona: Persona.Pm,
            priority: "High",
            labels: ["a", "b"],
            comments: [makeComment({ body: "First comment." })],
        });
        const page: Page = {
            id: toPageId("100"),
            spaceKey: "TA",
            title: "Linked Page",
            content: "content",
            createdAt: "2026-08-28T00:00:00.000Z",
            updatedAt: "2026-08-28T00:00:00.000Z",
            comments: [],
        };

        const out = await renderIssueDetail(
            {
                workTracker: {
                    getLinkedIssues: async (_key, _relation, direction) =>
                        direction === "outgoing" ? [{ relation: DependencyRelation.DependsOn, key: toIssueKey("TAI-1") }] : [],
                    getLinkedPages: async () => [toPageId("100")],
                },
                docStore: { getPage: async () => page },
            },
            issue
        );

        assert.match(out, /# Issue TAI-42/);
        assert.match(out, /Full description text\./);
        assert.match(out, /### Del — 2026-08-28T00:00:00\.000Z \(comment id: [^)]+\)\n\nFirst comment\./);
        assert.match(out, /depends-on → TAI-1 \(outgoing\)/);
        assert.match(out, /- Linked Page \(id: 100, space: TA\)/);
    });

    it("flags a linked page id that no longer resolves as MISSING, not silently dropped", async () => {
        const out = await renderIssueDetail(
            {
                workTracker: {
                    getLinkedIssues: async () => [],
                    getLinkedPages: async () => [toPageId("gone")],
                },
                docStore: { getPage: async () => null },
            },
            makeIssue()
        );
        assert.match(out, /\*\*MISSING\*\* — linked page id gone no longer exists/);
    });

    it("renders placeholders for no comments and no linked pages", async () => {
        const out = await renderIssueDetail(
            {
                workTracker: { getLinkedIssues: async () => [], getLinkedPages: async () => [] },
                docStore: { getPage: async () => null },
            },
            makeIssue()
        );
        assert.match(out, /_\(no comments\)_/);
        assert.match(out, /## Linked pages\n\nNone\./);
    });
});

describe("renderChangeNotes (TAI-285 ADR)", () => {
    it("returns undefined for an empty list -- nothing worth mentioning", () => {
        assert.equal(renderChangeNotes([]), undefined);
    });

    it("renders a mild note for a 'content' severity change", () => {
        const out = renderChangeNotes([{ key: toIssueKey("TAI-1"), severity: "content", fields: ["summary"] }]);
        assert.match(out!, /TAI-1/);
        assert.match(out!, /summary changed/);
        assert.doesNotMatch(out!, /⚠️/);
    });

    it("renders a prominent warning for a 'structural' severity change, telling the persona to confirm with the human", () => {
        const out = renderChangeNotes([{ key: toIssueKey("TAI-1"), severity: "structural", fields: ["status"] }]);
        assert.match(out!, /⚠️/);
        assert.match(out!, /TAI-1/);
        assert.match(out!, /status/);
        assert.match(out!, /confirm with the human/);
    });

    it("names the specific field(s) that changed, not a generic list of every possible cause (PR #85 review)", () => {
        const out = renderChangeNotes([{ key: toIssueKey("TAI-1"), severity: "structural", fields: ["assignee"] }]);
        assert.match(out!, /assignee/);
        assert.doesNotMatch(out!, /status\/priority/);
    });

    it("names multiple changed fields together, comma-separated", () => {
        const out = renderChangeNotes([{ key: toIssueKey("TAI-1"), severity: "structural", fields: ["status", "priority"] }]);
        assert.match(out!, /status, priority/);
    });

    it("names 'relationship' when that's the field that changed", () => {
        const out = renderChangeNotes([{ key: toIssueKey("TAI-1"), severity: "structural", fields: ["relationship"] }]);
        assert.match(out!, /relationship/);
    });

    it("renders one line per note when both the subtask and parent changed", () => {
        const out = renderChangeNotes([
            { key: toIssueKey("TAI-1"), severity: "content", fields: ["description"] },
            { key: toIssueKey("TAI-100"), severity: "structural", fields: ["status"] },
        ]);
        const lines = out!.split("\n");
        assert.equal(lines.length, 2);
        assert.match(lines[0]!, /TAI-1/);
        assert.match(lines[1]!, /⚠️ TAI-100/);
    });
});

describe("renderCascadeWarnings", () => {
    it("renders nothing for undefined or an empty array", () => {
        assert.equal(renderCascadeWarnings(undefined), "");
        assert.equal(renderCascadeWarnings([]), "");
    });

    it("renders one line per warning, each naming the key and reason", () => {
        const warnings: readonly CascadeWarning[] = [
            { key: toIssueKey("TAI-253"), reason: "TAI-253 has no Assignee." },
            { key: toIssueKey("TAI-9"), reason: "some other rejection" },
        ];
        const out = renderCascadeWarnings(warnings);
        assert.match(out, /⚠️ Cascade warning: TAI-253 — TAI-253 has no Assignee\./);
        assert.match(out, /⚠️ Cascade warning: TAI-9 — some other rejection/);
    });
});

describe("resolveMergePersona (TAI-314/315/316)", () => {
    class FakeWorkTracker implements Pick<WorkTracker, "search" | "getIssue"> {
        constructor(
            private readonly issues: readonly Issue[]
        ) {}

        async search(filter: IssueFilter): Promise<readonly Issue[]> {
            return this.issues.filter(
                (i) =>
                    (!filter.parentKey || i.parentKey === filter.parentKey) &&
                    (!filter.issueTypes || filter.issueTypes.includes(i.issueType))
            );
        }

        async getIssue(key: IssueKey): Promise<Issue | null> {
            return this.issues.find((i) => i.key === key) ?? null;
        }
    }

    it("a non-test-tier issue resolves via its own persona field, unchanged", async () => {
        const dev = makeIssue({ key: toIssueKey("TAI-312"), issueType: SubtaskType.Dev, persona: Persona.Developer });
        const wt = new FakeWorkTracker([dev]);
        assert.equal(await resolveMergePersona(wt, "TAI", dev), Persona.Developer);
    });

    it("a test-tier subtask with no parentKey resolves via its own persona field (defensive)", async () => {
        const testTier = makeIssue({ key: toIssueKey("TAI-313"), issueType: SubtaskType.IntegrationTest, persona: Persona.Tester });
        const wt = new FakeWorkTracker([testTier]);
        assert.equal(await resolveMergePersona(wt, "TAI", testTier), Persona.Tester);
    });

    it("a test-tier subtask resolves via its sibling Dev subtask's persona, not its own", async () => {
        const story = makeIssue({ key: toIssueKey("TAI-304"), issueType: StoryType.Bug, persona: Persona.Pm });
        const dev = makeIssue({
            key: toIssueKey("TAI-312"),
            issueType: SubtaskType.Dev,
            persona: Persona.Developer,
            parentKey: story.key,
        });
        const testTier = makeIssue({
            key: toIssueKey("TAI-313"),
            issueType: SubtaskType.IntegrationTest,
            persona: Persona.Tester,
            parentKey: story.key,
        });
        const wt = new FakeWorkTracker([story, dev, testTier]);
        assert.equal(await resolveMergePersona(wt, "TAI", testTier), Persona.Developer);
    });

    it("a Database subtask resolves via its sibling Dev subtask's persona, since the DBA cannot merge (TAI-614)", async () => {
        const story = makeIssue({ key: toIssueKey("TAI-604"), issueType: StoryType.Story, persona: Persona.Pm });
        const dev = makeIssue({ key: toIssueKey("TAI-612"), issueType: SubtaskType.Dev, persona: Persona.Developer, parentKey: story.key });
        const database = makeIssue({ key: toIssueKey("TAI-613"), issueType: SubtaskType.Database, persona: Persona.Dba, parentKey: story.key });
        const wt = new FakeWorkTracker([story, dev, database]);
        assert.equal(await resolveMergePersona(wt, "TAI", database), Persona.Developer);
    });

    it("falls back to the parent Story's own persona when no sibling Dev subtask exists", async () => {
        const story = makeIssue({ key: toIssueKey("TAI-304"), issueType: StoryType.Bug, persona: Persona.Pm });
        const testTier = makeIssue({
            key: toIssueKey("TAI-313"),
            issueType: SubtaskType.SystemTest,
            persona: Persona.Tester,
            parentKey: story.key,
        });
        const wt = new FakeWorkTracker([story, testTier]);
        assert.equal(await resolveMergePersona(wt, "TAI", testTier), Persona.Pm);
    });

    it("falls back to the test-tier subtask's own persona when neither a sibling Dev nor the parent resolves one", async () => {
        const testTier = makeIssue({
            key: toIssueKey("TAI-313"),
            issueType: SubtaskType.E2ETest,
            persona: Persona.Tester,
            parentKey: toIssueKey("TAI-999"), // parent not in the fake's issue set at all
        });
        const wt = new FakeWorkTracker([testTier]);
        assert.equal(await resolveMergePersona(wt, "TAI", testTier), Persona.Tester);
    });
});

describe("renderInitStepResult heading (TAI-377)", () => {
    it("defaults to `# init <step>`, which the individual init actions keep using", () => {
        assert.match(renderInitStepResult("claude-md", true, "Wrote CLAUDE.md."), /^# init claude-md\n/);
    });

    it("takes an optional display label for a step that now covers more than its key says", () => {
        const out = renderInitStepResult("claude-md", true, "Wrote both.", false, "claude-md + gemini-md");
        assert.match(out, /^# init claude-md \+ gemini-md\n/);
    });
});

describe("renderInitStepResult / renderInitStatus (TAI-349)", () => {
    it("renderInitStepResult appends the next-step hint only when ok AND fullyInitialized", () => {
        const bare = renderInitStepResult("env", true, "Wrote .env.");
        assert.doesNotMatch(bare, /Perry/);

        const midway = renderInitStepResult("claude-md", true, "Wrote CLAUDE.md.", false);
        assert.doesNotMatch(midway, /Perry/);

        const done = renderInitStepResult("claude-md", true, "Wrote CLAUDE.md.", true);
        assert.match(done, /Perry/);
        assert.match(done, /Kickoff Story/);
    });

    it("renderInitStepResult never appends the hint on failure, even if fullyInitialized is somehow true", () => {
        const failed = renderInitStepResult("jira", false, "Missing issue types.", true);
        assert.doesNotMatch(failed, /Perry/);
    });

    it("renderInitStatus reports the project's rules file without making it part of setup (TAI-516)", () => {
        const state: InitState = { version: 1, steps: {} };
        assert.doesNotMatch(renderInitStatus(state), /project-context/);
        const text = renderInitStatus(state, { state: "missing", path: "/repo/project-context.md" });
        assert.match(text, /Not part of setup:\n\n- \[ \] project-context\.md — none yet\. Optional: `.* init project-context`/);
    });

    it("renderInitStatus appends the next-step hint only once every step is done", () => {
        const incomplete: InitState = {
            version: 1,
            steps: { jira: { at: "2026-01-01T00:00:00Z", detail: "ok" } },
        };
        assert.doesNotMatch(renderInitStatus(incomplete), /Perry/);

        const complete: InitState = {
            version: 1,
            steps: {
                jira: { at: "2026-01-01T00:00:00Z", detail: "ok" },
                confluence: { at: "2026-01-01T00:00:00Z", detail: "ok" },
                bitbucket: { at: "2026-01-01T00:00:00Z", detail: "ok" },
                env: { at: "2026-01-01T00:00:00Z", detail: "ok" },
                "claude-md": { at: "2026-01-01T00:00:00Z", detail: "ok" },
            },
        };
        assert.match(renderInitStatus(complete), /Perry/);
    });
});

describe("PERSONA_LESS_CREATE_WARNING (TAI-409)", () => {
    it("names the ticket and the command that fixes it", () => {
        const w = PERSONA_LESS_CREATE_WARNING("TAI-9");
        assert.match(w, /TAI-9 was created with NO persona/);
        assert.match(w, /issue update TAI-9 persona=<PERSONA>/);
    });
});

describe("persona= validation and create-time assignment safety (TAI-409 review)", () => {
    it("parsePersonaArg accepts every real persona id and rejects a typo, naming the valid values", () => {
        for (const id of ["analyst", "pm", "architect", "ux-designer", "developer", "dba", "code-reviewer", "tester", "devops"]) {
            assert.equal(parsePersonaArg(id), id);
        }
        assert.throws(() => parsePersonaArg("developr"), /Unknown persona "developr"\. Expected one of: analyst \(/);
    });

    it("issue update and issue search reject a bad persona= too, instead of passing it through", () => {
        assert.throws(() => parseIssueUpdatePatch({ persona: "nope" }), /Unknown persona/);
        assert.throws(() => parseIssueSearchFilter({ persona: "nope" }, "TAI"), /Unknown persona/);
        assert.deepEqual(parseIssueUpdatePatch({ persona: "pm" }), { persona: "pm" });
    });

    it("tryResolveCreateAssignee passes the resolved assignee through", async () => {
        const human = { id: toHumanId("a@b.c"), displayName: "A" };
        assert.deepEqual(await tryResolveCreateAssignee(async () => ({ assignee: human, candidates: [human] })), {
            assignee: human,
            note: undefined,
        });
        assert.deepEqual(await tryResolveCreateAssignee(async () => ({ assignee: null, candidates: [] })), {
            assignee: undefined,
            note: undefined,
        });
    });

    it("tryResolveCreateAssignee turns a roster failure into an unassigned create with a note, never a throw", async () => {
        const result = await tryResolveCreateAssignee(async () => {
            throw new Error('Persona Roster page "Persona Roster" not found');
        });
        assert.equal(result.assignee, undefined);
        assert.match(result.note!, /Created UNASSIGNED/);
        assert.match(result.note!, /Persona Roster page/);
    });
});

describe("resolveNamedAssignee (TAI-421)", () => {
    const del = { id: toHumanId("acct-1"), displayName: "Del", email: "del@example.com" };

    it("resolves the named person to the real identity", async () => {
        assert.deepEqual(await resolveNamedAssignee(async (e) => (e === "del@example.com" ? del : null), "del@example.com"), {
            assignee: del,
            note: undefined,
        });
    });

    it("a name that resolves to nobody still lets the ticket be created, unassigned, with a note", async () => {
        const r = await resolveNamedAssignee(async () => null, "ghost@example.com");
        assert.equal(r.assignee, undefined);
        assert.match(r.note!, /Created UNASSIGNED: no Jira user found for "ghost@example\.com"/);
    });

    it("a failed lookup is also non-fatal for the create", async () => {
        const r = await resolveNamedAssignee(async () => {
            throw new Error("network down");
        }, "del@example.com");
        assert.equal(r.assignee, undefined);
        assert.match(r.note!, /could not look up "del@example\.com" \(network down\)/);
    });
});

describe("renderKickoffTurn (TAI-450)", () => {
    it("is the persona heading, her instructions, a --- separator, then the briefing, in that order", () => {
        const out = renderKickoffTurn({ displayName: "Perry", id: "pm", prompt: "# Perry\n\nBe the PM." }, "# Kickoff briefing\n\n## Existing Epics");
        assert.match(out, /^# Persona: Perry \(pm\)/);
        assert.ok(out.indexOf("Be the PM.") < out.indexOf("---"));
        assert.ok(out.indexOf("---") < out.indexOf("# Kickoff briefing"));
    });
});

describe("renderGroomTurn (TAI-395)", () => {
    it("opens with the persona heading, then her instructions, a separator and the briefing, exactly like a work turn", () => {
        const out = renderGroomTurn({ displayName: "Perry", id: "pm", prompt: "# Perry\n\nBe the PM." }, "# Grooming briefing\n\n## 1. x");
        assert.equal(out, "# Persona: Perry (pm)\n\n# Perry\n\nBe the PM.\n\n---\n\n# Grooming briefing\n\n## 1. x");
    });
});

describe("the 'ready for your review' line names review-prep with the PR's real repo and id (TAI-430)", () => {
    const candidate = {
        pullRequest: { id: "9", repo: "ws/repo", url: "https://bitbucket.org/ws/repo/pull-requests/9", sourceBranch: "TAI-1-x", destinationBranch: "master" },
    } as never;

    it("renderReadyWork points the review line at git-pr review-prep", () => {
        const out = renderReadyWork({
            ready: [], onHold: [], inProgress: [], unblockedSubtaskHints: [], readyToReview: [candidate], readyToTest: [], readyToMerge: [], waitingToMerge: [],
            blockedBy: new Map(), staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [], assigneeSuggestions: new Map(),
        });
        assert.match(out, /git-pr review-prep ws\/repo 9/);
        assert.doesNotMatch(out, /git-pr review <REPO> approve/);
    });

    it("renderPRReadyWork (pr-ready) does too", () => {
        const out = renderPRReadyWork({ readyToReview: [candidate], readyToMerge: [], waitingToMerge: [] } as never);
        assert.match(out, /git-pr review-prep ws\/repo 9/);
        assert.doesNotMatch(out, /git-pr review <REPO> approve/);
    });
});

describe("a re-review line says so, names both commits and the diff between them (TAI-563)", () => {
    const pullRequest = { id: "9", repo: "ws/repo", url: "https://bitbucket.org/ws/repo/pull-requests/9", sourceBranch: "TAI-1-x", destinationBranch: "master" };
    const mark = (reReview: unknown) => ({ pullRequest, reReview }) as never;
    const render = (c: never) => ({
        pr: renderPRReadyWork({ readyToReview: [c], readyToMerge: [], waitingToMerge: [] } as never),
        ready: renderReadyWork({
            ready: [], onHold: [], inProgress: [], unblockedSubtaskHints: [], readyToReview: [c], readyToTest: [], readyToMerge: [], waitingToMerge: [],
            blockedBy: new Map(), staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [], assigneeSuggestions: new Map(),
        }),
    });

    it("an approval or request for changes before the new commit: says which, and gives git diff old..new", () => {
        for (const [decision, said] of [["approved", /you approved at old111/], ["changesRequested", /you requested changes at old111/]] as const) {
            const out = render(mark({ decision, commit: "new999", since: "old111" }));
            for (const text of [out.pr, out.ready]) {
                assert.match(text, /re-review/);
                assert.match(text, said);
                assert.match(text, /now new999/);
                assert.match(text, /git diff old111\.\.new999/);
                assert.match(text, /git-pr review-prep ws\/repo 9/);
            }
        }
    });

    it("an unknown old commit names only the new one, and says so", () => {
        const text = render(mark({ decision: "approved", commit: "new999", since: null })).pr;
        assert.match(text, /re-review/);
        assert.match(text, /new999/);
        assert.doesNotMatch(text, /git diff/);
    });

    it("a history that could not be read says that instead of guessing", () => {
        const text = render(mark({ decision: "approved", commit: "new999", since: null, unreadable: true })).pr;
        assert.match(text, /re-review/);
        assert.match(text, /could not be read/);
        assert.doesNotMatch(text, /git diff/);
    });

    it("a first review has no re-review mark", () => {
        const text = render({ pullRequest } as never).pr;
        assert.doesNotMatch(text, /re-review/);
    });
});

describe("the 'Ready to close' section (TAI-569)", () => {
    const base = {
        ready: [], onHold: [], inProgress: [], unblockedSubtaskHints: [], readyToReview: [], readyToTest: [], readyToMerge: [], waitingToMerge: [],
        blockedBy: new Map(), staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [], assigneeSuggestions: new Map(),
    };
    const verifiedComment = { id: "1", author: { id: "u", displayName: "U" }, body: "Verified: all 5 criteria met\n\n* AC-1 met", createdAt: "x", updatedAt: "x" };
    const done = makeIssue({ key: toIssueKey("TAI-7"), issueType: StoryType.Story, summary: "A finished story", status: Status.InProgress, comments: [verifiedComment] as never });
    const working = makeIssue({ key: toIssueKey("TAI-8"), issueType: StoryType.Story, summary: "Still being built", status: Status.InProgress });
    const withClose = { ...base, inProgress: [{ issue: done }, { issue: working }], readyToClose: new Set<IssueKey>([done.key]) };

    it("moves a verified, finished Story out of In Progress into its own numbered section after 'Ready to verify'", () => {
        const out = renderReadyWork({ ...withClose, notVerified: new Set<IssueKey>([working.key]) });
        const inProgress = out.slice(out.indexOf("## In Progress"), out.indexOf("## Ready to close"));
        assert.match(inProgress, /\*\*TAI-8\*\*/, "real in-flight work stays");
        assert.doesNotMatch(inProgress, /TAI-7/, "the finished Story is no longer under In Progress");
        const closeSection = out.slice(out.indexOf("## Ready to close"));
        assert.ok(out.indexOf("## Ready to verify") < out.indexOf("## Ready to close"), "after Ready to verify");
        assert.match(closeSection, /\*\*TAI-7\*\* \[story\] A finished story/);
    });

    it("shows the first line of the Verified: comment and tells how picking it closes the ticket", () => {
        const out = renderReadyWork(withClose);
        const line = out.split("\n").find((l) => l.includes("**TAI-7**") && l.includes("Verified: all 5 criteria met"))!;
        assert.ok(line, "the line carries the Verified: comment's first line");
        assert.match(line, /close it with `issue transition TAI-7 Done`/);
    });

    it("keeps the markers an In Progress line carries: a flagged or blocked ticket does not read as a plain close-it line", () => {
        const flagged = makeIssue({ key: toIssueKey("TAI-7"), issueType: StoryType.Story, summary: "A finished story", status: Status.InProgress, flagged: true, comments: [verifiedComment] as never });
        const out = renderReadyWork({
            ...base,
            inProgress: [{ issue: flagged }],
            readyToClose: new Set<IssueKey>([flagged.key]),
            blockedBy: new Map([[flagged.key, [toIssueKey("TAI-99")]]]),
        });
        const line = out.split("\n").find((l) => l.includes("**TAI-7**"))!;
        assert.ok(line.includes(FLAG_MARKER), "the flagged marker is kept");
        assert.match(line, /TAI-99/, "the blocker is named");
    });

    it("numbers it on the shared counter, and prints no section when nothing is ready to close", () => {
        const out = renderReadyWork(withClose);
        assert.match(out, /1\. \*\*TAI-8\*\*/);
        assert.match(out, /2\. \*\*TAI-7\*\*/);
        const none = renderReadyWork({ ...base, inProgress: [{ issue: working }] });
        assert.doesNotMatch(none, /Ready to close/);
    });

    it("is not part of the bare /tai-pr list", () => {
        const out = renderPRReadyWork({ readyToReview: [], readyToMerge: [], waitingToMerge: [] } as never);
        assert.doesNotMatch(out, /Ready to close/);
    });
});

describe("the 'approved PRs waiting' section (TAI-564)", () => {
    const waiting = {
        issueKey: "TAI-9",
        pullRequest: { id: "9", repo: "ws/repo", url: "https://bitbucket.org/ws/repo/pull-requests/9", sourceBranch: "TAI-1-x", destinationBranch: "master" },
        blockers: ["Needs 1 approval on the current commit (abc); has 0. del approved before the latest changes, which does not count.", "Test tier TAI-5 (integration-test) is To Do, not Done."],
    };
    const mergeReady = {
        issueKey: "TAI-8",
        pullRequest: { id: "8", repo: "ws/repo", url: "https://bitbucket.org/ws/repo/pull-requests/8", sourceBranch: "b", destinationBranch: "master" },
    };

    it("both lists show it after 'ready to merge', numbered on the shared counter, with each blocker and no merge command", () => {
        const prOut = renderPRReadyWork({ readyToReview: [], readyToMerge: [mergeReady], waitingToMerge: [waiting] } as never);
        const readyOut = renderReadyWork({
            ready: [], onHold: [], inProgress: [], unblockedSubtaskHints: [], readyToReview: [], readyToTest: [], readyToMerge: [mergeReady], waitingToMerge: [waiting],
            blockedBy: new Map(), staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [], assigneeSuggestions: new Map(),
        } as never);
        for (const out of [prOut, readyOut]) {
            assert.match(out, /## Approved PRs waiting on something/);
            assert.match(out, /1\. \*\*TAI-8\*\*/, "the merge-ready line is first");
            assert.match(out, /2\. \*\*TAI-9\*\*/, "the waiting line continues the counter");
            assert.match(out, /Needs 1 approval on the current commit/);
            assert.match(out, /Test tier TAI-5 \(integration-test\) is To Do, not Done\./);
            const waitingLine = out.split("\n").find((l) => l.startsWith("2."))!;
            assert.doesNotMatch(waitingLine, /git-pr merge/);
        }
    });

    it("prints no waiting section when nothing is waiting, and a waiting PR alone is not 'nothing ready'", () => {
        const none = renderPRReadyWork({ readyToReview: [], readyToMerge: [], waitingToMerge: [] } as never);
        assert.doesNotMatch(none, /waiting on something/);
        assert.match(none, /Nothing ready for you/);
        const only = renderPRReadyWork({ readyToReview: [], readyToMerge: [], waitingToMerge: [waiting] } as never);
        assert.match(only, /waiting on something/);
        assert.doesNotMatch(only, /Nothing ready for you/);
    });
});

describe("renderReadyWork unblocked-subtask hints (TAI-373)", () => {
    const base = {
        ready: [],
        onHold: [],
        inProgress: [],
        unblockedSubtaskHints: [],
        readyToReview: [],
        readyToTest: [],
        readyToMerge: [], waitingToMerge: [],
        blockedBy: new Map(),
        staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [],
        assigneeSuggestions: new Map(),
    };
    const kickoff = makeIssue({ key: toIssueKey("EXA-2"), persona: "pm" as never, status: Status.InProgress });

    it("names the unblocked types, the command and the owner, and drops 'Nothing is currently ready'", () => {
        const out = renderReadyWork({
            ...base,
            unblockedSubtaskHints: [{ story: kickoff, types: [SubtaskType.Requirements, SubtaskType.UxDesign] }],
        });
        assert.match(out, /1\. \*\*EXA-2\*\*: Requirements and UxDesign are unblocked -- run \/tai-work EXA-2 \(Perry\)/);
        assert.doesNotMatch(out, /Nothing is currently ready to start/);
        assert.match(out, /Reply with a number/);
    });

    it("a single type reads 'is unblocked'; three read 'A, B and C'", () => {
        const one = renderReadyWork({ ...base, unblockedSubtaskHints: [{ story: kickoff, types: [SubtaskType.EpicReview] }] });
        assert.match(one, /EpicReview is unblocked/);
        const three = renderReadyWork({
            ...base,
            unblockedSubtaskHints: [{ story: kickoff, types: [SubtaskType.EpicReview, SubtaskType.Requirements, SubtaskType.UxDesign] }],
        });
        assert.match(three, /EpicReview, Requirements and UxDesign are unblocked/);
    });

    it("hints are numbered after Ready Work items on the shared counter", () => {
        const out = renderReadyWork({
            ...base,
            ready: [makeIssue({ key: toIssueKey("TAI-1") })],
            unblockedSubtaskHints: [{ story: kickoff, types: [SubtaskType.Requirements] }],
        });
        assert.match(out, /1\. \*\*TAI-1\*\*/);
        assert.match(out, /2\. \*\*EXA-2\*\*/);
        assert.ok(out.indexOf("## Ready Work") < out.indexOf("## Subtasks ready to create"));
    });

    it("with no hints and nothing ready, the empty message is unchanged", () => {
        assert.match(renderReadyWork(base), /Nothing is currently ready to start\./);
        assert.ok(!renderReadyWork(base).includes("Subtasks ready to create"));
    });
});

describe("extractActingPersona (TAI-477)", () => {
    it("takes a leading --as <persona> off the arguments", () => {
        assert.deepEqual(extractActingPersona(["--as", "pm", "issue", "create", "TAI", "story", "S"]), {
            actingPersona: "pm",
            args: ["issue", "create", "TAI", "story", "S"],
        });
    });

    it("accepts --as=<persona> too", () => {
        assert.deepEqual(extractActingPersona(["--as=code-reviewer", "git-pr", "comments", "r"]), {
            actingPersona: "code-reviewer",
            args: ["git-pr", "comments", "r"],
        });
    });

    it("leaves the arguments alone when there is no --as", () => {
        assert.deepEqual(extractActingPersona(["issue", "get", "TAI-1"]), { actingPersona: undefined, args: ["issue", "get", "TAI-1"] });
    });

    it("only reads --as in the leading position, so a comment body containing it is untouched", () => {
        assert.deepEqual(extractActingPersona(["issue", "comment", "TAI-1", "--as", "pm"]), {
            actingPersona: undefined,
            args: ["issue", "comment", "TAI-1", "--as", "pm"],
        });
    });

    it("rejects a missing or malformed persona id", () => {
        assert.throws(() => extractActingPersona(["--as"]), /--as needs a persona id/);
        assert.throws(() => extractActingPersona(["--as=Not A Persona", "issue"]), /not a persona id/);
    });
});

describe("actingPersonaOf (TAI-475)", () => {
    it("pairs a built-in persona id with its display name", () => {
        assert.deepEqual(actingPersonaOf({ actingPersona: "tester" }), { id: "tester", displayName: "Tessa" });
    });

    it("uses the id itself for a persona with no built-in name, and is undefined when none was named", () => {
        assert.deepEqual(actingPersonaOf({ actingPersona: "release-manager" }), { id: "release-manager", displayName: "release-manager" });
        assert.equal(actingPersonaOf({}), undefined);
    });
});

describe("renderMergeRefused (TAI-462)", () => {
    it("says nothing was merged, lists every unmet rule, and names the override and when to use it", () => {
        const out = renderMergeRefused(["Needs 1 approval on the current commit (abc); has 0.", "Test tier TAI-5 (integration-test) is In Progress, not Done."], "developer");
        assert.match(out, /^# Merge refused \(as developer\)/);
        assert.match(out, /Nothing was merged/);
        assert.match(out, /- Needs 1 approval on the current commit \(abc\); has 0\./);
        assert.match(out, /- Test tier TAI-5/);
        assert.match(out, /force=true/);
        assert.match(out, /only when the human says so/);
    });
});

describe("createdSubtaskMapNote (TAI-479): when issue create prints the subtask-map note", () => {
    const key = toIssueKey("TAI-1");
    const parent = (issueType: string) => ({ issueType }) as never;
    const neverFetch = async (): Promise<never> => assert.fail("must not fetch the parent");

    it("prints nothing for a subtask type its parent's type lists", async () => {
        assert.equal(await createdSubtaskMapNote({ issueType: SubtaskType.Dev, parentKey: key }, parent(StoryType.Story), neverFetch), null);
    });

    it("prints the note for a subtask type its parent's type does not list", async () => {
        const note = await createdSubtaskMapNote({ issueType: SubtaskType.Triage, parentKey: key }, parent(StoryType.Story), neverFetch);
        assert.match(note ?? "", /^Note: a "triage" subtask is not one of the types expected under a story/);
    });

    it("prints the note for a subtask created directly under an Epic", async () => {
        const note = await createdSubtaskMapNote({ issueType: SubtaskType.Dev, parentKey: key }, parent("epic"), neverFetch);
        assert.match(note ?? "", /created directly under an Epic/);
    });

    it("uses a parent the caller already read, and does not fetch it again", async () => {
        // Also the "read and not found" case: null is an answer, not a reason to fetch.
        assert.equal(await createdSubtaskMapNote({ issueType: SubtaskType.Triage, parentKey: key }, null, neverFetch), null);
    });

    it("fetches the parent by its key when the caller has not read it (priority= was given)", async () => {
        const fetched: string[] = [];
        const note = await createdSubtaskMapNote({ issueType: SubtaskType.Triage, parentKey: key }, undefined, async (k) => {
            fetched.push(k);
            return parent(StoryType.Story);
        });
        assert.deepEqual(fetched, ["TAI-1"]);
        assert.match(note ?? "", /not one of the types expected under a story/);
    });

    it("never needs the parent for a story-level ticket or a ticket with no parent", async () => {
        assert.equal(await createdSubtaskMapNote({ issueType: StoryType.Story, parentKey: key }, undefined, neverFetch), null);
        assert.equal(await createdSubtaskMapNote({ issueType: SubtaskType.Dev }, undefined, neverFetch), null);
    });

    it("prints nothing when the parent cannot be fetched", async () => {
        const failing = async (): Promise<never> => Promise.reject(new Error("tracker down"));
        assert.equal(await createdSubtaskMapNote({ issueType: SubtaskType.Triage, parentKey: key }, undefined, failing), null);
    });
});

describe("reviewOfMismatch (TAI-527): findings are posted only on the PR they review", () => {
    it("is null when the repo and PR match, ignoring the repo's letter case", () => {
        assert.equal(reviewOfMismatch({ repo: "Acme/Widgets", pr: "12" }, "acme/widgets", "12"), null);
    });

    it("names both PRs and says nothing was posted when they differ", () => {
        const reason = reviewOfMismatch({ repo: "acme/widgets", pr: "12" }, "acme/widgets", "13")!;
        assert.match(reason, /review acme\/widgets PR 12, not acme\/widgets PR 13\. Nothing was posted\./);
        assert.ok(reviewOfMismatch({ repo: "acme/other", pr: "12" }, "acme/widgets", "12"));
    });
});

describe("actingHumanLabel (TAI-585)", () => {
    it("names the account, then the email that matched the PR Reviewers page", () => {
        assert.equal(actingHumanLabel({ displayName: "delmayhak-coder", email: "del@mayhak.com" }), "delmayhak-coder (del@mayhak.com)");
        assert.equal(actingHumanLabel({ displayName: "del@mayhak.com", email: "del@mayhak.com" }), "del@mayhak.com");
        assert.equal(actingHumanLabel({ displayName: "Del" }), "Del");
    });
});

describe("the 'Design done, nothing implements it' section (TAI-602)", () => {
    const base = {
        ready: [], onHold: [], inProgress: [], unblockedSubtaskHints: [], readyToReview: [], readyToTest: [], readyToMerge: [], waitingToMerge: [],
        blockedBy: new Map(), staleLivingDocs: [], notVerified: new Set<IssueKey>(), readyToClose: new Set<IssueKey>(), designWithoutDev: [], assigneeSuggestions: new Map(),
    };

    it("lists the Story and the Done design subtask as a numbered action naming /tai-work", () => {
        const story = makeIssue({ key: toIssueKey("ABC-70"), issueType: StoryType.Story, summary: "Sites schema", status: Status.InProgress });
        const design = makeIssue({ key: toIssueKey("ABC-68"), issueType: SubtaskType.Database, summary: "Schema", status: Status.Done });
        const out = renderReadyWork({ ...base, designWithoutDev: [{ design, story }] });
        assert.match(out, /## Design done, nothing implements it/);
        assert.match(out, /1\. \*\*ABC-70\*\* Sites schema — ABC-68 \[database\] is Done and no Dev exists under it or its Epic -- run \/tai-work ABC-70/);
        assert.doesNotMatch(out, /Nothing is currently ready to start/);
    });

    it("prints no section without one", () => {
        assert.doesNotMatch(renderReadyWork(base), /Design done/);
    });
});

describe("normalizeStatusArg (TAI-611)", () => {
    it("treats the British Cancelled as Canceled, in any case", () => {
        for (const typed of ["Cancelled", "cancelled", "CANCELLED", "Canceled", "canceled", " Cancelled "]) {
            assert.equal(normalizeStatusArg(typed), Status.Canceled, typed);
        }
    });

    it("matches every other status case-insensitively, to TAI's own spelling", () => {
        assert.equal(normalizeStatusArg("done"), Status.Done);
        assert.equal(normalizeStatusArg("in progress"), Status.InProgress);
        assert.equal(normalizeStatusArg("TO DO"), Status.ToDo);
        assert.equal(normalizeStatusArg("In Review"), Status.InReview);
        assert.equal(normalizeStatusArg("backlog"), Status.Backlog);
    });

    it("returns an unknown word unchanged, so the backend still refuses it with its own message", () => {
        assert.equal(normalizeStatusArg("Finished"), "Finished");
        assert.equal(normalizeStatusArg("Cancel"), "Cancel");
        assert.equal(normalizeStatusArg(""), "");
    });

    it("applies to the status filter of issue search", () => {
        const filter = parseIssueSearchFilter({ status: "cancelled,done,To Do" }, "TAI");
        assert.deepEqual(filter.statuses, [Status.Canceled, Status.Done, Status.ToDo]);
    });
});

describe("persona= accepts short names (TAI-618)", () => {
    it("parsePersonaArg resolves an alias to the persona id, in any case", () => {
        assert.equal(parsePersonaArg("db"), Persona.Dba);
        assert.equal(parsePersonaArg("UX"), Persona.UxDesigner);
        assert.equal(parsePersonaArg("reviewer"), Persona.CodeReviewer);
    });

    it("issue update and issue search resolve an alias too", () => {
        assert.equal(parseIssueUpdatePatch({ persona: "dev" }).persona, Persona.Developer);
        assert.equal(parseIssueSearchFilter({ persona: "ops" }, "TAI").persona, Persona.DevOps);
    });
});

describe("parseReadyPersonaArg (TAI-615)", () => {
    it("passes no filter through and accepts a valid persona id", () => {
        assert.equal(parseReadyPersonaArg(undefined), undefined);
        assert.equal(parseReadyPersonaArg("developer"), Persona.Developer);
    });

    it("refuses an unknown persona, naming it and the valid ids, instead of crashing later", () => {
        assert.throws(() => parseReadyPersonaArg("nonsense"), /Unknown persona "nonsense"\. Expected one of: .*developer \(dev, eng, engineer\)/);
    });

    it("accepts a persona's short name (TAI-618)", () => {
        assert.equal(parseReadyPersonaArg("dev"), Persona.Developer);
        assert.equal(parseReadyPersonaArg("QA"), Persona.Tester);
    });
});

describe("unlinkIssues (issue unlink)", () => {
    function trackerRemoving(result: boolean) {
        const calls: unknown[][] = [];
        return {
            calls,
            workTracker: {
                async removeLink(...args: unknown[]) {
                    calls.push(args);
                    return result;
                },
            },
        };
    }

    it("removes the link with the same argument order as issue link", async () => {
        const { calls, workTracker } = trackerRemoving(true);
        const out = await unlinkIssues(workTracker, "depends-on", "TAI-11", "TAI-10");
        assert.deepEqual(calls, [["TAI-11", DependencyRelation.DependsOn, "TAI-10"]]);
        assert.match(out, /^# Link removed/);
    });

    it("says so, and reports nothing removed, when there is no such link", async () => {
        const { workTracker } = trackerRemoving(false);
        const out = await unlinkIssues(workTracker, "relates-to", "TAI-1", "TAI-2");
        assert.match(out, /^# No such link/);
        assert.match(out, /nothing changed/);
    });

    it("rejects an unknown relation before touching the tracker", async () => {
        const { calls, workTracker } = trackerRemoving(true);
        await assert.rejects(unlinkIssues(workTracker, "blocks", "TAI-1", "TAI-2"), /Unknown relation "blocks"/);
        assert.deepEqual(calls, []);
    });
});

describe("renderUsage (TAI-704)", () => {
    it("treats no command, help, --help and -h as a request for the help, and nothing else", () => {
        for (const ok of [undefined, "help", "--help", "-h"]) assert.equal(isHelpRequest(ok), true, String(ok));
        for (const no of ["work", "helpp", "--project", ""]) assert.equal(isHelpRequest(no), false, no);
    });

    it("puts each command on its own line, grouped, with a short description", () => {
        const out = renderUsage();
        assert.match(out, /^Usage: tai <command> \[args\]/);
        for (const group of ["Work", "Planning", "Tickets, pages, PRs", "Setup"]) assert.match(out, new RegExp(`^${group}$`, "m"));
        assert.match(out, /^ {2}verify <STORY-KEY> +Check a Story's work/m);
        assert.ok(out.split("\n").every((l) => l.length <= 100), "no line is long enough to wrap in a terminal");
    });

    it("lists every subcommand the CLI dispatches", () => {
        const source = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
        const dispatched = [...source.matchAll(/if \(subcommand === "([a-z-]+)"\)/g)].map((m) => m[1]);
        assert.ok(dispatched.length >= 15, "found the dispatch branches");
        const out = renderUsage();
        for (const name of dispatched) assert.match(out, new RegExp(`^  ${name}[ \\n]`, "m"), `${name} is missing from the help`);
    });
});

describe("git-pr review and comment-findings refuse a PR that is no longer open (TAI-728)", () => {
    const findings = JSON.stringify({
        reviewOf: { repo: "acme/widgets", pr: "7", commit: "abc123def456" },
        overview: "A small change.",
        coverage: { filesRead: ["a.ts"], commandsRun: [], claimsVerified: [], notChecked: "Everything else." },
        findings: [{ severity: "suggestion", category: "Style", title: "Naming", file: "a.ts", line: 3, issue: "Rename it." }],
        leaning: "approve",
        leaningReason: "Fine.",
    });
    const human = { id: toHumanId("bob"), displayName: "Bob", email: "bob@example.com" } as HumanRef;

    /** A host whose PR 7 has the given state. Every call is recorded; a call that writes to the PR is listed in `writes`. */
    function fakeHost(state: string) {
        const writes: string[] = [];
        const pr = { id: "7", repo: "acme/widgets", state, sourceCommit: "abc123", sourceBranch: "b", destinationBranch: "main" };
        const host = new Proxy({} as Record<string, unknown>, {
            get: (_t, name: string) => {
                if (name === "getPullRequest") return async () => pr;
                return async () => {
                    writes.push(name);
                    return { id: "1", body: "" };
                };
            },
        });
        return { host: host as unknown as Parameters<typeof postReviewDecision>[0]["gitHost"], writes };
    }
    const config = { taiRoot: "/nonexistent/tai-root", actingPersona: undefined } as Parameters<typeof postReviewDecision>[0]["config"];

    for (const state of ["merged", "declined"]) {
        it(`git-pr review on a ${state} PR throws the refusal and posts nothing`, async () => {
            const { host, writes } = fakeHost(state);
            await assert.rejects(postReviewDecision({ gitHost: host, currentHuman: human, config }, "acme/widgets", ["7", "requestChanges"]), new RegExp(`^Error: Not posted: PR 7 is ${state}`));
            assert.deepEqual(writes, []);
        });

        it(`git-pr comment-findings on a ${state} PR throws the refusal and posts nothing`, async () => {
            const { host, writes } = fakeHost(state);
            await assert.rejects(postReviewFindings({ gitHost: host, currentHuman: human, config }, "acme/widgets", ["7", findings]), new RegExp(`^Error: Not posted: PR 7 is ${state}`));
            assert.deepEqual(writes, []);
        });
    }

    it("git-pr review on an open PR is not refused for being closed (the check is what refuses, not the fake)", async () => {
        const { host, writes } = fakeHost("open");
        await postReviewDecision({ gitHost: host, currentHuman: human, config }, "acme/widgets", ["7", "requestChanges"]);
        assert.deepEqual(writes, ["reviewPullRequest"]);
    });
});

describe("which git-pr actions need the PR Reviewers roster (TAI-812)", () => {
    const ACTIONS: readonly ReviewerHostAction[] = ["render-findings", "review-prep", "review", "comment", "comment-findings", "unapprove"];

    it("a plain comment does not, so a Developer run can post its decisions", () => {
        assert.equal(gitPrActionNeedsRoster("comment"), false);
    });

    it("every other action that resolves the reviewer host still does", () => {
        for (const action of ACTIONS.filter((a) => a !== "comment")) {
            assert.equal(gitPrActionNeedsRoster(action), true, action);
        }
    });

    const unlisted = { id: toHumanId("bob"), displayName: "Bob", email: "bob@example.com" } as HumanRef;
    const listed = { id: toHumanId("reba"), displayName: "Reba", email: "reba@example.com" } as HumanRef;
    const roster = [{ ...listed }];

    it("an unrostered human can comment, and the roster is not even loaded", async () => {
        let loaded = 0;
        await assertRosterAccess("comment", unlisted, "bob@example.com", async () => (loaded++, roster));
        assert.equal(loaded, 0);
    });

    it("an unrostered human is still refused for every other action, with the roster message", async () => {
        for (const action of ACTIONS.filter((a) => a !== "comment")) {
            await assert.rejects(assertRosterAccess(action, unlisted, "bob@example.com", async () => roster), new RegExp(`bob@example\\.com is not on the "PR Reviewers" roster.*git-pr ${action}`), action);
        }
    });

    it("a rostered human passes every action", async () => {
        for (const action of ACTIONS) await assertRosterAccess(action, listed, "reba@example.com", async () => roster);
    });

    it("a mistyped action is a compile error, and every action has its own resolver", () => {
        // The check is the typecheck, not a run: the wrong call is wrapped and never invoked, and the `typeof` assert only keeps
        // `wrong` in use. Do not delete the directive or the wrapper; without the directive the file stops compiling.
        // @ts-expect-error "reveiw" is not a ReviewerHostAction; the typecheck fails if this stops being an error
        const wrong = () => resolvePrActionGitHost({} as ResolvedConfig, "reveiw");
        assert.equal(typeof wrong, "function");
        assert.deepEqual(Object.keys(REVIEWER_HOST_RESOLVERS).sort(), [...ACTIONS].sort());
    });
});

describe("renderCommentPosted (issue comment output, TAI-833)", () => {
    const comment = (id: string, body: string) => ({ id, author: AUTHOR, body, createdAt: "t", updatedAt: "t" }) as never;

    it("names the new comment's id in the heading", () => {
        const out = renderCommentPosted("TAI-1", { comment: comment("11570", "Short.\n\nPosted via the TAI CLI."), replaced: false }, "Short.");
        assert.match(out, /^# Comment added to TAI-1 \(comment id: 11570\)\n\nShort\./);
        assert.doesNotMatch(out, /Note:/);
    });

    it("a replaced hand-off names its id too, and a failed edit says so", () => {
        const replaced = renderCommentPosted("TAI-1", { comment: comment("7", "Handoff: x"), replaced: true }, "Handoff: x");
        assert.match(replaced, /^# Hand-off comment updated on TAI-1 \(comment id: 7\)/);
        const failed = renderCommentPosted("TAI-1", { comment: comment("8", "Handoff: y"), replaced: false, editFailure: "not yours" }, "Handoff: y");
        assert.match(failed, /\(comment id: 8\)\n\n_The existing hand-off comment could not be edited \(not yours\)/);
    });

    it("the wall-of-text note carries the real id in its rewrite command, not a placeholder", () => {
        const wall = "word ".repeat(120);
        const out = renderCommentPosted("TAI-1", { comment: comment("11570", wall), replaced: false }, wall);
        assert.match(out, /Rewrite it with `issue comment-edit TAI-1 11570 …`/);
        assert.doesNotMatch(out, /<COMMENT-ID>/);
    });
});

describe("git-pr edit (TAI-848)", () => {
    const url = "https://example.test/pr/7";

    function setup(state = "open") {
        const updates: unknown[] = [];
        const pr = { id: "7", repo: "acme/widgets", state, title: "TAI-1 - TAI-2 - old", url };
        const gitHost = {
            getPullRequest: async () => pr,
            updatePullRequest: async (_r: unknown, _i: unknown, input: object) => (updates.push(input), { ...pr, ...input }),
        } as unknown as GitHost;
        const issue = { key: "TAI-2", issueType: "dev", parentKey: "TAI-1", persona: "developer" };
        const deps = {
            gitHost,
            workTracker: { search: async () => [issue], getRemoteLinks: async () => [{ url }], getIssue: async () => issue },
            projectKey: "TAI",
            loadPersona: (id: string) => loadPersonaConfig({ getPage: async () => null, search: async () => [] } as never, id, { spaceKey: "TAI" }),
        } as unknown as EditPullRequestDeps;
        return { deps, updates };
    }

    it("changes the description for the ticket's persona", async () => {
        const { deps, updates } = setup();
        await editPullRequest(deps, "acme/widgets", ["7", "description=fixed"]);
        assert.deepEqual(updates, [{ description: "fixed" }]);
    });

    it("lets every PR-owning persona edit and refuses the Code Reviewer", async () => {
        for (const actingPersona of ["developer", "pm", "architect", "tester", "dba"]) {
            const { deps, updates } = setup();
            await editPullRequest({ ...deps, actingPersona }, "acme/widgets", ["7", "description=x"]);
            assert.equal(updates.length, 1, actingPersona);
        }
        const { deps, updates } = setup();
        await assert.rejects(editPullRequest({ ...deps, actingPersona: "code-reviewer" }, "acme/widgets", ["7", "description=x"]), PersonaPermissionError);
        assert.deepEqual(updates, []);
    });

    it("finds a PR linked to a Feasibility subtask, which the merge lookup's type list leaves out", async () => {
        const { deps, updates } = setup();
        const issue = { key: "TAI-2", issueType: "feasibility", parentKey: "TAI-1", persona: "architect" };
        const workTracker = {
            search: async (filter: IssueFilter) => (!filter.issueTypes || filter.issueTypes.includes("feasibility" as never) ? [issue] : []),
            getRemoteLinks: async () => [{ url: "https://example.test/pr/7" }],
            getIssue: async () => issue,
        } as unknown as EditPullRequestDeps["workTracker"];
        await editPullRequest({ ...deps, workTracker }, "acme/widgets", ["7", "description=x"]);
        assert.equal(updates.length, 1);
    });

    it("retitles the ticket's link with the PR, and only for a title change", async () => {
        const { deps, updates } = setup();
        const linked: unknown[][] = [];
        const workTracker = { ...deps.workTracker, createRemoteLink: async (...args: unknown[]) => void linked.push(args) } as unknown as EditPullRequestDeps["workTracker"];
        await editPullRequest({ ...deps, workTracker }, "acme/widgets", ["7", "description=x"]);
        assert.deepEqual(linked, []);
        await editPullRequest({ ...deps, workTracker }, "acme/widgets", ["7", "title=TAI-1 - TAI-2 - new"]);
        assert.deepEqual(updates.at(-1), { title: "TAI-1 - TAI-2 - new" });
        assert.deepEqual(linked, [["TAI-2", "https://example.test/pr/7", "TAI-1 - TAI-2 - new"]]);
    });

    it("asks for every matching ticket when looking for the PR's link, not the first page", async () => {
        const { deps } = setup();
        const filters: IssueFilter[] = [];
        const search = deps.workTracker.search;
        const workTracker = { ...deps.workTracker, search: async (f: IssueFilter) => (filters.push(f), search(f)) } as unknown as EditPullRequestDeps["workTracker"];
        await editPullRequest({ ...deps, workTracker }, "acme/widgets", ["7", "description=x"]);
        assert.equal(filters[0]?.exhaustive, true);
    });

    it("is refused in an unattended review or verification run, before anything is read or written (TAI-851)", async () => {
        const { deps, updates } = setup();
        await assert.rejects(editPullRequest({ ...deps, unattendedCheck: true }, "acme/widgets", ["7", "description=x"]), /unattended review or verification run/);
        assert.deepEqual(updates, []);
    });

    it("reads the mark a checking run is started with, and the dispatch passes it on", () => {
        assert.equal(isUnattendedCheck(runEnv({ [UNATTENDED_CHECK_ENV]: "1" })), true);
        assert.equal(isUnattendedCheck({}), false);
        assert.match(readFileSync(new URL("./cli.ts", import.meta.url), "utf8"), /unattendedCheck: isUnattendedCheck\(\),/);
    });

    it("refuses a title that drops the ticket prefix, a closed PR, and bad arguments", async () => {
        const { deps, updates } = setup();
        await assert.rejects(editPullRequest(deps, "acme/widgets", ["7", "title=new"]), /should start with/);
        await assert.rejects(editPullRequest(setup("merged").deps, "acme/widgets", ["7", "description=x"]), /only an open PR/);
        await assert.rejects(editPullRequest(deps, "acme/widgets", ["7"]), /needs title=/);
        await assert.rejects(editPullRequest(deps, "acme/widgets", ["7", "body=x"]), /takes title=/);
        await assert.rejects(editPullRequest(deps, "acme/widgets", ["description=x"]), /Usage/);
        assert.deepEqual(updates, []);
    });
});

describe("issue create refuses the retired code-review type (TAI-676 AC-1)", () => {
    for (const type of ["code-review", "CodeReview"]) it(`exits non-zero with the refusal for ${type}, before any backend is reached`, () => {
        const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
        // The CLI runs from an empty folder, so neither this checkout's `.env` nor its `.tai` folder decides the
        // outcome (a checkout with them reached for the tracker before the guard; CI, with neither, stopped at a
        // missing variable). Placeholder settings let the config load finish; the site does not resolve, so if the
        // guard moved below ticket creation the run would fail with a different error instead of the refusal.
        const cwd = mkdtempSync(join(tmpdir(), "tai-retired-"));
        const tsx = import.meta.resolve("tsx");
        const result = spawnSync(
            process.execPath,
            ["--import", tsx, cli, "issue", "create", "TAIT", type, "probe", "parent=TAIT-1"],
            {
                cwd,
                env: {
                    PATH: process.env["PATH"] ?? "",
                    HOME: tmpdir(),
                    TAI_PROJECT_KEY: "TAIT",
                    TAI_SPACE_KEY: "TAIT",
                    TAI_JIRA_SITE_URL: "https://jira.invalid",
                    TAI_JIRA_EMAIL: "probe@example.invalid",
                    TAI_JIRA_API_TOKEN: "probe-placeholder",
                    TAI_HUMAN_ID: "probe@example.invalid",
                },
                encoding: "utf8",
            }
        );
        assert.notEqual(result.status, 0);
        assert.ok((result.stderr + result.stdout).includes(retiredSubtaskRefusal(SubtaskType.CodeReview)!));
    });
});
