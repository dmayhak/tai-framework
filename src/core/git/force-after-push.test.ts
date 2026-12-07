import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { HOST_RULE, LOGIC_CHANGE, MINOR_FIX, UNSURE } from "./force-after-push.js";
import { hostApprovalRefusalNote, renderMergeRefused, renderPullRequestComments } from "../../hosts/cli.js";

const root = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
const flat = (text: string): string => text.replace(/\s+/g, " ");

describe("the rule for a fix pushed after approval (TAI-836)", () => {
    // Prompts and docs that cannot import the module carry the same two phrases; one that keeps the old wording fails here.
    for (const file of ["src/personas/developer.md", "src/personas/pm.md", "src/personas/architect.md", "project-context.md", "PROJECT_BRIEF.md"]) {
        it(`${file} states both halves of the rule and not the old wording`, () => {
            const text = flat(readFileSync(root(file), "utf8"));
            assert.ok(text.includes(MINOR_FIX), "has the minor-fix phrase");
            assert.ok(text.includes(LOGIC_CHANGE), "has the logic-change phrase");
            assert.ok(text.includes(UNSURE), "has the tie-breaker");
            assert.ok(text.includes(HOST_RULE), "says force=true does not override the host's required review");
            assert.ok(!/a typo(?:,| or) (?:a )?(?:title or comment )?wording(?:, a rename)?;? no behavior change/.test(text), "no longer says only a typo or wording, no behavior change");
        });
    }

    it("the review-comments footer carries both phrases", () => {
        const out = flat(renderPullRequestComments("1", [{ id: "1", author: { id: "a", displayName: "A" }, body: "b", createdAt: "2026-12-06T00:00:00Z" } as never]));
        assert.ok(out.includes(MINOR_FIX) && out.includes(LOGIC_CHANGE) && out.includes(UNSURE) && out.includes(HOST_RULE));
    });

    it("the merge refusal carries both phrases", () => {
        const out = flat(renderMergeRefused(["Needs 1 approval"], "developer"));
        assert.ok(out.includes(MINOR_FIX) && out.includes(LOGIC_CHANGE) && out.includes(UNSURE) && out.includes(HOST_RULE));
    });

    it("a host refusal for a missing approving review gets the explanation and next step (TAI-846)", () => {
        const note = hostApprovalRefusalNote("Repository rule violations found: At least 1 approving review is required by reviewers with write access.");
        assert.ok(note && /force=true cannot help/.test(note) && /re-review/.test(note));
        assert.equal(hostApprovalRefusalNote("Merge conflict in src/a.ts"), undefined);
    });
});
