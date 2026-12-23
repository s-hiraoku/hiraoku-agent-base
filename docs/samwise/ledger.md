# samwise の台帳

このリポジトリに安全策がそろっているかを、正しさの 7 層に沿って 1 行ずつ確かめる表です。`check` はリポジトリの最上位で動かすシェルの 1 行で、終了コード 0 なら `pass` です。表の中の `\|` は `|` と読み替えて実行します。

- 層: 1 形（型と境界）、2 静的解析、3 テスト、4 形式手法、5 実行時、6 フィードバックループ、7 エージェントの判断
- `fail` は安全策がまだ無いという意味で、今動いているものが壊れているという意味ではありません。
- `manual` はコマンドで確かめられない行です。

| id | layer | row | check | status | note |
| --- | --- | --- | --- | --- | --- |
| ts-strict | 1 | TypeScript の strict が有効 | `node -e 'process.exit(JSON.parse(require("fs").readFileSync("tsconfig.json")).compilerOptions.strict===true?0:1)'` | pass |  |
| ts-indexed-access | 1 | 配列や辞書の要素が無い場合を、型が必ず扱わせる（noUncheckedIndexedAccess） | `node -e 'process.exit(JSON.parse(require("fs").readFileSync("tsconfig.json")).compilerOptions.noUncheckedIndexedAccess===true?0:1)'` | fail | いま有効にすると src に 71 件の型エラーが出る。 |
| core-boundary-ci | 1 | 通信の中核が製品、Task、MCP、OAuth、HTTP に依存しない規則を、CI が構文木で確かめる | `python3 -c 'import json;d=json.load(open("verification/design/contract.json"));exit(not(any(c["id"]=="ast-boundary" and c["kind"]=="command" for c in d["checks"]) and any("ast-boundary" in r["checks"] for r in d["requirements"])))' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'hirastack run .*verification/design/contract\.json.* --execute'` | pass |  |
| lint-ci | 2 | ESLint が src、test、scripts を対象に CI で動く | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'run: npm run lint$' && node -p 'require("./package.json").scripts.lint' \| grep -qE '^eslint .*src test scripts/'` | pass |  |
| type-check-ci | 2 | src、運用ツール、図のツールの型検査が CI で動く | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'run: npm run typecheck$' && node -p 'require("./package.json").scripts.typecheck' \| grep -qE 'tsc --noEmit && .*tsconfig\.tools\.json.*tsconfig\.diagrams\.json'` | pass |  |
| type-check-tests | 2 | test/ の JavaScript も型検査の対象に入っている | `grep -lE '"checkJs": *true' tsconfig*.json \| xargs -r grep -lE '"test/' \| grep -q .` | fail |  |
| no-suppressions | 2 | lint や型検査を止めるコメントが src、scripts、test に無い | `! git grep -qE 'eslint-disable\|@ts-(ignore\|nocheck\|expect-error)' -- src scripts test` | pass |  |
| unused-code | 2 | 使われていないコード（変数、export、ファイル、依存パッケージ）の検出が CI で動く | `{ grep -hvE '^ *#' .github/workflows/*.yml; node -p 'const s=require("./package.json").scripts;[s.lint,s.typecheck,s["test:tools"]].join("\n")'; } \| grep -qE '\b(knip\|ts-prune\|ts-unused-exports)\b'` | fail | npm run lint に足せば、workflow を変えずに CI で動く。 |
| python-lint-ci | 2 | Hermes プラグインの Python の lint か型検査が CI で動く | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE '\b(ruff\|flake8\|pylint\|mypy\|pyright)\b'` | fail | 直すには workflow の変更が要る。samwise は .github/workflows/ を変えられないので、オーナーの作業になる。 |
| generated-files | 2 | 生成したファイル（Hermes プラグインと図）が元と一致することを CI が確かめる | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'desktop/build\.mjs --check' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'render-mermaid\.mjs --check'` | pass |  |
| tests-ci | 3 | test/ 直下の JavaScript のテスト全体と、運用ツールのテストが CI で動く | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'node --test .*test/\*\.test\.js' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'run: npm run test:tools$'` | pass |  |
| subfolder-tests-ci | 3 | test/ の下のフォルダにあるテストも、1 つ残らず CI で動く | `for f in $(git ls-files 'test/*/*.test.*'); do grep -qF -e "$f" -e "$(dirname $f)/*.test.${f##*.}" .github/workflows/*.yml verification/design/contract.json \|\| exit 1; done` | fail | test/delivery-lab の contracts.test.js と harness.test.js が動いていない。手元では 15 件とも合格する。 |
| hermes-tests-ci | 3 | Hermes プラグインの通信のテストが CI で動く | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'pytest experiments/hermes-desktop-adapter/tests/test_backend\.py'` | pass |  |
| crash-test-ci | 3 | 受信した側のプロセスを強制終了し、開き直した後に元の ACK と突き合わせるテストが CI で動く | `python3 -c 'import json;d=json.load(open("verification/design/contract.json"));exit(not(any(c["id"]=="js-process-crash" and c["kind"]=="command" for c in d["checks"]) and any("js-process-crash" in r["checks"] for r in d["requirements"])))' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'hirastack run .*verification/design/contract\.json.* --execute'` | pass |  |
| property-tests | 3 | メッセージの形式とアドレスの読み取りを、性質ベースのテストか fuzzing で確かめる | `git grep -qE 'from "fast-check"' -- 'test/*.test.js'` | fail | test/ 直下に置けば、workflow を変えずに CI で動く。 |
| mutation-tests | 3 | 変異テストが CI で動く | `{ grep -hvE '^ *#' .github/workflows/*.yml; node -p 'const s=require("./package.json").scripts;[s.lint,s.typecheck,s["test:tools"]].join("\n")'; } \| grep -qE '\bstryker\b'` | fail | 直すには workflow の変更が要る。samwise は .github/workflows/ を変えられないので、オーナーの作業になる。 |
| delivery-model | 4 | 配送の状態（貸し出し、ACK、期限、再送）で、同じ伝言を二重に渡したり失ったりしないことを、有界な全数探索かモデル検査で CI が確かめる | `git ls-files \| grep -qE '\.(tla\|qnt\|als\|lean\|dfy)$\|verify[_-]invariants\.(py\|mjs\|ts)$' && { grep -hvE '^ *#' .github/workflows/*.yml; cat verification/design/contract.json; } \| grep -qE 'tlc\|quint\|alloy\|dafny\|verify[_-]invariants'` | fail | 検証契約の check に足せば、workflow を変えずに CI で動く。 |
| durable-ack | 5 | 保存が終わる前に ACK しないことを、別の接続から読む観測で CI が確かめる | `python3 -c 'import json;d=json.load(open("verification/design/contract.json"));exit(not(any(c["id"]=="mcp-durable-roundtrip" and c["kind"]=="command" for c in d["checks"]) and any("mcp-durable-roundtrip" in r["checks"] for r in d["requirements"])))' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'hirastack run .*verification/design/contract\.json.* --execute'` | pass |  |
| concurrency-sim | 5 | 複数のエージェントが同時に受信する動きを、決定的なシミュレーションで再現できる | manual | manual | どの道具で作るか決めてから、コマンドに置き換える。 |
| same-command | 6 | CI の検査をすべて動かす 1 つの npm スクリプトがあり、CI も同じものを使う | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'run: npm run (verify\|check)$'` | fail | npm run check は型検査だけ。直すには workflow の変更が要る。samwise は .github/workflows/ を変えられないので、オーナーの作業になる。 |
| toolchain-pinned | 6 | Node.js と npm の版が 1 か所で固定され、CI がそれを読んで確かめる | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'node-version-file: \.node-version' && grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'npm run check:toolchain' && ! grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE '^ *node-version: '` | pass |  |
| locked-install | 6 | CI の依存パッケージが lockfile どおりに入る | `grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'npm ci$' && ! grep -hvE '^ *#' .github/workflows/*.yml \| grep -qE 'npm (install\|i)$'` | pass |  |
| main-ci | 6 | マージした後の main でも、CI と設計の検証が動く | `for f in ci design-verification; do grep -q '^on: .*push' .github/workflows/$f.yml \|\| exit 1; done` | pass |  |
| nursery-ref-match | 6 | Garden Verify が呼ぶ workflow の版と、その中で使う nursery_ref の版が同じ | `[ "$(sed -nE 's/^ *uses: .*garden-reusable\.yml@([^ ]+).*/\1/p' .github/workflows/garden.yml)" = "$(sed -nE '/garden-reusable/,/^  [a-z]/s/^ *nursery_ref: "?([^" ]+)"?.*/\1/p' .github/workflows/garden.yml)" ]` | fail | workflow は v0.7.0、nursery_ref は v0.3.0。直すには workflow の変更が要る。samwise は .github/workflows/ を変えられないので、オーナーの作業になる。 |
| actions-pinned | 6 | GitHub Actions がすべてコミット SHA で固定されている | `! grep -hE '^ *(- )?uses: ' .github/workflows/*.yml \| grep -vE 'uses: \./\|@[0-9a-f]{40}( \|$)' \| grep -q .` | fail | 直すには workflow の変更が要る。samwise は .github/workflows/ を変えられないので、オーナーの作業になる。 |
| job-timeouts | 6 | CI のすべての job に時間の上限がある | `for f in .github/workflows/*.yml; do [ "$(grep -c '^ *runs-on:' "$f")" -le "$(grep -c '^    timeout-minutes:' "$f")" ] \|\| exit 1; done` | pass |  |
| agent-entry | 7 | エージェント向けの入口（AGENTS.md か CLAUDE.md）があり、push の前に動かすコマンドが書いてある | `cat AGENTS.md CLAUDE.md 2>/dev/null \| grep -q 'npm '` | fail |  |
| native-recipient | 7 | 実際の製品（Claude Code など）が伝言を受け取り、保存してから ACK する | manual | manual | 検証契約の native-recipient と同じ。実機での証拠が要る。 |

## 調査の記録

- 2026-12-23: 初回の調査。28 行を追加した（pass 14、fail 12、manual 2）。すべての check を 2 回ずつ実行した。pass の行は、写しの中で安全策を外すと fail になることを、fail の行は、写しの中で安全策を足すと pass になることを確かめた。
