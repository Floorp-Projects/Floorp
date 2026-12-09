# Floorp の QA ゲート設計案

PR の QA は、新機能や既存機能の操作・データ・更新に影響する変更をマージできるかを判定する。リリースの QA は、基本機能と前回の Stable からの変更を検証し、候補パッケージを公開できるかを判定する。両方で、詳細な項目作成、監査、Linux・Windows・macOS での Agentic QA、CI による判定の順に進める。

## QA 項目の配置

- 機能固有の項目は、関連するテストと同じように、実装を持つディレクトリの `_qa/` に置く。新機能の PR では、その機能を検証する項目の追加を必須にする。
- 項目が少ないうちは `_qa/cases.yaml` にまとめる。増えたら `backup.yaml`、`restore.yaml`、`recovery.yaml` のようにシナリオ単位で分ける。CI は対象ディレクトリの `_qa/*.yaml` をまとめて読む。
- 項目 ID は機能内で一意にし、ファイル分割や移動後も維持する。項目には仕様の根拠、前提、操作手順、期待結果、合否を判断する観測方法を記述する。
- インストールやセッション復元など、毎回実施するリリース共通項目はリポジトリ直下の `_qa/` に置く。

## PR の QA

1. 新機能に加え、操作手順・保存データ・更新に影響する既存機能の変更やバグ修正を対象とする。文書だけの変更や挙動が同じリファクタリングは対象外とする。実装担当が仕様と差分を確認し、同じ PR の `_qa/` に新機能の項目を追加する。既存機能では該当項目を選び、差分を検証するために必要な項目を追加・更新する。
2. Devin Review の Custom Reviewer が、Floorp の `main` にある監査 Skill に従って、仕様と差分を照合する。`_qa/` の追加漏れ、重要ケースの不足、合否を観測できない手順を修正必須として PR に指摘し、必要な操作と確認すべき結果を示す。軽微な改善は通常のレビューで参考提案とする。修正後のコミットで再監査する。 [Custom Reviewers とリポジトリの Skill](https://docs.devin.ai/work-with-devin/devin-review#custom-reviewers)
3. 監査の専用チェック `Devin Review / QA` は、監査が完了し、未解決の指摘がゼロなら合格とする。CI は PR の最新コミットでの合格を確認し、そのコミットのビルドで Linux・Windows・macOS の QA を実行する。対象 PR のマージには、３ OS すべてで各 OS に適用される必須項目の合格を求める。 [専用チェックの合格条件](https://docs.devin.ai/work-with-devin/devin-review#findings-and-ci-checks)

## リリースの QA

1. 作成を担当する Devin セッションが、共通項目に前回の Stable と候補版の差分に応じた項目を加える。共通項目には新規インストール、初回起動、タブとウィンドウ、設定の保存、セッション復元を含める。差分項目では変更の影響範囲と、旧版から更新したときのプロファイルや設定の移行を確認する。
2. 作成とは別の Devin セッションが今回の項目一式を監査し、基本機能・変更の影響範囲・更新時の移行を確認できるかを審査する。承認後、実際に公開する署名済みパッケージで Linux・Windows・macOS の QA を実行する。更新の検証には前回の Stable で作ったテスト用プロファイルを使う。
3. 現行の成果物検証の後に QA を実行し、合格してから公開承認に進む。 [公開ワークフロー](https://github.com/Floorp-Projects/Floorp/blob/main/.github/workflows/publish_release.yml)

Stable の公開には、Windows x86_64、Linux x86_64・aarch64、macOS x86_64・aarch64 の５構成すべてで、実際に公開するパッケージの共通項目の合格を必須とする。差分項目は影響を受ける構成で実行する。DEB・PPA・Portable などの配布経路ごとの必須項目は別途決める。 [現行の成果物検証](https://github.com/Floorp-Projects/Floorp/blob/main/.github/workflows/package_and_publish_release.yml#L439-L451)

## Skills と CI の役割

| 役割 | 責務 |
| --- | --- |
| 項目作成 Skill | 仕様、差分、既存項目を読み、再現可能な QA 項目を作る。 |
| 監査 Skill | 項目を仕様と照合し、承認または根拠付きの差し戻しを記録する。 |
| 実行 Skill | 監査済みの項目を対象ビルドで実行し、項目ごとの判定と証跡を残す。 |
| CI | 対象の項目が承認されたら各 OS の実行を開始する。実行結果が承認済みの項目と対象ビルドに対応していることを確認し、ゲートを判定する。 |

CI の合格条件は、承認済みの必須項目が対象の全構成で証跡付きで成功すること。結果には項目 ID、対象構成、ビルド、期待値と観測結果、証跡を記録する。実行不能は `blocked`、人の確認が必要な項目は `manual-required` とし、確認結果がそろうまで必須項目は未完了と扱う。項目定義は Git に、実行結果・ログ・スクリーンショットは CI の成果物に保存する。

製品不具合が見つかった場合は、修正後の再検証が合格するまでゲートを止める。環境障害で自動判定できない場合は、指定メンテナーが同じビルド・対象構成・項目を手動で確認し、結果と証跡を記録すれば、その結果でゲートを判定できる。

以前の Skill からは、領域別の項目表、使い捨てプロファイル、項目ごとの証跡を引き継ぐ。PR が QA 対象かを CI で判定する方法は実装時に決める。 [以前の QA Skill](https://github.com/Floorp-Projects/Floorp/pull/3213)

## Agent の実行方式

リリースの監査と、PR・リリースの QA には、Devin CLI の ACP 接続で SWE-2 Flash を使う。QA の実行は、Devin に接続する QA コントローラーと、Floorp を起動する GitHub-hosted runner で行う。 [Devin CLI の ACP](https://docs.devin.ai/cli/reference/commands#devin-acp) · [SWE-2 Flash](https://cognition.com/blog/swe-2-flash)

- **QA コントローラー**は、事前にサインインした Devin CLI に標準入出力で接続し、承認済み項目とランナーから届く観測結果を Devin に渡す。Devin が選んだ許可済みの操作を、対象のランナーに送る。画面操作はランナーが担うため、コントローラーの設置先にはデスクトップ環境のない Linux ホストも候補にできる。 [Devin CLI の対応 OS](https://docs.devin.ai/cli)
- **GitHub-hosted runner** は、使い捨てのプロファイルで対象ビルドを起動し、指示された操作を実行する。観測結果と画面の証跡を GitHub Actions の成果物に保存する。Devin の認証情報は QA コントローラーに保持する。

### GitHub-hosted runner での試験結果

公開済みの Floorp `v12.21.4` を使った最初の試験では、手元の Windows PC でコントローラーを動かした。コントローラーは、実行 ID・試行番号・コミットにひも付けた GitHub のコミットステータスでキー操作を送り、Actions の成果物から観測結果を受け取った。Devin には試験用ページの状態を渡し、スクリーンショットは証跡として照合した。

- Windows x86_64、macOS x86_64・aarch64、Linux x86_64 で `swe-2-flash-medium` が連続する２回の操作を選んだ。入力記録２件とスクリーンショット３枚を、同じ Floorp セッションのものとして照合できた。 [Windows x64](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48207076603) · [macOS Intel](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48206111158) · [macOS Apple Silicon](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48206111103) · [Linux x64](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48206286169)
- コントローラーを画面のない Ubuntu 24.04 x86_64（WSL2）で起動し、Linux 版の Devin CLI が保存済みの認証で Windows x86_64 ランナー上の Floorp を操作できた。`swe-2-flash-medium` による２回の入力と３枚のスクリーンショットを照合した。 [Linux コントローラーでの試験](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48227222088)
- GitHub-hosted Ubuntu x86_64 の新規環境で、Devin API のサービスユーザーキーを `WINDSURF_API_KEY` として渡し、ネイティブの `devin acp` で認証できた。同じジョブで `swe-2-flash-medium` が Floorp の試験用ページを操作し、MCP の実行記録、ブラウザーのクリック記録、スクリーンショットを確認した。 [Runner 内での認証・操作試験](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48229769741)
- 同じ Actions ワークフローで GitHub-hosted Ubuntu x86_64 のコントローラーと Windows x86_64 の Floorp ジョブを並行実行した。Devin の認証情報を持つのは Ubuntu ジョブだけ。GitHub のコミットステータスと Actions の成果物を中継に、`swe-2-flash-medium` が選んだ２回のキー入力と３段階の観測・画面を照合できた。 [Runner 間の試験](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48230603303)
- Stable の５構成すべてで、単体のデスクトップ試験と ACP の初期接続が通った。Linux aarch64 でのコントローラー経由の Devin 操作は未検証。 [デスクトップ試験](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48093390295) · [ACP 初期接続](https://github.com/Ryosuke-Asano/floorp-actions-qa-probe/actions/runs/48093953956)

## 導入前の確認

- 契約中のアカウントで Custom Reviewer と専用チェックを使えることを確認する。必要な `_qa/` が欠けた PR に指摘が付き、修正後のコミットで再監査が合格してから各 OS の QA が始まることを確かめる。
- QA コントローラーの本番の設置先と、ワークフローからの起動方法を決める。Linux ホストで保存済みの認証を使う方式と、信頼済みの GitHub-hosted Ubuntu ジョブでサービスユーザーキーを使う方式が候補になる。PR のビルドを実行する環境から Devin の認証情報にアクセスできないことと、認証の更新・復旧手順を確認する。
- Linux aarch64 でコントローラー経由の操作を検証する。その後、Stable の５構成で署名済み候補パッケージ、PR の３ OS で対象コミットのビルドを使い、それぞれ監査済みの代表項目を実行して、操作・証跡保存・ゲート判定まで確認する。 [ランナーの指定](https://github.com/Floorp-Projects/Floorp/blob/main/.github/workflows/verify-release-artifact.yml#L110-L126) · [GitHub-hosted runner](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories)
- GitHub-hosted runner で必要な操作ができない構成は、同じ OS とアーキテクチャの別ランナーを検討する。環境障害時の手動確認も同じ構成と候補で行い、必須の結果がそろうまで公開を止める。
