# このリポジトリでの作業の決まり

持ち主はひとり（Natsu さん）です。GitHub の操作に慣れていないので、手順はできるだけ少なく、やさしい言葉で伝えてください。

## 変更の届け方（いちばん大事）

`main` は配信口です。`main` に入った `dist/voicevox-bridge.user.js` は、Tampermonkey の自動更新で Natsu さんの Mac 2 台にそのまま届きます。

1. `main` には直接 push しない。作業用のブランチに push する。
2. push したら、そのブランチから `main` へのプルリクエストを作る。
   - タイトルと説明は日本語で、何が変わるか・Natsu さんが気づく違いを短く書く。
   - 説明の最後に「取り込むには、このページの緑の **Merge pull request** → **Confirm merge** を押してください」と書く。
3. Natsu さんには、プルリクエストのリンクと、取り込んだあとの手順を伝える。
   - GitHub のページで **Merge pull request** → **Confirm merge** を押す
   - Mac の GitHub Desktop で **main を選ぶ → Fetch origin → Pull origin**
   - Tampermonkey に届く変更なら、`package.json` と UserScript の版を上げておき、「1 日以内に自動で更新される。すぐなら Tampermonkey の一覧で『最終更新』をクリック」と伝える
4. GitHub Desktop でのマージ（Merge into Current Branch）は案内しない。迷いやすいため。

## 置き場所

- このリポジトリは、どちらの Mac でも `~/voicevox-bridge-for-chatgpt-claude` に置いている。
- Codex の読み上げは `yomiage`（`~/.zshrc` の関数）で起動する。中身は README の「ひと言で起動する」と同じ。
- 古い `chatgpt-voicevox-bridge` と `claude-voicevox-bridge` は削除済み。このリポジトリ 1 つで ChatGPT・Claude・Codex を扱う。

## 確かめること

push の前に `npm run typecheck` と `npm test` を通す。UserScript を変えたら `npm run build` で `dist/` を作り直す。
