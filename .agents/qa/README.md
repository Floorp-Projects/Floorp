# Floorp QA システム

Floorp の全機能を包括的に QA するための skill + matrix + harness 群。

**対応プラットフォーム: macOS / Linux のみ。** harness CLI の `qa-drive` は Windows では動かない。

## 構成

```
.agents/
├── qa/
│   ├── README.md            このファイル
│   ├── harness.md           検証ティア・qa-drive・証跡ルールの全知識(必読)
│   ├── local.env.example    Discord 認証情報のテンプレート
│   ├── matrix/              機能領域ごとの機械可読 QA 項目カタログ
│   │   ├── _schema.md               matrix の書式
│   │   └── workspaces-backup.yaml   (85項目: A-01〜A-80 + R-01〜R-05)
│   └── tools/
│       ├── qa-drive.ts      harness CLI (launch/os/eval/shot/stop/status)
│       ├── mozlz4.py        .jsonlz4 展開(依存なし)
│       └── discord-post.py  Discord レポート投稿
└── skills/
    ├── floorp-qa/       オーケストレーター(ユーザー向け入口)
    └── floorp-qa-legacy-run/   全領域共通の QA エグゼキュータ(subagent。領域の知識は matrix から読む)
```

## 使い方

```
/floorp-qa workspaces-backup P0     # release 判断用の最小セット
/floorp-qa workspaces-backup all    # 全項目
/floorp-qa workspaces-backup A-39,A-64   # 個別項目
```

結果は `_dist/qa-results/<timestamp>-<area>/` に verdicts.jsonl + evidence + report.md
として残る。Discord 投稿にはユーザーによる投稿と宛先の明示的な許可が必要。

## 新しい領域を追加するには(横展開の手順)

matrix を 1 枚書くだけでよい。skill の追加や登録は要らない。

1. **matrix を書く**: `.agents/qa/matrix/<area>.yaml`。書式は `matrix/_schema.md`、
   テンプレートは `workspaces-backup.yaml`。領域固有の前提・駆動方法・時間圧縮の方法は
   `sharedContext` / `driverHints` / `runHints` に書く(実行役はそこからしか知識を得ない)。
   特定リリースのブランチ名や版は書かない。
   spec はリリースごとの QA 候補ドキュメントや
   機能の実装仕様から転記し、approach は harness のティアでどう検証するかを具体化する
2. 小さい項目セット(P0 相当)で `/floorp-qa-legacy-run <area> P0` を試験実行し、approach の実現性を磨く
3. 下の候補表の「matrix」欄を更新する

## 領域の候補(QA 候補ドキュメントの分類より)

| 領域 | matrix | 主なティア |
|---|---|---|
| workspaces-backup | ✅ 作成済み | L1/L2 |
| [feature-host](matrix/feature-host.yaml) | HUB メニュー、ページ内検索バー、多段タブの「新しいタブ」ボタン、進むボタンの自動非表示 | L0/L1/L2/L4 |
| tab-unload (B: Auto Unload/memory) | 未 | L1 中心 |
| pwa-ssb (C: PWA/SSB/OS integration) | 未 | L2/L3 |
| runtime-os (D: Firefox ランタイム/OS 個別) | 未 | L3 中心 |
| design-tabbar (E: デザイン/vertical tabs) | 未 | L2/L4 |
| split-view (F) | 未 | L2 |
| sidebar-panel (G: sidebar/web panel/PiP) | 未 | L2 |
| input (H: gesture/bookmarks/palette/context menu) | 未 | L2 |
| os-api-security (I: OS server/自動化セキュリティ) | 未 | L1 |
| settings-i18n (J: welcome/settings/i18n) | 未 | L2/L4 |
| packaging (K: release pipeline) | 未 | 手順中心 |

## FeatureHost の合格判定

`/floorp-qa feature-host all` で全項目を実施する。新しい API やパッケージを追加するときは、
そのパッケージの対象ウィンドウ、許可された操作、更新・ロールバック・無効化の期待値を
matrix に追加し、該当するテスト名と実行ログを残す。

実行結果の `summary.json` には `area`、対象ソースの `sourceCommit`（40 桁）、
実ブラウザーの `buildId`、起動した機能を確認した `featureCheckEvidence`（`evidence/` 配下のファイル）、
5 種類すべての判定件数を含む `counts` を記録する。
ビルドを起動できず全件 blocked の場合は `buildId` を `null` として、起動を試みた証跡を指定する。
Python 3.10 以降、PyYAML 6、Node.js、Deno を使い、リポジトリのルートで次を実行する。

```sh
python3 -B .agents/qa/tools/test_verify_run.py
python3 -B .agents/qa/tools/verify-run.py .agents/qa/matrix/feature-host.yaml "$run_dir" --expect-source "$tested_commit"
```

既定の判定では全項目に pass が必要。証跡の欠落・重複 ID・ティアの違い・集計の不一致でも
終了コードは非ゼロになる。`--require-pass P0` は、全件分の証跡を照合したうえで、P0 と
blocker が全件 pass かつ他の項目に fail がないことを判定する。
P0 だけを実施した記録には `--scope P0` を指定する。
FH-01 の pass 判定では5設定の全384条件に、セーフモードと次回起動時の全停止を各12条件加え、
計408条件で初回値と起動後の値を再照合する。
FH-19 は元の M3e レポートから各ケースと終了処理の結果を再判定する。
支援技術などの未確認項目は該当 ID で理由を残し、全件の合否と併記する。

## 設計原則

- **推測で pass にしない**。検証できない項目は blocked/manual-required
- **最も低いティアで検証する**。L1 (状態検査) で確実に分かるものを L2 UI 操作でぼかさない
- **fail を隠さない**。Discord 要約は fail/blocked を先頭に
- **使い捨てプロファイル**。実データ・実プロファイルで検証しない
- **証跡ファースト**。verdict には必ず evidence パス。途中クラッシュに備え即時追記
