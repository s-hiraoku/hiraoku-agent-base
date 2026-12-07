# Gardening HAB with samwise

samwise is a codebase gardener. It pulls weeds that keep coming back (repeated
mistakes, comments that restate code, lint suppressions, duplicate helpers) and
turns each one into a rule (architecture, type, lint, test). HAB uses the samwise
skills from the [hirastack](https://github.com/s-hiraoku/hirastack) plugin:
`samwise-getting-started` and `samwise-gardening`. The method comes from
[pstack](https://github.com/cursor/plugins/tree/main/pstack).

This has nothing to do with the Nursery garden in this repository
(`.garden/garden.toml`, the `Garden Verify` workflow and its `/garden resume` and
`/garden feedback` PR comments). A samwise pass must not edit `.garden/**`,
`.github/workflows/**` or `docs/specs/**`, the same paths `garden.toml` forbids to
delegated agents.

## Enable the plugins

[`.claude/settings.json`](../../.claude/settings.json) declares the `hirastack` and
`cursor-plugins` marketplaces and enables `hirastack@hirastack` and
`pstack@cursor-plugins`. Claude Code asks to install them when it first trusts this
folder. To install them by hand:

```sh
claude plugin marketplace add s-hiraoku/hirastack
claude plugin install hirastack@hirastack
claude plugin marketplace add cursor/plugins
claude plugin install pstack@cursor-plugins
```

The pstack skills set `disable-model-invocation: true`, so the model cannot call
them as skills. `samwise-gardening` reads each one's `SKILL.md` from the installed
plugin instead, and stops if any is missing.

## Run a pass

In Claude Code at the repository root, run `/hirastack:samwise-gardening`, or
`/hirastack:samwise-getting-started` to choose repos and the weekly time first.
A pass starts only after the owner says yes. Work happens in a fresh `git worktree`
on its own branch, one small PR per weed, never merged by samwise. Before
committing, run `npm run lint`, `npm run typecheck` and `npm test`.

For an unattended trial, deny what the owner has not approved instead of relying on
the prompt, for example
`--disallowedTools "Bash(git push:*),Bash(gh pr create:*),Bash(gh pr merge:*)"`.

## Weekly offer under a user LaunchAgent

`samwise-getting-started` schedules the weekly offer with the agent's own scheduling
feature. On this Mac mini you can use a user LaunchAgent instead. The job only
proposes a pass: it reads the last 7 days of PRs with `gh` and writes an offer file.
It edits no file, comments on no PR and pushes nothing. Nothing in the repository
installs or loads it.

Check that neither the label nor its plist belongs to an existing job. Create a new
0600 file in `~/Library/LaunchAgents/` without overwriting other jobs. This is a
template, not a ready-to-load config. It runs Mondays at 09:00 local time and
overwrites the same offer file each week:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.samwise.weekly-offer</string>
  <key>ProgramArguments</key><array>
    <string>/ABSOLUTE/BIN/claude</string>
    <string>-p</string>
    <string>あなたは samwise です。読み取り専用です。s-hiraoku/hiraoku-agent-base で過去 7 日に更新された PR を gh で読み、新しい PR が無ければ「新しい PR はありません」とだけ書いてください。あれば PR ごとにタイトル・リンクと、目についた雑草（繰り返しの誤り、lint 抑制、重複ヘルパー、テスト不足）を 1〜2 文で挙げ、/hirastack:samwise-gardening で 1 パス剪定するかを尋ねてください。ファイルの変更、PR へのコメント、push、パスの開始はしないでください。</string>
    <string>--allowedTools</string>
    <string>Bash(gh pr list:*),Bash(gh pr view:*),Bash(gh pr diff:*),Read,Grep,Glob</string>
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
  <key>StandardOutPath</key><string>/ABSOLUTE/HOME/garden-reports/offer-hiraoku-agent-base.md</string>
  <key>StandardErrorPath</key><string>/ABSOLUTE/HOME/garden-reports/offer-hiraoku-agent-base.err</string>
</dict></plist>
```

`gh` must be logged in, and `claude` must run headless for the job's user. Point
`WorkingDirectory` at a checkout that is not used for daily work. Load the job with
`launchctl bootstrap gui/$(id -u) <plist>`, and remove it with
`launchctl bootout gui/$(id -u)/local.samwise.weekly-offer`, then delete the plist.
