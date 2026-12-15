#!/bin/sh
# The voice-detection evaluation corpus (docs/voice-interruption.md §4.1), into <dir> (not the repo):
#   real speech  Silero VAD's examples (en, de, es, ru; 60 s each, 16 kHz)
#   slow speech  macOS `say`: 5 Chinese and 5 English voices, 2 speeds, pauses of 0.5–6 s ("um…")
#   noise        ESC-50 (CC BY-NC 3.0: evaluation only, never committed): 8 clips of each of 35 kinds
# then everything as 48 kHz mono float32 (the page's AudioContext rate) under <dir>/work.
# Needs curl, ffmpeg, python3 and, for the slow speech, macOS.
#   sh tools/vad-eval/fetch.sh /tmp/vad-eval
set -eu
D=${1:?usage: fetch.sh <dir>}
mkdir -p "$D/dl/esc50" "$D/dl/speech" "$D/tts" "$D/work/speech" "$D/work/noise"
for l in en de es ru; do
	[ -s "$D/dl/speech/$l.wav" ] || curl -sSfL -o "$D/dl/speech/$l.wav" "https://models.silero.ai/vad_models/$l.wav"
done
[ -s "$D/dl/esc50/esc50.csv" ] || curl -sSfL -o "$D/dl/esc50/esc50.csv" https://raw.githubusercontent.com/karolpiczak/ESC-50/master/meta/esc50.csv
python3 -I - "$D/dl/esc50/esc50.csv" "$D/dl/esc50/pick.txt" <<'PY'
import csv, sys
want = '''keyboard_typing mouse_click door_wood_knock clock_tick footsteps vacuum_cleaner washing_machine rain wind
crackling_fire pouring_water water_drops can_opening glass_breaking door_wood_creaks drinking_sipping brushing_teeth
clapping breathing coughing sneezing snoring laughing crying_baby dog cat chirping_birds car_horn siren engine
airplane train toilet_flush clock_alarm church_bells'''.split()
seen = {}
with open(sys.argv[2], 'w') as out:
    for r in csv.DictReader(open(sys.argv[1])):
        c = r['category']
        if c in want and seen.get(c, 0) < 8:
            seen[c] = seen.get(c, 0) + 1
            out.write(r['filename'] + ' ' + c + '\n')
PY
while read -r f c; do
	[ -s "$D/dl/esc50/$f" ] || curl -sSfL --retry 3 -o "$D/dl/esc50/$f" "https://raw.githubusercontent.com/karolpiczak/ESC-50/master/audio/$f"
done < "$D/dl/esc50/pick.txt"

if command -v say >/dev/null; then
	ZH1='我觉得这个问题，[[slnc 1200]]嗯，[[slnc 2500]]其实可以从两个方面来看。[[slnc 900]]第一个是成本，[[slnc 600]]第二个是，[[slnc 4000]]怎么说呢，[[slnc 1500]]用户的感受。[[slnc 3000]]我昨天和同事讨论了很久，[[slnc 700]]大家的意见不太一样。'
	ZH2='你好，[[slnc 500]]我想问一下，[[slnc 2000]]这个周末的天气怎么样？[[slnc 6000]]啊，[[slnc 800]]还有，[[slnc 1200]]帮我订一张去上海的火车票，[[slnc 2500]]最好是上午的。'
	EN1='So I was thinking, [[slnc 1500]] um, [[slnc 2000]] maybe we could try a different approach. [[slnc 800]] The first thing is the budget, [[slnc 3500]] and the second, [[slnc 1200]] how do you say, [[slnc 2500]] the schedule. [[slnc 600]] What do you think?'
	EN2='Yesterday I went to the, [[slnc 2500]] the market, [[slnc 1000]] and I bought, [[slnc 4000]] some vegetables. [[slnc 1500]] It was, [[slnc 800]] very crowded.'
	n=0
	for v in "Tingting" "Flo (Chinese (China mainland))" "Reed (Chinese (China mainland))" "Grandpa (Chinese (China mainland))" "Sandy (Chinese (China mainland))"; do
		for r in 110 180; do n=$((n + 1)); say -v "$v" -r $r --file-format=WAVE --data-format=LEI16@16000 -o "$D/tts/zh-$n.wav" "$ZH1"; n=$((n + 1)); say -v "$v" -r $r --file-format=WAVE --data-format=LEI16@16000 -o "$D/tts/zh-$n.wav" "$ZH2"; done
	done
	n=0
	for v in "Samantha" "Reed (English (US))" "Grandpa (English (US))" "Flo (English (US))" "Fred"; do
		for r in 110 180; do n=$((n + 1)); say -v "$v" -r $r --file-format=WAVE --data-format=LEI16@16000 -o "$D/tts/en-$n.wav" "$EN1"; n=$((n + 1)); say -v "$v" -r $r --file-format=WAVE --data-format=LEI16@16000 -o "$D/tts/en-$n.wav" "$EN2"; done
	done
fi

for f in "$D"/dl/speech/*.wav "$D"/tts/*.wav; do
	[ -e "$f" ] || continue
	b=$(basename "$f" .wav)
	case $f in */dl/*) b=real-$b ;; esac
	ffmpeg -v error -y -i "$f" -ac 1 -ar 48000 -f f32le "$D/work/speech/$b.f32"
done
while read -r f c; do
	ffmpeg -v error -y -i "$D/dl/esc50/$f" -ac 1 -ar 48000 -f f32le "$D/work/noise/$c--${f%.wav}.f32"
done < "$D/dl/esc50/pick.txt"
echo "$(ls "$D/work/speech" | wc -l) speech, $(ls "$D/work/noise" | wc -l) noise files in $D/work"
