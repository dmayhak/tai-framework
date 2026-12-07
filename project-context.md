# TAI framework: project context

The rules for working in this repo. Read `PROJECT_BRIEF.md` for the design; this file is only what a session needs on every turn.

## Stack

- TypeScript on Node, ES modules, run with `tsx`. No build step is needed to run the CLI.
- Tests use `node:test` and sit next to the code as `*.test.ts`.
- The CLI is `src/hosts/cli.ts`. Persona prompts are `src/personas/*.md`; workflow docs are `src/workflows/*.md`.

## Commands

- Offline test suite: `env -u TAI_TEST_JIRA_SITE_URL -u TAI_TEST_JIRA_EMAIL -u TAI_TEST_JIRA_API_TOKEN npm test`
- Type check: `npm run typecheck`
- Lint: `npm run lint`
- All three pass before a PR is opened.

## Conventions

- One Story branch per ticket, named `TAI-<STORY>-short-slug`. Subtasks commit onto it.
- PR title: `TAI-<STORY> - TAI-<SUBTASK> - what changed`.
- A change to the brief is written as current fact, with its history as an entry in `CHANGELOG.md`.
- A `CHANGELOG.md` entry is numbered when the PR is opened: fetch, take the number after the newest entry on `origin/main`, and put the same number in the `(rev N)` of the brief's `Last updated` line. If another PR merges first and the entries conflict, keep both, and renumber yours to the number after main's newest, in both files. `npm test` fails on a duplicate rev, a skipped one, or a header that is not the newest entry.
- A persona prompt carries no revision or ticket references; the reason for a rule goes in `src/personas/rationale/<id>.md`.
- A rule that can be checked mechanically is enforced in code or a test, not only written in a doc.
- Live tests and throwaway tickets go in the `TAIT` scratch project, never in `TAI`.
- Commit messages and PR descriptions carry no `Claude-Session:` link or other session URL: it publishes a private session ID. A `Co-Authored-By:` line is fine.

## Never

- Never commit `.env`, `.tai/` or `.handoff/`, or print a token.
- Never merge a PR without reading all of its comments first.
- Merging: once the approval is current and every comment is decided, ask the human once whether to merge it, and if they agree, run git-pr merge yourself; if the merge is refused, say why and hand over the command, and never work around the refusal.
- Never use `force=true` on a merge or a transition unless the human says so, except for a very minor fix pushed after approval (a text, comment or title wording change, a rename, or a very minor code change that cannot change what the code does for any input); a logic change (anything that changes what the code does for some input) is pushed and re-reviewed, not merged on the stale approval; if you are unsure which it is, treat it as a logic change; force=true never overrides the host's own required-review rule: where the host requires a current approval, push the fix and get a re-review like any other change.
- Never edit code as the Code Reviewer; post findings instead.
