# cou-ads-perf

Ink (React) TUI for managing tagged Devin cloud sessions: browse the ones with a PR, check the PR out locally, **Deploy** (check out the PR branch and open an interactive `devin` CLI in that checkout with the one configured playbook as the initial prompt; the TUI comes back when it exits), or **Make adjustments** (send a free-form follow-up back to the originating cloud session). The list also shows the performance-scan automation with its next run.

## Commands

- `pnpm install` — install (Node ≥ 22, pnpm 10; on pnpm 11+, run `pnpm install --config.strictDepBuilds=false` to bypass `ERR_PNPM_IGNORED_BUILDS` for `esbuild`)
- `pnpm dev [args]` — run from source via tsx (e.g. `pnpm dev --mock`, `pnpm dev list --json`)
- `pnpm typecheck` / `pnpm build` — tsc; build emits `dist/` (bin: `dist/cli.js`)
- `pnpm test` — `node:test` suites in `test/` (includes a real-git checkout E2E against a temp bare repo)
- `pnpm setup` (one-time, then reload shell) + `pnpm build` + `pnpm link --global` (pnpm 10) or `pnpm add -g .` (pnpm 11+) — expose the `cou-ads-perf` command

## Layout

- `src/cli.tsx` — argv parsing, `list`/`setup` subcommands, Ink mount + suspend/resume for child processes; opens the Setup wizard instead of the list whenever `setupNeeded(config)` (org id or key missing, env overrides honoured)
- `src/onboarding.ts` — wizard metadata: the four steps (org id, API key required; repo mapping, scan automation optional), `firstIncompleteStep`, `setupReason`, and `keyVerdict` (list + tag filter + automations must pass to save a key; messages only toggles `messagesEnabled`)
- `src/api/devin.ts` — v3 API client scoped to one organization: every route is `/v3/organizations/{org_id}/…` (`/sessions?tags=`, `/sessions/{id}/messages`, `/sessions/{id}/tags`, `/sessions?automation_ids=`, `/automations/{id}`), paged with `first`/`after` (the org routes ignore `limit`/`cursor`), plus the key permission checklist. An **org-scoped** API key with `View sessions`, `Manage sessions` and `View automations` is all it needs; there is no `/v3/enterprise` fallback
- `src/config.ts` — project-scoped config in `.cou-ads-perf/config.json` (mode 600). `orgId` (`org_…`, from app.devin.ai → Settings; `normalizeOrgId` also accepts an `/organizations/<id>` URL) and `apiKey` are both required; `DEVIN_ORG_ID` and `DEVIN_API_KEY` (legacy `DEVIN_ENTERPRISE_API_KEY` still honoured) override them. `repos` (`owner/repo` → local checkout path) is the only place Deploy/Checkout look for a local clone. `scanAutomationId` is optional, defaults to empty for older files, and is normalized with `normalizeAutomationId` (adds the `auto-` prefix, accepts the automation page URL); legacy keys (`deployPlaybookId`, `launchMode`, `reposRoot`, `remediationAutomationId`) are dropped on load and never written back
- `src/rrule.ts` — minimal RRULE (`DTSTART;TZID=…` + `FREQ=DAILY|WEEKLY|MONTHLY|HOURLY`) → next occurrence, formatted in the viewer's time zone
- `src/git.ts` — PR URL parsing, repo mapping lookup (`resolveRepoPath`, case-insensitive; `repoMappingWarning` for Settings/Setup), preflight, checkout with plain git only (`git fetch origin pull/N/head` → `pr-N`, `--ff-only` when the branch exists; no `gh`)
- `src/launch.ts` / `src/template.ts` / `src/playbooks.ts` — interactive `devin --prompt-file` launch spec (private temp file, `devinExtraArgs`) run with the TUI suspended/resumed around it, `{{var}}` rendering, the single deploy playbook (`playbooks.json` v2 `{ deploy }`; v1 lists are collapsed to the "Resume cloud fix locally" entry, else the first, and rewritten on load). Settings edits it (Enter) and restores the default (`r`); its key hints show only the highlighted row's actions
- `src/remediation.ts` — remediation record contract (`ADS-PERF-RECORD v1`) and its backward-compatible parser: `structured_output` → last `ADS-PERF-RECORD v1 … END ADS-PERF-RECORD` block in the transcript → legacy dispatch prompt → `finding:`/`scan:`/`severity:` tags → `(HIGH)` title suffix. `primaryPr` trusts the API's `pull_requests` first and only falls back to a `pr_opened` record with a real PR URL.
- `src/screens/*` — Setup, SessionList, SessionDetail, Settings, Checkout, Deploy, Adjust, PlaybookEdit, Resolve (y/N confirm for complete/delete)
- `fixtures/sessions.json` — used by `--mock` (real sessions + one synthetic session with a PR and a full remediation record in `structured_output`); `fixtures/automations.json` — `--mock` shows the first one as the scan automation when none is configured

## Cloud ↔ local handoff

List (automation rows first, then one row per PR-backed session with three columns — status, severity (`CRIT`/`HIGH`/`MED`/`LOW` coloured by severity, `—` when unknown), title; `a` shows all) → Enter → detail (finding info + four buttons: Deploy this fix (`d`) / Make adjustments (`m`) / View session (`o`) / View PR (`v`); `c` checkout, `C` mark complete, `D` delete are shortcuts only; on the list, `d`/`m` jump straight to Deploy/Adjust for the highlighted session and `o` opens it in the browser). Deploy and Adjust are separate pages:

- **Deploy** (`d`) — renders the single configured playbook for this session, checks out the PR branch in the mapped local repo if it isn't already current (dirty tree → refused, like `c`), then suspends the TUI and runs `devin --prompt-file <rendered playbook> [devinExtraArgs]` interactively in that checkout. Quitting `devin` remounts the TUI on the previous screen with the exit code in the status line. Only this playbook ever runs locally; nothing else is spawned.
- **Deploy with guidance** (`g`, shortcut only — no button) — same playbook plus an optional note appended to the prompt.
- **Make adjustments** (`m`) — cloud only: one free-form input POSTed to `/sessions/{id}/messages` on the session that made the PR; shows its link (Enter opens it), then returns to the list, where working sessions show a spinner and auto-refresh every 10s (a live session whose `status_detail` is `waiting_for_user` etc. shows its PR state like a suspended one — `open`, `merged`, … or `no PR` — with no spinner). Free-form text never starts a local process.
- **Mark complete** (`C`) / **Delete** (`D`, shortcuts on the detail screen and list preview) — y/N confirmation (complete asks "You are marking this complete and it will be removed from this list"; delete names the tag being removed), then `PUT /sessions/{id}/tags`: delete drops the list tag, complete swaps it for `completed-perf-fix` (rendered cyan `completed` wherever such a session is listed, e.g. `--tag completed-perf-fix`). The cloud session and its PR are never touched; the row just leaves the list.

Enter on the scan automation row opens its most recent run (newest **root** session with that `automation_id`, on `?tab=scan_findings&stage=unassigned`; else the automation page); an automation the API can't return is hidden (still retried on the 5-minute poll / `r`). The scan automation id, repo mappings and the deploy playbook are set in Settings (`s`).

`--mock` fakes all of it: Deploy stops short of the checkout/`devin` spawn and reports what it would run, a cloud follow-up flips the session to `working` for ~12s, and the automations come from the fixture.

## Notes

- `.cou-ads-perf/config.json` holds the API key and org id and is gitignored; `.cou-ads-perf/playbooks.json` is safe to commit.
- Setup is a guided wizard (progress header, Enter skips optional steps, Esc goes back): org id → key (validated against that org; list/tag-filter/automations required, messages optional) → repo mapping (`owner/repo` + local path of the galaxy clone; both empty skips) → scan automation → summary with a devin-CLI warning. Settings has an `organization id` row; both go through `changeCredentials`, which — whenever the effective org id *or* key changes — supersedes in-flight loads, drops cached rows/transcripts/automations and reloads. Env-pinned `DEVIN_ORG_ID` / `DEVIN_API_KEY` values are shown read-only in Setup (Enter validates that exact pair) and Settings refuses to edit a pinned or empty org id. `messagesEnabled` flips off only on a definitive 401/403/404 from the messages probe (`messagesEnabledAfter`).
- The API's `status=` filter is ignored server-side; suspended filtering is client-side.
- TUI smoke-testing works well with tmux: `tmux new-session -d -x 120 -y 36 "pnpm dev --mock"`, `send-keys`, `capture-pane -p`. Wait ~3s after start before sending keys.
