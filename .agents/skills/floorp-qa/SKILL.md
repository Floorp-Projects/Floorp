---
name: floorp-qa
description: 領域別の Floorp 機能 QA を subagent に割り当て、結果をローカルレポートにまとめる
argument-hint: "<area|all> [scope] 例: /floorp-qa workspaces-backup P0"
allowed-tools:
  - read
  - exec
  - grep
  - glob
triggers:
  - user
---

# Floorp QA オーケストレーター

Floorp の包括的 QA を統括する。領域ごとの QA は共通エグゼキュータ `floorp-qa-legacy-run` に委譲し、
結果を集約してレポートにまとめる。

## 領域

`.agents/qa/matrix/<area>.yaml` があれば、その領域は実行できる。領域ごとの skill は無い。
`all` なら `.agents/qa/matrix/*.yaml` を全部対象にする。
matrix が無い領域を指定されたら、未実装としてユーザーに伝える(README の候補表を参照)。

## 実行手順

1. 引数を解釈する: `<area>` と任意の scope(`P0`/`P1`/`all`/ID 列)。
   引数がなければユーザーに対象を確認する
2. `.agents/qa/harness.md` を読み、実行環境の前提(qa-drive が動くか、
   対象ビルドは何か)を把握する
3. 領域ごとに `/floorp-qa-legacy-run <area> <scope>` を subagent として呼び出す。
   複数領域なら直列で1つずつ実行する(ブラウザインスタンスの競合を避けるため並列にしない)
4. 各 subagent の報告を集約する:
   - `_dist/qa-results/<run>/` の verdicts.jsonl / report.md / summary.json を確認
   - 報告と実ファイルの整合をスポットチェックする(pass 主張の証跡が存在するか)
   - `feature-host` では、対象ソースの完全なコミット ID を指定し、次のコマンドで要求した範囲を照合する。
     `python3 -B .agents/qa/tools/verify-run.py .agents/qa/matrix/feature-host.yaml "$run_dir" --scope "$scope" --expect-source "$tested_commit"`。
     証跡の不備は修正・再実施し、未合格の項目は ID と理由を報告する。全件実施時には
     `--require-pass P0` でも検算して、P0 の判定と全件の判定を両方記載する。
5. 統合レポートをローカルに保存する。ユーザーが Discord への投稿と宛先を明示的に許可した場合に限り、
   本文と添付を確認して実 URL・トークン・ユーザーデータを除き、許可されたチャンネルに投稿する。

```bash
python3 .agents/qa/tools/discord-post.py \
  --message "<統合要約>" \
  --file <run_dir>/report.md \
  --file <run_dir>/verdicts.jsonl \
  --thread-name "Floorp QA <area> <date>" \
  --channel "<許可されたチャンネル ID>"
```

   - 要約は **fail/blocked を先頭に**、項目 ID と1行理由を列挙し、
     pass は集計数のみ。release-blocker 関連の発見を最上位に書く
   - 認証情報未設定(終了コード3)なら: ローカルの report.md パスを報告し、
     `.agents/qa/local.env` に `DISCORD_BOT_TOKEN`/`DISCORD_CHANNEL_ID` が必要なことを
     ユーザーに伝える(秘密はリポジトリに書かない)
   - 途中失敗した場合は出力された投稿 ID を確認し、同じ要約を再投稿する前に宛先の状態を確認する
6. 最終報告をユーザーに返す: 集計、fail/blocked の一覧、証跡パス、Discord 投稿状況

## カバレッジ追跡

- matrix の項目数に対する実行・pass 率を報告に含める
- `manual-required` が多い領域は、自動化できない理由を分類しユーザーに提示する

## 禁止事項

- subagent の報告を検証なしに鵜呑みにして Discord に流さない(証跡の存在確認をする)
- fail を隠さない。pass 率を盛らない
- 並列で複数の QA subagent を走らせない(ブラウザインスタンス・ポート競合)
