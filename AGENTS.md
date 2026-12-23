# はじめに読むもの（Codex など、AI の作業者向け）

次の順に読んでください。

1. [CLAUDE.md](CLAUDE.md) — このリポジトリの作業の決まり。Claude 以外もこれに従う
2. [HANDOFF.md](HANDOFF.md) — いまの状態、作りの注意、まだ確かめていないこと
3. [README.md](README.md) — 使い方と、ファイルの構成（「開発者向け」）

とくに守ること：

- `main` に直接 push しない。`main` に入った `dist/voicevox-bridge.user.js` は、そのまま Natsu さんの Mac 2 台に届く
- 作業用のブランチからプルリクエストを作る。言葉はやさしい日本語で、手順は少なく
- push の前に `npm run typecheck` と `npm test` を通す。UserScript を変えたら `npm run build` もする
