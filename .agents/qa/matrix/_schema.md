# QA matrix の書式

`.agents/qa/matrix/<area>.yaml` は 1 領域の QA 項目カタログ。実行役の skill
(`floorp-qa-legacy-run`)は領域の知識をここからしか得ないので、領域固有のことはすべて matrix に書く。
特定リリースに依存する情報(ブランチ名・版・検証に使ったビルド)は書かない。

テンプレートは `workspaces-backup.yaml`。

## トップレベル

| フィールド | 必須 | 内容 |
|---|---|---|
| `area` | ✅ | 領域名。ファイル名と一致させる。`/floorp-qa-legacy-run <area>` の引数になる |
| `title` | ✅ | 人間向けの領域名 |
| `target.featureCheck` | ✅ | 起動したインスタンスで機能の存在を観測する方法の列。どれか 1 つで確認できれば存在とみなし、どれも確認できなければ全項目 blocked |
| `target.note` | | 判定上の注意(例: 既定値の無い pref は「無い」根拠にならない) |
| `code` | | 関連ソースのパス。approach を書く・fail を調べるときの手がかり |
| `existingL0` | | 既存の colocated テスト。実際に通過したテスト名、対象のソース、項目に対応する assertion、実行ログを確認できた観点は L0 pass として記録できる |
| `sharedContext` | | 全項目に共通する前提知識(ファイル形式・既定値・UI の場所など) |
| `driverHints` | | 駆動方法。ビルド種別(packaged/dev)ごとの API や bridge、制約 |
| `runHints` | | 時間のかかる項目を圧縮する方法(pref・fixture・オブザーバ通知など) |
| `items` | ✅ | QA 項目の列(下記) |

## items の各項目

| フィールド | 必須 | 内容 |
|---|---|---|
| `id` | ✅ | 領域内で一意な ID(例: `A-39`) |
| `spec` | ✅ | 何が正しい挙動か |
| `tier` | ✅ | `L0`〜`L4`(harness.md の検証ティア) |
| `automation` | ✅ | `auto` / `semi` / `manual` |
| `approach` | ✅ | その tier でどう検証するか。実行役が迷わない具体さで書く |
| `priority` | ✅ | `P0`(release 判断に直結)/ `P1` / `P2` |
| `security` / `privacy` / `blocker` | | `true` なら該当。`blocker` の項目は report で最上位に扱う |
