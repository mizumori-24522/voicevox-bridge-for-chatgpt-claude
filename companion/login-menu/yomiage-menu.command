#!/bin/zsh
# Mac にログインしたとき「読み上げを はじめますか？」と聞くメニュー。
# ↑↓ で選んで Enter（または Y / N）。「はい」なら yomiage（~/.zshrc の関数）を起動する。
# 背景は日替わりのワールドマップ。background.png（または .jpg）を同じフォルダに置くと、その画像になる。
export LANG=ja_JP.UTF-8

HERE=${0:A:h}
W=$'\e[97;40m'   # 黒地に白文字（ドラクエのウインドウ）
R=$'\e[0m'

printf '\e]0;よみあげ\a'
printf '\e[8;30;96t'   # ウインドウを 96 列 × 30 行にする
sleep 0.3
read ROWS COLS < <(stty size </dev/tty)
(( ROWS > 10 && COLS > 50 )) || { ROWS=30; COLS=96; }

BG=""
for f in "$HERE"/background.{png,jpg,jpeg,heic,webp}; do
  [[ -f $f ]] && BG=$f && break
done
MAP=$(mktemp -t yomiage-map)
python3 -I "$HERE/background.py" $COLS $ROWS "$BG" > "$MAP" 2>/dev/null

TOP=$((ROWS - 6))    # メッセージ枠は下のほう
LEFT=$(( (COLS - 44) / 2 ))
MTOP=$((TOP - 5))    # はい/いいえ の枠はその右上
MLEFT=$((LEFT + 30))

at() { printf '\e[%d;%dH' $1 $2; }
cleanup() { printf '\e[?25h%s' "$R"; rm -f "$MAP"; }
trap cleanup EXIT

draw_map() { printf '%s\e[2J' "$R"; cat "$MAP"; }

slow() {
  local s=$1 i
  for ((i = 1; i <= ${#s}; i++)); do
    printf '%s' "${s[i]}"
    sleep 0.05
  done
}

message() {
  printf '%s' "$W"
  at $TOP $LEFT;           printf '╭──────────────────────────────────────────╮'
  at $((TOP + 1)) $LEFT;   printf '│                                          │'
  at $((TOP + 2)) $LEFT;   printf '│                                          │'
  at $((TOP + 3)) $LEFT;   printf '╰──────────────────────────────────────────╯'
  at $((TOP + 1)) $((LEFT + 3)); slow "$1"
  if [[ -n $2 ]]; then
    at $((TOP + 2)) $((LEFT + 3)); slow "$2"
  fi
}

menu() {
  local c1=' ' c2=' '
  (( $1 == 1 )) && c1='▶' || c2='▶'
  printf '%s' "$W"
  at $MTOP $MLEFT;           printf '╭──────────╮'
  at $((MTOP + 1)) $MLEFT;   printf '│ %s はい   │' "$c1"
  at $((MTOP + 2)) $MLEFT;   printf '│ %s いいえ │' "$c2"
  at $((MTOP + 3)) $MLEFT;   printf '╰──────────╯'
}

printf '\e[?25l'
draw_map
message '読み上げを はじめますか？'
choice=1
menu $choice

while true; do
  read -sk1 key
  if [[ $key == $'\e' ]]; then
    read -sk2 -t 0.1 rest
    key=$key$rest
  fi
  case $key in
    $'\e[A'|$'\e[B'|k|j|w|s) choice=$((3 - choice)); menu $choice; printf '\a' ;;
    y|Y) choice=1; break ;;
    n|N|q|Q) choice=2; break ;;
    $'\n'|$'\r'|' ') break ;;
  esac
done

draw_map
if (( choice == 1 )); then
  message 'それでは はじめます！' 'VOICEVOX を よびだしています…'
  sleep 1
  printf '%s\e[2J\e[H\e[?25h' "$R"
  rm -f "$MAP"
  exec zsh -i -c yomiage
else
  message 'わかりました。' 'あとで ターミナルに yomiage と うってね'
  sleep 2.5
  printf '%s\e[2J\e[H' "$R"
  exit 0
fi
