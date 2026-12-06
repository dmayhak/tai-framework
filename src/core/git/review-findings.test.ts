import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
    parseReviewFindings,
    renderReviewFindings,
    renderFindingsNextSteps,
    renderFindingsPreview,
    selectInlineFindings,
    isInlineEligible,
    renderInlineComment,
    claimGivesHow,
    coverageNotes,
    unreadChangedFiles,
    raisesNoIssue,
    LARGE_DIFF_LINES,
    searchesBranch,
    approvalOfUnpreparedCommit,
    reviewDecisionRefusal,
    reviewOfClosedPullRequestRefusal,
    sameCommitHash,
    hashFindings,
    unrenderedFindingsRefusal,
    unrenderedDecisionRefusal,
    SHOW_THE_HUMAN_REMINDER,
    type ReviewFinding,
    type ReviewFindings,
    type ReviewManifest,
} from "./review-findings.js";

const validFindings: ReviewFindings = {
    reviewOf: { repo: "acme/widgets", pr: "7", commit: "abc123def456" },
    overview: "Small, well-scoped change.",
    coverage: {
        filesRead: ["src/db.ts"],
        commandsRun: ["npm test", "git grep -n find_user origin/feature/x"],
        claimsVerified: ["The query is parameterized: read src/db.ts line 42, it is not."],
        notChecked: "The migration files; I did not run the linter.",
    },
    findings: [
        {
            severity: "critical",
            category: "Security",
            title: "SQL injection",
            file: "src/db.ts",
            line: 42,
            issue: "User input is concatenated directly into the query.",
            fix: "use a parameterized query",
        },
        {
            severity: "nitpick",
            category: "Style",
            title: "Inconsistent naming",
            file: "src/db.ts",
            issue: "Prefer camelCase here to match the rest of the file.",
        },
    ],
    leaning: "requestChanges",
    leaningReason: "The SQL injection issue must be fixed before merge.",
};

describe("parseReviewFindings", () => {
    it("parses a valid findings object from a raw JSON string", () => {
        const parsed = parseReviewFindings(JSON.stringify(validFindings));
        assert.deepEqual(parsed, validFindings);
    });

    it("reads from a file when given an @path argument", async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "tai-findings-"));
        const file = path.join(dir, "findings.json");
        try {
            await writeFile(file, JSON.stringify(validFindings), "utf8");
            const parsed = parseReviewFindings(`@${file}`);
            assert.deepEqual(parsed, validFindings);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("throws on invalid JSON", () => {
        assert.throws(() => parseReviewFindings("{not json"), /not valid JSON/);
    });

    it("throws when the top-level value isn't an object", () => {
        assert.throws(() => parseReviewFindings("[]"), /must be a JSON object/);
    });

    it("throws when a required top-level field is missing", () => {
        const { overview: _overview, ...rest } = validFindings;
        assert.throws(() => parseReviewFindings(JSON.stringify(rest)), /"overview"/);
    });

    it("throws on an invalid leaning value rather than silently coercing", () => {
        assert.throws(
            () => parseReviewFindings(JSON.stringify({ ...validFindings, leaning: "yes" })),
            /"leaning" must be one of/
        );
    });

    it("throws on an invalid finding severity", () => {
        const bad = { ...validFindings, findings: [{ ...validFindings.findings[0], severity: "urgent" }] };
        assert.throws(() => parseReviewFindings(JSON.stringify(bad)), /invalid "severity"/);
    });

    it("throws when a finding is missing a required field", () => {
        const { issue: _issue, ...restFinding } = validFindings.findings[0]!;
        const bad = { ...validFindings, findings: [restFinding] };
        assert.throws(() => parseReviewFindings(JSON.stringify(bad)), /"issue"/);
    });

    it("accepts a finding with no line/fix (both optional)", () => {
        const minimal = {
            ...validFindings,
            findings: [{ severity: "good", category: "Architecture", title: "Clean split", file: "src/db.ts", issue: "Nicely factored." }],
        };
        const parsed = parseReviewFindings(JSON.stringify(minimal));
        assert.equal(parsed.findings[0]!.line, undefined);
        assert.equal(parsed.findings[0]!.fix, undefined);
    });
});

describe("renderReviewFindings", () => {
    it("groups findings by severity in fixed order (critical, suggestion, nitpick, good)", () => {
        const rendered = renderReviewFindings(validFindings);
        const criticalIndex = rendered.indexOf("### 🔴 Critical");
        const nitpickIndex = rendered.indexOf("### 🔵 Nitpick");
        assert.ok(criticalIndex >= 0 && nitpickIndex >= 0);
        assert.ok(criticalIndex < nitpickIndex);
    });

    it("includes each finding's file, line, issue, and fix", () => {
        const rendered = renderReviewFindings(validFindings);
        assert.match(rendered, /src\/db\.ts.*line 42/);
        assert.match(rendered, /User input is concatenated directly into the query\./);
        assert.match(rendered, /```suggestion\n\s*use a parameterized query\n\s*```/);
    });

    it("omits empty severity sections", () => {
        const rendered = renderReviewFindings(validFindings);
        assert.ok(!rendered.includes("### 🟡 Suggestion"));
        assert.ok(!rendered.includes("### 🟢 Good"));
    });

    it("renders a 'no issues found' line when findings is empty", () => {
        const rendered = renderReviewFindings({ ...validFindings, findings: [] });
        assert.match(rendered, /No issues found/);
    });

    it("always ends with the leaning and its reason, never a decision", () => {
        const rendered = renderReviewFindings(validFindings);
        assert.match(rendered, /\*\*Leaning: Request changes\*\* — The SQL injection issue must be fixed before merge\./);
    });

    // TAI-678: a critical finding that will also be posted inline is still listed in full, under the red heading.
    it("lists a critical finding that has a line in full under the red heading, with no tally (TAI-678)", () => {
        const rendered = renderReviewFindings(validFindings);
        assert.match(rendered, /### 🔴 Critical \(1\)/);
        assert.match(rendered, /\*\*SQL injection\*\* — `src\/db\.ts` \(line 42\)/);
        assert.match(rendered, /User input is concatenated directly into the query\./);
        assert.ok(!rendered.includes("posted as inline comments"), "no tally stands in for it");
        assert.ok(!rendered.includes("Will be posted inline"), "and no separate block");
        assert.match(rendered, /Inconsistent naming/);
    });

    it("puts the critical section before every other severity, so the red dot is at the top (TAI-678)", () => {
        const rendered = renderReviewFindings(validFindings);
        assert.ok(rendered.indexOf("### 🔴 Critical") < rendered.indexOf("### 🔵 Nitpick"));
    });
});

describe("isInlineEligible / selectInlineFindings (TAI-207)", () => {
    it("a critical finding with a line is eligible", () => {
        assert.equal(isInlineEligible(validFindings.findings[0]!), true);
    });

    it("a critical finding with no line is not eligible", () => {
        const { line: _line, ...withoutLine } = validFindings.findings[0]!;
        assert.equal(isInlineEligible(withoutLine), false);
    });

    it("a non-critical finding with a line is not eligible", () => {
        assert.equal(isInlineEligible({ ...validFindings.findings[0]!, severity: "suggestion" }), false);
    });

    it("selects only the inline-eligible findings, in their original order", () => {
        assert.deepEqual(selectInlineFindings(validFindings.findings), [validFindings.findings[0]]);
    });

    it("selects nothing when no finding is a critical one with a line", () => {
        const { line: _line, ...withoutLine } = validFindings.findings[0]!;
        assert.deepEqual(selectInlineFindings([withoutLine, { ...validFindings.findings[0]!, severity: "suggestion" }]), []);
    });
});

describe("renderInlineComment (TAI-207)", () => {
    it("renders the severity emoji, title, issue, and fix -- with no file:line prefix", () => {
        const rendered = renderInlineComment(validFindings.findings[0]!);
        assert.match(rendered, /^🔴 \*\*SQL injection\*\*/);
        assert.match(rendered, /User input is concatenated directly into the query\./);
        assert.match(rendered, /```suggestion\nuse a parameterized query\n```/);
        assert.ok(!rendered.includes("src/db.ts"));
    });

    it("omits the suggestion block when there's no fix", () => {
        const rendered = renderInlineComment(validFindings.findings[1]!);
        assert.ok(!rendered.includes("```suggestion"));
    });
});

describe("render-findings next-step options (TAI-411)", () => {
    const optionLines = (text: string) => text.split("\n").filter((l) => /^\d\. /.test(l));

    it("lists the five numbered options and says nothing has been posted yet", () => {
        const out = renderFindingsNextSteps("approve", validFindings.findings);
        assert.match(out, /Nothing has been posted yet\./);
        assert.deepEqual(
            optionLines(out).map((l) => l.replace(" (suggested)", "")),
            [
                "1. post and approve",
                "2. post the findings only",
                "3. approve only (no comment)",
                "4. post and request changes",
                "5. neither (post nothing, record no decision)",
            ]
        );
    });

    it("marks exactly the option matching the leaning as suggested", () => {
        const suggested = (leaning: "approve" | "requestChanges" | "neither") =>
            optionLines(renderFindingsNextSteps(leaning, validFindings.findings)).filter((l) => l.includes("(suggested)"));
        assert.deepEqual(suggested("approve"), ["1. post and approve (suggested)"]);
        assert.deepEqual(suggested("requestChanges"), ["4. post and request changes (suggested)"]);
        assert.deepEqual(suggested("neither"), ["5. neither (post nothing, record no decision) (suggested)"]);
    });

    it("explains a neither leaning, and only then", () => {
        assert.match(renderFindingsNextSteps("neither", validFindings.findings), /leaning is neither: it does not recommend approving or blocking, and leaves the call to you/);
        assert.doesNotMatch(renderFindingsNextSteps("approve", validFindings.findings), /leaning is neither/);
        assert.doesNotMatch(renderFindingsNextSteps("requestChanges", validFindings.findings), /leaning is neither/);
    });

    it("starts with one line per finding, severity and title, most serious first, as in the findings above (TAI-750)", () => {
        const all: ReviewFinding[] = [
            { severity: "good", category: "Style", title: "Tidy split", file: "a.ts", issue: "x" },
            { severity: "critical", category: "Security", title: "SQL injection", file: "a.ts", issue: "x" },
            { severity: "suggestion", category: "Design", title: "Extract it", file: "a.ts", issue: "x" },
            { severity: "nitpick", category: "Style", title: "Naming", file: "a.ts", issue: "x" },
        ];
        const out = renderFindingsNextSteps("approve", all).split("\n");
        assert.deepEqual(out.filter((l) => l.startsWith("- ")), ["- 🔴 Critical: SQL injection", "- 🟡 Suggestion: Extract it", "- 🔵 Nitpick: Naming", "- 🟢 Good: Tidy split"]);
        assert.ok(out.indexOf("- 🔵 Nitpick: Naming") < out.findIndex((l) => l.startsWith("Nothing has been posted yet")), "the recap comes before the options");
    });

    it("keeps a recap line to one line when a title has a line break (TAI-750)", () => {
        const out = renderFindingsNextSteps("approve", [{ severity: "nitpick", category: "Style", title: "Two\nlines  here", file: "a.ts", issue: "x" }]);
        assert.ok(out.split("\n").includes("- 🔵 Nitpick: Two lines here"));
    });

    it("says so in one line when the review has no findings (TAI-750)", () => {
        const out = renderFindingsNextSteps("approve", []);
        assert.match(out, /The review found nothing to report\./);
        assert.ok(!out.split("\n").some((l) => l.startsWith("- ")));
    });

    it("the recap is in the preview and not in the comment posted to the PR (TAI-750)", () => {
        assert.match(renderFindingsPreview(validFindings), /What the review found:\n- 🔴 Critical: SQL injection/);
        assert.doesNotMatch(renderReviewFindings(validFindings), /What the review found/);
    });

    it("the preview is the rendered findings followed by the options", () => {
        const preview = renderFindingsPreview(validFindings);
        assert.ok(preview.startsWith(renderReviewFindings(validFindings)));
        assert.ok(preview.endsWith(`${renderFindingsNextSteps(validFindings.leaning, validFindings.findings)}\n\n${SHOW_THE_HUMAN_REMINDER}`), "the options, then the reminder (TAI-575)");
    });

    it("the preview lists every finding once, critical ones included, and adds only the options and the reminder (TAI-678)", () => {
        const preview = renderFindingsPreview(validFindings);
        assert.equal(preview.split("User input is concatenated directly into the query.").length - 1, 1, "listed in full once, not again in a separate block (the recap only repeats the title)");
        assert.ok(!preview.includes("Will be posted inline"));
        assert.equal(preview, `${renderReviewFindings(validFindings)}\n\n${renderFindingsNextSteps(validFindings.leaning, validFindings.findings)}\n\n${SHOW_THE_HUMAN_REMINDER}`);
    });

    it("what is posted to the PR lists the critical finding in full too (TAI-678)", () => {
        const posted = renderReviewFindings(validFindings);
        assert.match(posted, /User input is concatenated directly into the query\./);
        assert.ok(!posted.includes("Will be posted inline"));
    });

    it("the options NEVER appear in renderReviewFindings -- that is the text comment-findings posts to the PR", () => {
        for (const leaning of ["approve", "requestChanges", "neither"] as const) {
            const posted = renderReviewFindings({ ...validFindings, leaning });
            assert.ok(!posted.includes("Nothing has been posted yet"));
            assert.ok(!posted.includes("What would you like to do"));
            assert.equal(optionLines(posted).filter((l) => /post and approve|post the findings only/.test(l)).length, 0);
        }
    });
});

describe("the coverage block and reviewOf (TAI-527 ADR decision 1)", () => {
    const without = (field: string): string => {
        const copy = JSON.parse(JSON.stringify(validFindings)) as Record<string, unknown>;
        delete copy[field];
        return JSON.stringify(copy);
    };
    const withCoverage = (patch: Record<string, unknown>): string => JSON.stringify({ ...validFindings, coverage: { ...validFindings.coverage, ...patch } });

    it("refuses a payload with no coverage block, saying what to add", () => {
        assert.throws(() => parseReviewFindings(without("coverage")), /missing "coverage": a review has to say what it is based on.*"filesRead"/s);
    });

    it("refuses a payload with no reviewOf", () => {
        assert.throws(() => parseReviewFindings(without("reviewOf")), /missing "reviewOf" — copy it from review-prep's output/);
    });

    it("refuses a review that read no file, or that leaves notChecked empty", () => {
        assert.throws(() => parseReviewFindings(withCoverage({ filesRead: [] })), /"coverage\.filesRead" is empty/);
        assert.throws(() => parseReviewFindings(withCoverage({ filesRead: ["  "] })), /"coverage\.filesRead" is empty/);
        assert.throws(() => parseReviewFindings(withCoverage({ notChecked: "  " })), /"coverage\.notChecked" is empty/);
    });

    it("refuses a coverage list that is not an array of strings", () => {
        assert.throws(() => parseReviewFindings(withCoverage({ commandsRun: "npm test" })), /"coverage\.commandsRun" must be an array of strings/);
        assert.throws(() => parseReviewFindings(withCoverage({ claimsVerified: [1] })), /"coverage\.claimsVerified" must be an array of strings/);
    });

    it("accepts a review that ran nothing and verified no claim, as long as it says what it did not check", () => {
        const parsed = parseReviewFindings(withCoverage({ commandsRun: [], claimsVerified: [] }));
        assert.deepEqual(parsed.coverage.commandsRun, []);
        assert.deepEqual(parsed.coverage.claimsVerified, []);
    });

    it("accepts a numeric pr in reviewOf and keeps it as text", () => {
        const parsed = parseReviewFindings(JSON.stringify({ ...validFindings, reviewOf: { repo: "acme/widgets", pr: 7, commit: "abc123d" } }));
        assert.equal(parsed.reviewOf.pr, "7");
    });

    it("prints the coverage with the review, where it will be posted", () => {
        const out = renderReviewFindings(validFindings);
        assert.match(out, /### What this review is based on/);
        assert.match(out, /- \*\*Files read \(1\):\*\* `src\/db\.ts`/);
        assert.match(out, /- \*\*Commands run:\*\* `npm test`/);
        assert.match(out, / {2}- The query is parameterized: read src\/db\.ts line 42, it is not\./);
        assert.match(out, /- \*\*Not checked:\*\* The migration files; I did not run the linter\./);
        assert.ok(out.indexOf("### What this review is based on") < out.indexOf("**Leaning:"));
    });

    it("says none where a list is empty", () => {
        const out = renderReviewFindings({ ...validFindings, coverage: { ...validFindings.coverage, commandsRun: [], claimsVerified: [] } });
        assert.match(out, /- \*\*Commands run:\*\* none/);
        assert.match(out, /- \*\*Claims verified:\*\* none/);
    });
});

describe("cross-checking a review against the PR's changed files (TAI-527)", () => {
    const manifest = (over: Partial<ReviewManifest> = {}): ReviewManifest => ({ repo: "acme/widgets", pr: "7", commit: "abc123def456", files: ["src/db.ts", "src/api.ts"], diffLines: 40, ...over });
    const clean: ReviewFindings = { ...validFindings, findings: [{ severity: "good", category: "Style", title: "Tidy", file: "src/db.ts", issue: "Reads well." }], leaning: "approve" };

    it("names every changed file the reviewer did not list as read", () => {
        assert.deepEqual(unreadChangedFiles(validFindings.coverage, manifest()), ["src/api.ts"]);
        assert.deepEqual(unreadChangedFiles({ ...validFindings.coverage, filesRead: ["./src/db.ts", "src/api.ts"] }, manifest()), []);
        assert.match(coverageNotes(validFindings, manifest()).join("\n"), /\*\*1 of 2 changed files are not listed as read:\*\* `src\/api\.ts`/);
    });

    it("says so when review-prep has not been run for this PR in this clone", () => {
        assert.match(coverageNotes(validFindings, null).join("\n"), /Not cross-checked: `review-prep` has not been run for this PR in this clone/);
    });

    it("says when the review is of a different commit than review-prep last saw", () => {
        assert.match(coverageNotes(validFindings, manifest({ commit: "fff000" })).join("\n"), /This review is of commit abc123def456; the PR was at fff000/);
    });

    it("flags a review that raises no issue on a large diff, and not one on a small diff or with a real finding", () => {
        const all = { ...clean, coverage: { ...clean.coverage, filesRead: ["src/db.ts", "src/api.ts"] } };
        assert.equal(raisesNoIssue(all), true);
        assert.match(coverageNotes(all, manifest({ diffLines: LARGE_DIFF_LINES })).join("\n"), /No issue was raised on a diff of 2 files and 200 lines/);
        assert.deepEqual(coverageNotes(all, manifest({ diffLines: LARGE_DIFF_LINES - 1 })), []);
        const withIssue = { ...validFindings, coverage: all.coverage };
        assert.equal(raisesNoIssue(withIssue), false);
        assert.deepEqual(coverageNotes(withIssue, manifest({ diffLines: 5000 })), []);
    });

    it("the notes are part of the rendered review and of the preview", () => {
        assert.match(renderReviewFindings(validFindings, manifest()), /1 of 2 changed files are not listed as read/);
        assert.match(renderFindingsPreview(validFindings, manifest()), /1 of 2 changed files are not listed as read/);
    });
});

describe("a review is tied to a commit (TAI-527, from the review of PR 187)", () => {
    const manifest: ReviewManifest = { repo: "acme/widgets", pr: "7", commit: "abc123def456", files: ["src/db.ts"], diffLines: 10 };

    it("the posted review says when the PR's head has moved since the review was prepared", () => {
        const notes = coverageNotes(validFindings, manifest, "ffff00001111").join("\n");
        assert.match(notes, /This review is of commit abc123def456\. The PR is now at ffff00001111: the changes pushed since have NOT been reviewed\./);
        assert.match(renderReviewFindings(validFindings, manifest, "ffff00001111"), /have NOT been reviewed/);
    });

    it("says nothing when the head is the reviewed commit, at either hash length", () => {
        assert.doesNotMatch(coverageNotes(validFindings, manifest, "abc123def456").join("\n"), /NOT been reviewed/);
        assert.doesNotMatch(coverageNotes(validFindings, manifest, "abc123def4567890aabbccdd").join("\n"), /NOT been reviewed/);
        assert.equal(sameCommitHash("abc123d", "abc123def456"), true);
        assert.equal(sameCommitHash("abc124d", "abc123def456"), false);
        assert.equal(sameCommitHash("", "abc123def456"), false);
    });

    it("a hash shorter than a short hash never counts as the same commit, and is refused in reviewOf", () => {
        assert.equal(sameCommitHash("a", "abc123def456"), false);
        assert.equal(sameCommitHash("abc123", "abc123def456"), false);
        const short = JSON.stringify({ ...validFindings, reviewOf: { repo: "acme/widgets", pr: "7", commit: "a" } });
        assert.throws(() => parseReviewFindings(short), /"reviewOf\.commit" must be a commit hash of at least 7 characters/);
        const notHex = JSON.stringify({ ...validFindings, reviewOf: { repo: "acme/widgets", pr: "7", commit: "the latest one" } });
        assert.throws(() => parseReviewFindings(notHex), /"reviewOf\.commit" must be a commit hash/);
    });

    it("says so when the head could not be looked up: not moved and could not check must not look the same", () => {
        assert.match(coverageNotes(validFindings, manifest, null).join("\n"), /Could not check whether the PR has moved since this review was prepared/);
        assert.match(renderFindingsPreview(validFindings, manifest, null), /Could not check whether the PR has moved/);
        assert.doesNotMatch(coverageNotes(validFindings, manifest).join("\n"), /Could not check/);
        assert.doesNotMatch(coverageNotes(validFindings, manifest, "abc123def456").join("\n"), /Could not check/);
    });

    it("still reports a moved head when review-prep never ran in this clone", () => {
        const notes = coverageNotes(validFindings, null, "ffff00001111");
        assert.equal(notes.length, 2);
        assert.match(notes[0]!, /NOT been reviewed/);
        assert.match(notes[1]!, /Not cross-checked/);
    });

    it("an approval is refused when review-prep last ran here for an older commit", () => {
        assert.match(approvalOfUnpreparedCommit(manifest, "ffff00001111") ?? "", /^Not approved: the PR is now at commit ffff00001111, and `review-prep` last ran here for abc123def456\./);
    });

    it("a review is refused once the PR is merged or declined, and allowed while it is open", () => {
        assert.match(reviewOfClosedPullRequestRefusal("merged", "7", "review") ?? "", /^Not posted: PR 7 is merged/);
        assert.match(reviewOfClosedPullRequestRefusal("declined", "7", "decision") ?? "", /^Not posted: PR 7 is declined/);
        assert.equal(reviewOfClosedPullRequestRefusal("open", "7", "review"), null);
    });

    it("only an approval is gated: a request for changes on a moved PR goes through", () => {
        assert.match(reviewDecisionRefusal("approve", manifest, "ffff00001111") ?? "", /^Not approved/);
        assert.equal(reviewDecisionRefusal("requestChanges", manifest, "ffff00001111"), null);
        assert.equal(reviewDecisionRefusal("approve", manifest, "abc123def456"), null);
    });

    it("the preview carries the moved-head line too, so the human sees it before choosing", () => {
        assert.match(renderFindingsPreview(validFindings, manifest, "ffff00001111"), /have NOT been reviewed/);
        assert.doesNotMatch(renderFindingsPreview(validFindings, manifest), /have NOT been reviewed/);
    });

    it("an approval goes ahead on the prepared commit, and when there is no manifest to compare", () => {
        assert.equal(approvalOfUnpreparedCommit(manifest, "abc123def456"), null);
        assert.equal(approvalOfUnpreparedCommit(manifest, "abc123def4567890"), null);
        assert.equal(approvalOfUnpreparedCommit(null, "ffff00001111"), null);
    });
});

describe("coverage entries are safe to post (TAI-527, from the review of PR 187)", () => {
    it("collapses each entry to one line and replaces backticks, so it cannot break the posted markdown", () => {
        const parsed = parseReviewFindings(
            JSON.stringify({ ...validFindings, coverage: { filesRead: ["src/db.ts"], commandsRun: ["npm test \\\n  --watch `date`"], claimsVerified: ["line one\nline two"], notChecked: "the\nrest" } })
        );
        assert.deepEqual(parsed.coverage.commandsRun, ["npm test \\ --watch 'date'"]);
        assert.deepEqual(parsed.coverage.claimsVerified, ["line one line two"]);
        assert.equal(parsed.coverage.notChecked, "the rest");
    });
});

describe("a review that searched nothing, and a claim with no how (TAI-541)", () => {
    const withCoverage = (commandsRun: string[], claimsVerified: string[]): ReviewFindings => ({
        ...validFindings,
        coverage: { ...validFindings.coverage, commandsRun, claimsVerified },
    });
    const changed = ["src/db.ts", "src/api.ts"];
    const manifest = (): ReviewManifest => ({ repo: "acme/widgets", pr: "7", commit: "abc123def456", files: changed, diffLines: 40 });

    it("counts git grep, git ls-tree and git log -S/-G as a search of the branch", () => {
        assert.ok(searchesBranch("git grep -n old origin/x -- src", changed));
        assert.ok(searchesBranch("git ls-tree --name-only origin/x src/", changed));
        assert.ok(searchesBranch("git log -S oldName origin/x", changed));
        assert.ok(searchesBranch("git log --oneline -G 'old' origin/x", changed));
    });

    it("counts the search when git has options before the subcommand (TAI-543)", () => {
        assert.ok(searchesBranch("git -C /work/repo grep -n old origin/x", changed));
        assert.ok(searchesBranch("git --no-pager grep -n old origin/x", changed));
        assert.ok(searchesBranch("git -c core.pager=cat ls-tree -r origin/x", changed));
        assert.ok(searchesBranch("git --git-dir=/r/.git log -S old origin/x", changed));
        assert.ok(searchesBranch("git -C /work/repo show origin/x:src/other.ts", changed));
    });

    it("answers fast on a long run of -C tokens that matches nothing (TAI-543 review)", () => {
        const start = Date.now();
        assert.ok(!searchesBranch(`git ${"-C ".repeat(200)}x`, changed));
        assert.ok(!searchesBranch(`git ${"-c ".repeat(200)}status`, changed));
        assert.ok(searchesBranch(`git ${"-C -C ".repeat(50)}grep -n old origin/x`, changed));
        assert.ok(Date.now() - start < 1000, "a long option run must not backtrack");
    });

    it("skips options before the show ref, and does not read an option value as a ref:path (TAI-543)", () => {
        assert.ok(searchesBranch("git show --stat origin/x:src/other.ts", changed));
        assert.ok(searchesBranch("git show --no-patch --stat origin/x:src/other.ts", changed));
        assert.ok(!searchesBranch("git show --stat origin/x:src/db.ts", changed));
        assert.ok(!searchesBranch("git show --format=%h:%s HEAD", changed));
    });

    it("counts git show of a file the PR did not change, not of one it did, and not without the manifest", () => {
        assert.ok(searchesBranch("git show origin/x:src/other.ts", changed));
        assert.ok(!searchesBranch("git show origin/x:src/db.ts", changed));
        assert.ok(!searchesBranch("git show origin/x:./src/api.ts", changed));
        assert.ok(!searchesBranch("git show origin/x:src/other.ts", null));
    });

    it("does not count review-prep, issue get, a test run or a grep of the diff file", () => {
        for (const c of ["git-pr review-prep dmayhak/tai-framework 191", "issue get TAI-540", "npm test", "grep_search pattern .* in diff.patch", "grep -n old .tai/review/diff.patch"]) {
            assert.ok(!searchesBranch(c, changed), c);
        }
    });

    it("adds a note when no listed command searched the branch, and none when one did", () => {
        const none = coverageNotes(withCoverage(["git-pr review-prep r 1", "issue get TAI-1"], []), manifest());
        assert.match(none.join("\n"), /No command that searched the branch is listed/);
        assert.doesNotMatch(coverageNotes(validFindings, manifest()).join("\n"), /searched the branch/);
    });

    it("adds the note too when review-prep never ran in this clone", () => {
        assert.match(coverageNotes(withCoverage([], []), null).join("\n"), /No command that searched the branch is listed/);
    });

    it("reads a claim as having a how after a dash or a colon", () => {
        assert.ok(claimGivesHow("The query is parameterized — read src/db.ts line 42, it is not."));
        assert.ok(claimGivesHow("Nothing imports it: git grep over src found no use."));
        assert.ok(claimGivesHow("Header fixed - read both files"));
        assert.ok(!claimGivesHow("The status module and its tests are removed."));
        assert.ok(!claimGivesHow("CHANGELOG rev 97 is present."));
        assert.ok(!claimGivesHow("well-known fact"));
    });

    it("notes the claims that give no how, counting them", () => {
        const notes = coverageNotes(withCoverage(["git grep -n a origin/x"], ["Removed: git grep found none.", "The module is removed.", "CHANGELOG rev 97 is present."]), manifest()).join("\n");
        assert.match(notes, /2 of 3 verified claims do not say how they were checked/);
        assert.match(notes, /"The module is removed\."/);
        assert.doesNotMatch(notes, /Removed: git grep/);
    });

    it("adds no claims note when every claim gives a how, or there are none", () => {
        assert.doesNotMatch(coverageNotes(validFindings, manifest()).join("\n"), /do not say how/);
        assert.doesNotMatch(coverageNotes(withCoverage(["git grep -n a origin/x"], []), manifest()).join("\n"), /do not say how/);
    });
});

describe("render-findings must have run before findings are posted or a decision is cast (TAI-575)", () => {
    const manifest: ReviewManifest = { repo: "acme/widgets", pr: "7", commit: "abc123def456", files: ["src/db.ts"], diffLines: 10 };

    it("hashes findings by content: the same findings hash the same, a changed one does not", () => {
        assert.equal(hashFindings(validFindings), hashFindings(JSON.parse(JSON.stringify(validFindings))));
        assert.notEqual(hashFindings(validFindings), hashFindings({ ...validFindings, overview: "A different overview." }));
        assert.match(hashFindings(validFindings), /^[0-9a-f]{64}$/);
    });

    it("comment-findings: refuses findings that were never rendered, or that differ from the rendered ones, naming the fix", () => {
        const none = unrenderedFindingsRefusal(validFindings, null);
        assert.match(none!, /render-findings/);
        assert.match(none!, /show .*human/i);
        assert.match(none!, /Nothing was posted/);
        const different = unrenderedFindingsRefusal({ ...validFindings, overview: "Edited after rendering." }, { hash: hashFindings(validFindings) });
        assert.match(different!, /differ from the findings that were rendered/);
    });

    it("comment-findings: goes ahead when these exact findings were rendered", () => {
        assert.equal(unrenderedFindingsRefusal(validFindings, { hash: hashFindings(validFindings) }), null);
    });

    it("review: refuses when review-prep ran for the PR here and nothing was rendered, for approve and for request changes", () => {
        for (const decision of ["approve", "requestChanges"] as const) {
            const refusal = unrenderedDecisionRefusal(decision, manifest, null);
            assert.match(refusal!, /`review-prep` ran here/);
            assert.match(refusal!, /render-findings/);
            assert.match(refusal!, /Nothing was recorded/);
        }
    });

    it("review: goes ahead after a render, and for a human who never ran review-prep here (reviewed elsewhere)", () => {
        assert.equal(unrenderedDecisionRefusal("approve", manifest, { hash: "x" }), null);
        assert.equal(unrenderedDecisionRefusal("approve", null, null), null);
        assert.equal(unrenderedDecisionRefusal("requestChanges", null, null), null);
    });

    it("render-findings' output ends with the reminder to show the list as chat text and stop", () => {
        const out = renderFindingsPreview(validFindings);
        assert.ok(out.trimEnd().endsWith(SHOW_THE_HUMAN_REMINDER));
        assert.match(SHOW_THE_HUMAN_REMINDER, /chat text/);
        assert.match(SHOW_THE_HUMAN_REMINDER, /stop/);
    });
});

describe("a review that asks for a logic change cannot lean approve (TAI-838)", () => {
    const base = {
        reviewOf: { repo: "o/r", pr: "1", commit: "abc1234def" },
        overview: "o",
        coverage: { filesRead: ["a.ts"], commandsRun: [], claimsVerified: [], notChecked: "n" },
        leaningReason: "r",
    };
    const finding = (extra: Record<string, unknown>) => ({ severity: "suggestion", category: "Logic", title: "Handle empty input", file: "a.ts", line: 3, issue: "i", ...extra });
    const parse = (findings: unknown[], leaning: string) => parseReviewFindings(JSON.stringify({ ...base, findings, leaning }));

    it("refuses leaning approve with a changesLogic finding, and says what to do", () => {
        assert.throws(() => parse([finding({ changesLogic: true })], "approve"), /Handle empty input.*cannot lean "approve".*requestChanges/s);
    });

    it("accepts requestChanges or neither with it, and keeps the flag on the finding", () => {
        for (const leaning of ["requestChanges", "neither"]) {
            assert.equal(parse([finding({ changesLogic: true })], leaning).findings[0]!.changesLogic, true);
        }
    });

    it("a Suggestion that is only text, comment or very minor still leans approve; so does a good finding flagged", () => {
        assert.equal(parse([finding({})], "approve").leaning, "approve");
        assert.equal(parse([finding({ changesLogic: false })], "approve").findings[0]!.changesLogic, undefined);
        assert.equal(parse([finding({ severity: "good", changesLogic: true })], "approve").leaning, "approve");
    });

    it("refuses a changesLogic that is not true or false", () => {
        assert.throws(() => parse([finding({ changesLogic: "yes" })], "requestChanges"), /"changesLogic" must be true or false/);
    });

    it("marks the finding in the write-up, and the next steps suggest post and request changes", () => {
        const f = parse([finding({ changesLogic: true })], "requestChanges");
        assert.match(renderReviewFindings(f), /Asks for a logic change/);
        assert.match(renderFindingsNextSteps(f.leaning, f.findings), /post and request changes \(suggested\)/);
    });
});
