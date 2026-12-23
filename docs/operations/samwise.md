# Gardening HAB with samwise

samwise is a codebase gardener. It pulls weeds that keep coming back (repeated
mistakes, comments that restate code, lint suppressions, duplicate helpers) and
turns each one into a rule (architecture, type, lint, test). HAB uses the samwise
skills from the [hirastack](https://github.com/s-hiraoku/hirastack) plugin:
`samwise-getting-started`, `samwise-survey` and `samwise-gardening`. The method
comes from [pstack](https://github.com/cursor/plugins/tree/main/pstack).

This has nothing to do with the Nursery garden in this repository
(`.garden/garden.toml`, the `Garden Verify` workflow and its `/garden resume` and
`/garden feedback` PR comments). A samwise pass must not edit any path in
`[delegation].forbidden_paths` of [`.garden/garden.toml`](../../.garden/garden.toml),
which today is `.garden/**`, `docs/specs/**`, `.github/workflows/**` and
`scripts/**`. If the two lists ever differ, `garden.toml` wins.

## Enable the plugins

[`.claude/settings.json`](../../.claude/settings.json) declares the `hirastack` and
`cursor-plugins` marketplaces and enables `hirastack@hirastack` and
`pstack@cursor-plugins`. Each marketplace `ref` is a full commit SHA, so a refresh
or auto-update never loads upstream code that nobody here reviewed. A SHA `ref`
needs Claude Code v2.1.324 or later. Claude Code loads the marketplaces only after
you trust this folder, and then offers to install the plugins. To install them by
hand at the same commits:

```sh
claude plugin marketplace add s-hiraoku/hirastack@ce878fff26e18877c5c2e4f3a896e6964777e553
claude plugin install hirastack@hirastack
claude plugin marketplace add cursor/plugins@317409ed175db476b48faf419dd5625b6c140201
claude plugin install pstack@cursor-plugins
```

To take a newer hirastack or pstack, review the upstream diff, then change the SHA in
`.claude/settings.json` and in the commands above in one PR. The pstack SHA is
separate from `[common_harness].ref` in `garden.toml`: that pin is for Nursery and
predates `no-prose`, which `samwise-gardening` needs.

The pstack skills set `disable-model-invocation: true`, so the model cannot call
them as skills. `samwise-gardening` reads each one's `SKILL.md` from the installed
plugin instead, and stops if any is missing.

## Survey first, then garden

`samwise-gardening` works from a ledger: one table of safeguards, each with a shell
check that passes or fails. HAB has no ledger yet, so the first run is
`/hirastack:samwise-survey`. It writes only `docs/samwise/ledger.md` (or the path
chosen in `/hirastack:samwise-getting-started`) and opens it as one small PR. A new
tracked document must also be registered in
[`verification/design/contract.json`](../../verification/design/contract.json), or
the `automated-design-scope` check fails.

After the ledger is merged, run `/hirastack:samwise-gardening` at the repository root.
A pass starts only after the owner says yes. Work happens in a fresh `git worktree`
on its own branch, one small PR per weed, never merged by samwise. Before
committing, run `npm run lint`, `npm run typecheck` and `npm test`.

For an unattended run (`claude -p`), bound it with an allowlist, not a denylist.
`--allowedTools` only adds allow rules: it merges with allow rules already in the
job user's `~/.claude/settings.json` and `.claude/settings.local.json`, so pass
`--setting-sources project` to drop those, `--permission-mode dontAsk` to refuse
every tool use no rule allows, `--tools` to limit the built-in tools, and
`--disallowedTools "mcp__*"` to remove MCP tools. A `--disallowedTools` list of Bash
commands is not a boundary: a Bash rule matches the command as written, so
`Bash(git push *)` does not stop `git -C . push` or
`gh api -X POST repos/.../pulls`.

## Weekly offer

`/hirastack:samwise-getting-started` picks a scheduler, tells you which one and why,
and registers the offer only after you say yes. It tries the agent's own cloud
schedule first, then launchd on this Mac mini. The offer only proposes a pass: it
edits no repository file, comments on no PR and pushes nothing. Under launchd that
is enforced, because Claude reads the diffs with every tool turned off. In a cloud
schedule it is an instruction in the prompt, not a lock.

For launchd the skill runs its bundled `schedule.py`, which writes the LaunchAgent
`local.samwise.weekly-offer`, reads it back and fires one test run. Offers land in
`~/.samwise/offers/`. One job covers every repository you name, so run the skill once
for all of them, not once per repository. Ask the skill to check or remove the offer:
it runs the script's `status` or `uninstall`. Nothing in this repository installs or
loads the job.

### By hand, without the skill

Use this only if you don't use the skill's launchd job. Both use the same label, and
`schedule.py` refuses to install over a job it did not write. If you loaded this
template before, remove it first with the `bootout` step below. This job reads PRs
updated since a cutoff date with `gh` and writes one offer file for this repository.

Check that neither the label nor its plist belongs to an existing job. Create the
output folder first, because launchd does not create it:

```sh
mkdir -p -m 0700 ~/garden-reports
```

Then create a new 0600 file in `~/Library/LaunchAgents/` without overwriting other
jobs. This is a template, not a ready-to-load config. It runs Mondays at 09:00 local
time. The shell computes the cutoff date, passes the prompt as `$0`, and redirects
the reply with `>`, so each run replaces the offer file. Pointing `StandardOutPath`
at the offer file instead would append every week's offer below the old ones,
because launchd opens it in append mode.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.samwise.weekly-offer</string>
  <key>ProgramArguments</key><array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>since=$(date -v-7d +%Y-%m-%d) &amp;&amp; exec /ABSOLUTE/BIN/claude -p "$0 基準日: ${since}" --setting-sources project --permission-mode dontAsk --tools 'Bash,Read,Grep,Glob' --disallowedTools 'mcp__*' --allowedTools 'Bash(gh pr list *),Bash(gh pr view *),Bash(gh pr diff *),Read,Grep,Glob' &gt; /ABSOLUTE/HOME/garden-reports/offer-hiraoku-agent-base.md</string>
    <string>あなたは samwise です。読み取り専用です。s-hiraoku/hiraoku-agent-base で基準日以降に更新された PR を gh pr list --state all --search "updated:&gt;=基準日" で読み、無ければ「新しい PR はありません」とだけ書いてください。あれば PR ごとにタイトル・リンクと、目についた雑草（繰り返しの誤り、lint 抑制、重複ヘルパー、テスト不足）を 1〜2 文で挙げ、/hirastack:samwise-gardening で 1 パス剪定するかを尋ねてください。ファイルの変更、PR へのコメント、push、パスの開始はしないでください。</string>
  </array>
  <key>WorkingDirectory</key><string>/ABSOLUTE/CHECKOUT</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/ABSOLUTE/BIN/DIRS:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key><dict>
    <key>Weekday</key><integer>1</integer>
    <key>Hour</key><integer>9</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>/ABSOLUTE/HOME/garden-reports/offer-hiraoku-agent-base.err</string>
</dict></plist>
```

`gh` must be logged in, and `claude` must run headless for the job's user. Point
`WorkingDirectory` at a checkout that is not used for daily work. Check the plist
with `plutil -lint <plist>`. Load the job with
`launchctl bootstrap gui/$(id -u) <plist>`, and remove it with
`launchctl bootout gui/$(id -u)/local.samwise.weekly-offer`, then delete the plist.
The `.err` file is appended to on every run; truncate it when it grows.
