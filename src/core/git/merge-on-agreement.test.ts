import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ASK_THEN_MERGE, REFUSED_MERGE } from "./merge-on-agreement.js";
import { renderGlobalSkillFiles } from "../commands/install-global.js";

const root = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
const flat = (text: string): string => text.replace(/\s+/g, " ");

describe("who runs the merge once the human agrees (TAI-840)", () => {
    // Prompts and docs that cannot import the module carry the same two phrases; one that loses them fails here.
    for (const file of ["src/personas/developer.md", "src/personas/pm.md", "src/personas/architect.md", "project-context.md", "PROJECT_BRIEF.md"]) {
        it(`${file} says to ask once, merge on a yes, and hand the command over when refused`, () => {
            const text = flat(readFileSync(root(file), "utf8"));
            assert.ok(text.includes(ASK_THEN_MERGE), "has the ask-then-merge phrase");
            assert.ok(text.includes(REFUSED_MERGE), "has the refused-merge phrase");
        });
    }

    it("the Developer prompt no longer lets a very minor fix merge without asking", () => {
        assert.ok(!/force=true` without asking/.test(flat(readFileSync(root("src/personas/developer.md"), "utf8"))));
    });

    it("the PR skill carries both phrases, after the comments are read", () => {
        const files = renderGlobalSkillFiles("/opt/tai");
        const skill = flat(files.find((f) => f.relativePath === ".claude/skills/tai-pr/SKILL.md")!.content);
        assert.ok(skill.includes(ASK_THEN_MERGE) && skill.includes(REFUSED_MERGE));
        assert.ok(skill.indexOf("Comments-before-merge") < skill.indexOf("Running the merge"), "the question comes after the comments step");
    });
});
