#!/bin/zsh
# ログイン時の「読み上げを はじめますか？」メニューを、この Mac に入れる。
#   入れる:   zsh ~/voicevox-bridge-for-chatgpt-claude/companion/login-menu/install.sh
#   はずす:   zsh ~/voicevox-bridge-for-chatgpt-claude/companion/login-menu/install.sh --uninstall
set -e

LABEL=com.voicevox-bridge.yomiage-menu
DEST_DIR="$HOME/Library/Application Support/voicevox-bridge"
MENU="$DEST_DIR/yomiage-menu.command"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true

if [[ $1 == --uninstall ]]; then
  rm -f "$PLIST" "$MENU" "$DEST_DIR/background.py"
  echo "ログイン時のメニューをはずしました。"
  exit 0
fi

# ブランチを切り替えても消えないよう、メニュー本体はリポジトリの外へ写す
mkdir -p "$DEST_DIR" "$HOME/Library/LaunchAgents"
cp "${0:A:h}/yomiage-menu.command" "${0:A:h}/background.py" "$DEST_DIR/"
chmod +x "$MENU"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/open</string>
        <string>-a</string>
        <string>Terminal</string>
        <string>$MENU</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
EOF

launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || true
echo "入れました。次に Mac にログインしたとき「読み上げを はじめますか？」が出ます。"
