/**
 * TAI Framework — the reason an unattended build run stopped without a PR (TAI-710).
 *
 * A person reads three short lines: what stopped, why as far as that is known, and what to do next. The end of the agent's own output
 * is kept apart from them, trimmed and with its line breaks, and goes after the lines in the hand-off. It is never joined into them.
 */

/** What a build run left, as `runHeadlessClaude` reports it. */
export interface RunEnd {
    readonly summary: string;
    /** For a run that did not finish: what happened to it ("the run exited with code 1"). */
    readonly what?: string;
    /** The end of the run's output. */
    readonly output?: string;
    /** A line of a failed run's output that talks about a usage limit no known message matches, if there is one. */
    readonly limitNote?: string;
}

export interface StopReason {
    /** What stopped, one sentence. */
    readonly what: string;
    /** Why, as far as it is known, one sentence. */
    readonly cause: string;
    /** What a person does next, one sentence. */
    readonly next: string;
    /** The end of the agent's own output, trimmed, one line per line; "" when there is none. */
    readonly output: string;
}

const MAX_OUTPUT_LINES = 8;
const MAX_LINE = 240;
const REFUSAL_WINDOW = 4;

/** The last lines of `text`, each cut to a readable length, line breaks kept. */
export function trimmedOutput(text: string): string {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-MAX_OUTPUT_LINES);
    return lines.map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE - 1)}…` : l)).join("\n");
}

// A refusal as the agent tends to write it: the permission system or the settings said no, to a command. The wording is the agent's own and
// not recorded from a real run, so a miss only means the cause is reported as not known (the output is still kept).
const REFUSAL = /\bpermissions?\b[^\n]{0,90}\b(?:denied|refused|not granted|blocked|declined)\b|\b(?:denied|refused|blocked|declined)\b[^\n]{0,40}\bpermission|haven't granted|not allowed to (?:run|use)|(?:isn't|is not|wasn't|was not) (?:allowed|permitted) to (?:run|use)/i;
// An operating-system or ssh error that says "permission denied" is not the permission system refusing a command.
const OS_ERROR = /\bEACCES\b|\bEPERM\b|publickey|permission denied(?:\s*\(|,|\.?$|\s+while)/i;
// Backticked text counts as the refused command only when it starts like one: a tool's name or a path, not a test title or a phrase.
const COMMAND_START = /^(?:git|npm|npx|node|tsx|yarn|pnpm|rm|mv|cp|mkdir|chmod|cat|sed|awk|curl|wget|gh|docker|make|bash|sh|python3?|pip|sudo|ssh|scp|kill|tai|bin\/tai|\.{0,2}\/\S+)(?:\s|$)/;
const COMMAND_IN_TICKS = /`([^`\n]{2,120})`/g;
const COMMAND_AFTER = /\b(?:command|running|run|ran|use)[:\s]+["“']?((?:git|npm|npx|node|tsx|rm|mv|cp|curl|gh|docker|make|bash|sh)\s[^"”'\n]{1,100})/i;

/** The refused command named in the end of the output, with the line that says so, or null when no line reads as a refusal. */
export function refusedCommand(output: string): { readonly command: string | null; readonly line: string } | null {
    const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Only the last few lines: a refusal the agent worked around earlier is not why the run stopped.
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - REFUSAL_WINDOW); i--) {
        const line = lines[i]!;
        if (OS_ERROR.test(line) || !REFUSAL.test(line)) continue;
        // Every backticked span is tried in turn ("`Bash` with command `git rm a`"); the first that starts like a command is it.
        const ticked = [...line.matchAll(COMMAND_IN_TICKS)].map((m) => m[1]!.trim()).find((t) => COMMAND_START.test(t));
        const after = COMMAND_AFTER.exec(line)?.[1]?.trim().replace(/[.,;:]+$/, "");
        const command = ticked ?? (after !== undefined && COMMAND_START.test(after) ? after : null);
        return { command, line };
    }
    return null;
}

/** The output and the "what happened" of a run, from the fields the run reports or, for a result that has only a summary, from the summary. */
function split(run: RunEnd): { what: string | null; output: string } {
    if (run.output !== undefined) return { what: run.what ?? null, output: run.output };
    const at = run.summary.indexOf("Last output:\n");
    if (at >= 0) {
        // The note about an unrecognised limit wording is appended to the summary after the output; it is not part of the output.
        const noteAt = run.summary.indexOf("\n(Its output mentions a limit");
        const end = noteAt > at ? noteAt : run.summary.length;
        return { what: run.summary.slice(0, at).replace(/\.\s*$/, "").trim() || null, output: run.summary.slice(at + "Last output:\n".length, end) };
    }
    return { what: null, output: run.summary };
}

function sentence(text: string): string {
    const t = text.trim();
    return /[.!?]$/.test(t) ? t : `${t}.`;
}

/**
 * The reason for a build run that stopped without a PR. `unfinished` is a run that ended on an exit code, a signal or the time limit;
 * `no-pr` is one that finished cleanly and left no open PR; `no-work` finished cleanly but the Story's PR it found did not move (TAI-828).
 */
export function describeStop(run: RunEnd, kind: "unfinished" | "no-pr" | "no-work"): StopReason {
    const what = kind === "unfinished"
        ? sentence(`The build run did not finish${split(run).what ? `: ${split(run).what}` : ""}`)
        : kind === "no-work"
          ? "The build run finished but no work landed on the Story's open PR: its head did not move."
          : "The build run finished but no open PR for this ticket was found.";
    const afterClean = kind === "no-work" ? "check that this ticket's commits are on the Story's branch and pushed, then run the ticket again with /tai-work." : "check the branch and open the PR with /tai-work.";
    return explain(run, what, {
        again: "run the ticket again with /tai-work",
        afterLimit: kind === "unfinished" ? "wait for the limit to reset if it was one, then run the ticket again with /tai-work." : afterClean,
        otherwise: kind === "unfinished" ? "read the reason, fix what it names, and run the ticket again with /tai-work." : afterClean,
    });
}

/**
 * The reason for a verification run that left no verdict (TAI-858). `unfinished` is a run that ended on an exit code, a signal or the
 * time limit; `no-comment` finished cleanly and posted no `Verified:` or `Not verified:` comment. The same lines as a build run's,
 * with the end of the run's own output and, when the output reads as a refusal, the command the permission system refused.
 */
export function describeVerificationStop(run: RunEnd, kind: "unfinished" | "no-comment", key: string): StopReason {
    const ended = split(run).what;
    const what = kind === "unfinished"
        ? sentence(`The verification run did not finish${ended ? `: ${ended}` : ""}`)
        : "The verification run finished but left no Verified: or Not verified: comment from the Tester.";
    const byHand = `run /tai-verify ${key} by hand`;
    return explain(run, what, {
        again: byHand,
        afterLimit: kind === "unfinished" ? `wait for the limit to reset if it was one, then ${byHand}.` : `${byHand}.`,
        otherwise: `read the output below to see what the run did, then ${byHand}.`,
    });
}

/** The cause and the next step for a run that stopped, from the end of its output; `what` and the wording of the steps come from the caller. */
function explain(run: RunEnd, what: string, next: { readonly again: string; readonly afterLimit: string; readonly otherwise: string }): StopReason {
    const { output: raw } = split(run);
    const output = trimmedOutput(raw);
    // Read from the untruncated text: a command named late in a long line must not be cut off before it is looked for.
    const refusal = refusedCommand(raw);
    const limit = run.limitNote ? "The output also mentions a usage limit that matches no known message (the output below has the line); if it was one, capture the wording for TAI-743." : "";
    if (refusal) {
        // The wording is the agent's own and a heuristic reads it, so the cause says what it looks like, not that it is certain.
        const looks = refusal.command
            ? `the permission system looks to have refused \`${refusal.command}\`, and nobody was there to approve it.`
            : "the permission system looks to have refused a command, and nobody was there to approve it (the output below has the line).";
        return {
            what,
            cause: limit ? `${looks} ${limit}` : looks,
            next: `if that is what happened, allow that command in the project's Claude settings or do that step by hand; either way read the output below, then ${next.again}.`,
            output,
        };
    }
    if (run.limitNote) {
        return {
            what,
            cause: "the run's output mentions a usage limit that matches no known message (the output below has the line). If it was one, capture the wording for TAI-743.",
            next: next.afterLimit,
            output,
        };
    }
    return {
        what,
        cause: output === "" ? "not known; the run printed nothing." : "not known; the end of the run's output is below.",
        next: next.otherwise,
        output,
    };
}

/** The three lines, as the report shows them. */
export function stopLines(stop: Pick<StopReason, "what" | "cause" | "next">): string[] {
    return [stop.what, `Cause: ${stop.cause}`, `Next: ${stop.next}`];
}

/**
 * A line written for the report (markdown backticks) as Jira wiki markup, which is what a ticket comment is: backticked text becomes
 * monospace, and the markup characters in the rest (a path with underscores, an asterisk, a pipe) are escaped so they stay as written.
 */
export function forJira(text: string): string {
    return text
        .split(/(`[^`\n]+`)/)
        .map((part) => (part.startsWith("`") && part.endsWith("`") && part.length > 2 ? `{{${part.slice(1, -1).replace(/([{}])/g, "\\$1")}}}` : part.replace(/([*_{}[\]~^+|!])/g, "\\$1")))
        .join("");
}

/**
 * The part of a hand-off after the lines: the agent's own closing text, set apart and in a no-format block so Jira does not read its
 * `*`, `{` or `[` as markup. Empty when the run printed nothing.
 */
export function outputSection(output: string): string {
    return output === "" ? "" : `\n\nThe end of the run's own output:\n{noformat}\n${output.replace(/\{noformat\}/gi, "{ noformat }")}\n{noformat}`;
}
