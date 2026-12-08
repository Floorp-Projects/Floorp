# Floorp の QA ゲート設計案

PR の QA は、新機能をマージできるかを判定する。リリースの QA は、基本機能と前回の Stable からの変更を検証し、候補パッケージを公開できるかを判定する。両方で、詳細な項目作成、監査、Linux・Windows・macOS での Agentic QA、CI による判定の順に進める。

## QA 項目の配置

- 機能固有の項目は、関連するテストと同じように、実装を持つディレクトリの `_qa/` に置く。新機能の PR では、その機能を検証する項目の追加を必須にする。
- 項目が少ないうちは `_qa/cases.yaml` にまとめる。増えたら `backup.yaml`、`restore.yaml`、`recovery.yaml` のようにシナリオ単位で分ける。CI は対象ディレクトリの `_qa/*.yaml` をまとめて読む。
- 項目 ID は機能内で一意にし、ファイル分割や移動後も維持する。項目には仕様の根拠、前提、操作手順、期待結果、合否を判断する観測方法を記述する。
- インストールやセッション復元など、毎回実施するリリース共通項目はリポジトリ直下の `_qa/` に置く。

## PR の QA

1. 実装担当が仕様と PR の差分から新機能の対象範囲を確認し、同じ PR で該当する `_qa/` に項目を追加する。
2. Devin Review の Custom Reviewer が、Floorp の `main` にある監査 Skill に従って、仕様と差分を照合する。`_qa/` の追加漏れ、重要ケースの不足、合否を観測できない手順を修正必須として PR に指摘し、必要な操作と確認すべき結果を示す。軽微な改善は通常のレビューで参考提案とする。修正後のコミットで再監査する。 [Custom Reviewers とリポジトリの Skill](https://docs.devin.ai/work-with-devin/devin-review#custom-reviewers)
3. 監査の専用チェック `Devin Review / QA` は、監査が完了し、未解決の指摘がゼロなら合格とする。CI は PR の最新コミットでの合格を確認し、そのコミットのビルドで Linux・Windows・macOS の QA を実行する。必須項目の結果を検証し、マージ可否を判定する。 [専用チェックの合格条件](https://docs.devin.ai/work-with-devin/devin-review#findings-and-ci-checks)

## リリースの QA

1. 作成を担当する Devin セッションが、共通項目に前回の Stable と候補版の差分に応じた項目を加える。共通項目には新規インストール、初回起動、タブとウィンドウ、設定の保存、セッション復元を含める。差分項目では変更の影響範囲と、旧版から更新したときのプロファイルや設定の移行を確認する。
2. 作成とは別の Devin セッションが今回の項目一式を監査し、基本機能・変更の影響範囲・更新時の移行を確認できるかを審査する。承認後、実際に公開する署名済みパッケージで Linux・Windows・macOS の QA を実行する。更新の検証には前回の Stable で作ったテスト用プロファイルを使う。
3. 現行の成果物検証の後に QA を実行し、合格してから公開承認に進む。 [公開ワークフロー](https://github.com/Floorp-Projects/Floorp/blob/main/.github/workflows/publish_release.yml)

## Skills と CI の役割

| 役割 | 責務 |
| --- | --- |
| 項目作成 Skill | 仕様、差分、既存項目を読み、再現可能な QA 項目を作る。 |
| 監査 Skill | 項目を仕様と照合し、承認または根拠付きの差し戻しを記録する。 |
| 実行 Skill | 監査済みの項目を対象ビルドで実行し、項目ごとの判定と証跡を残す。 |
| CI | 対象の項目が承認されたら各 OS の実行を開始する。実行結果が承認済みの項目と対象ビルドに対応していることを確認し、ゲートを判定する。 |

CI の合格条件は、承認済みの必須項目が対象の全 OS で証跡付きで成功すること。結果には項目 ID、OS、ビルド、期待値と観測結果、証跡を記録する。実行不能は `blocked`、人の確認が必要な項目は `manual-required` とし、確認結果がそろうまで必須項目は未完了と扱う。項目定義は Git に、実行結果・ログ・スクリーンショットは CI の成果物に保存する。

以前の Skill からは、領域別の項目表、使い捨てプロファイル、項目ごとの証跡を引き継ぐ。新機能と判定する方法は実装時に決める。 [以前の QA Skill](https://github.com/Floorp-Projects/Floorp/pull/3213)

## Agent の実行方式

リリースの監査と、PR・リリース両方の各 OS での QA には、Devin CLI の ACP 接続で SWE-2 Flash を使う。各 OS の実行 Agent は承認済みの項目に沿ってランナー上で対象ビルドを操作し、項目ごとの観測結果と証跡を残す。 [Devin CLI の ACP](https://docs.devin.ai/cli/reference/commands#devin-acp) · [SWE-2 Flash](https://cognition.com/blog/swe-2-flash)

## 導入前の確認

- 契約中のアカウントで Custom Reviewer と専用チェックを使えることを確認する。必要な `_qa/` が欠けた PR に指摘が付き、修正後のコミットで再監査が合格してから各 OS の QA が始まることを確かめる。
- CI から Devin CLI の認証とモデル選択ができることを確認する。Linux・Windows・macOS でそれぞれ代表項目を１件通し、Floorp の操作から判定と証跡の保存までを検証する。
