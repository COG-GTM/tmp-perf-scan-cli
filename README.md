# cou-ads-perf

Terminal UI for managing the Devin sessions created by the performance-scan remediation automation: browse the fixes that have a PR, open the finding / session / PR, **Deploy** a fix locally (check out the PR branch and run the interactive `devin` CLI on it), **Make adjustments** (send a follow-up to the cloud session), and mark fixes complete. The list also shows the Performance Scan automation with its next run.

## Dependencies

| Dependency | Why | Check |
| --- | --- | --- |
| Node.js ≥ 22 | runtime (`engines.node`) | `node --version` |
| pnpm | install / run scripts (pnpm 10; see Setup and Commands for pnpm 12+) | `pnpm --version` |
| `git` | Deploy / Checkout run `git fetch origin pull/<n>/head` → `pr-<n>` (no GitHub CLI needed) | `git --version` |
| `devin` CLI, signed in | Deploy runs `devin --prompt-file …` in the checked-out repo; its login is separate from the API key below | `devin --version` |
| A local clone of the target repo (the galaxy repo) | Deploy / Checkout run inside the clone mapped to the PR's `owner/repo`; its `origin` must match | — |
| Devin **organization** API key + org id | all API calls go to `/v3/organizations/{org_id}/…` | Setup validates it |

Run-time npm packages (`ink`, `ink-spinner`, `open`, `react`) are installed by `pnpm install`.

## Setup

1. Fork this repo (e.g. into your GitHub Enterprise) and clone the fork.
2. Install and run:

   ```sh
   pnpm install
   pnpm run dev            # first run opens the setup wizard (org id → API key → optional steps)
   ```

   On pnpm 12+, `pnpm install` fails with `ERR_PNPM_IGNORED_BUILDS` for `esbuild`; run `pnpm install --config.strictDepBuilds=false` (or `pnpm approve-builds`) instead.

   `pnpm run dev --mock` runs against `fixtures/` without any credentials.

3. **Organization id** — `org_…`. Pasting a URL that contains `/organizations/<id>` also works.
4. **Devin API key** — on the Devin API page create a **Service User** with the *Ads Galaxy Service User* role (an org role that grants **View sessions**, **Manage sessions** and **View automations** — nothing enterprise-scoped is needed) and create an API key for it. The wizard validates the key against the org and only saves it when list sessions, filter by tag and read automations succeed (read messages is optional — transcript features are disabled without it).
5. **Repo mapping** — wizard step 3 or Settings → `repo mapping`: the galaxy repo's GitHub `owner/repo` → the path of your local clone (`~` and relative paths are stored as absolute). This is the only way Deploy / Checkout find a checkout (nothing is guessed from a directory); more repos can be mapped in Settings.
6. **Scan automation id** (wizard step 4 or Settings → `scan automation id`) — the Performance Scan (findings) automation, `auto-…` (the prefix is added if omitted; the automation page URL can be pasted). Optional; the row is hidden when unset or unreadable, and it opens the newest scan run on its findings tab.

Config lives in `.cou-ads-perf/config.json` (mode 600, gitignored). Environment overrides: `DEVIN_ORG_ID`, `DEVIN_API_KEY`.

## Commands

```sh
pnpm dev                      # TUI
pnpm dev list [--json]        # print sessions and exit
pnpm dev setup                # re-run Setup
pnpm typecheck && pnpm build  # dist/cli.js (required before linking globally)
pnpm test
pnpm setup                    # one-time: configure pnpm global bin dir (reload shell after)
pnpm link --global            # pnpm 10: expose the `cou-ads-perf` command (run `pnpm build` first)
pnpm add -g .                 # pnpm 12+: expose the `cou-ads-perf` command (run `pnpm build` first)
```

See `AGENTS.md` for the code layout and the cloud ↔ local workflow.
