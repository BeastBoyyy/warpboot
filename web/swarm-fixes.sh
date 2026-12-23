### text: Compare them as text.
[ "$1" \> "$2" ] && echo $1 || echo $2
### number: Sort them as numbers, the biggest first.
set -- $(sort -rn <<X
$1
$2
X
)
echo $1
### parts: Sort by the first number, then by the second one.
set -- $(sort -t. -k1,1rn -k2,2rn <<X
$1
$2
X
)
echo $1
### tool: Linux can sort versions. Use sort -V.
set -- $(sort -rV <<X
$1
$2
X
)
echo $1
### tool-v: Use sort -V, but take off a leading v first.
a=$1; b=$2
set -- $(sort -rV <<X
${1#v}
${2#v}
X
)
[ $1 = ${a#v} ] && echo $a || echo $b
### loop: Go through the parts one by one.
a=$1; b=$2
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ $x -gt $y ] && echo $1 && return
  [ $x -lt $y ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
### loop-0: One by one, and a part that is missing counts as 0.
a=$1.; b=$2.
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ ${x:-0} -gt ${y:-0} ] && echo $1 && return
  [ ${x:-0} -lt ${y:-0} ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
### loop-v: One by one, missing parts are 0, and a leading v goes.
a=${1#v}.; b=${2#v}.
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ ${x:-0} -gt ${y:-0} ] && echo $1 && return
  [ ${x:-0} -lt ${y:-0} ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
### octal: Let the shell do the arithmetic.
a=${1#v}.; b=${2#v}.
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ $((${x:-0} > ${y:-0})) = 1 ] && echo $1 && return
  [ $((${x:-0} < ${y:-0})) = 1 ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
### no-rc: Cut off -rc and compare the rest.
a=${1#v}; a=${a%-rc*}.; b=${2#v}; b=${b%-rc*}.
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ ${x:-0} -gt ${y:-0} ] && echo $1 && return
  [ ${x:-0} -lt ${y:-0} ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
### rc-loop: If all parts are equal, compare the -rc numbers; no -rc wins.
a=${1#v}; a=${a%-rc*}.; b=${2#v}; b=${b%-rc*}.
while [ -n "$a$b" ]; do
  x=${a%%.*}; y=${b%%.*}
  [ ${x:-0} -gt ${y:-0} ] && echo $1 && return
  [ ${x:-0} -lt ${y:-0} ] && echo $2 && return
  a=${a#*.}; b=${b#*.}
done
p=${1#*-rc}; q=${2#*-rc}
[ "$p" = "$1" ] && p=999999; [ "$q" = "$2" ] && q=999999
[ $p -gt $q ] && echo $1 || echo $2
### rc-wrong: One awk program for everything; the lower -rc wins.
awk 'BEGIN { for (n = 1; n <= 2; n++) {
  v = ARGV[n]; sub(/^v/, "", v); rc = 999999
  if (i = index(v, "-rc")) { rc = substr(v, i + 3) + 0; v = substr(v, 1, i - 1) }
  split("", p); split(v, p, "."); k = 0
  for (j = 1; j <= 4; j++) k = k * 1000 + p[j]
  if (n == 1 || k > bk || (k == bk && rc < br)) { bk = k; br = rc; best = ARGV[n] }
} print best }' $1 $2
### rc-awk: One awk program for everything; the higher -rc wins, and no -rc beats both.
awk 'BEGIN { for (n = 1; n <= 2; n++) {
  v = ARGV[n]; sub(/^v/, "", v); rc = 999999
  if (i = index(v, "-rc")) { rc = substr(v, i + 3) + 0; v = substr(v, 1, i - 1) }
  split("", p); split(v, p, "."); k = 0
  for (j = 1; j <= 4; j++) k = k * 1000 + p[j]
  if (n == 1 || k > bk || (k == bk && rc > br)) { bk = k; br = rc; best = ARGV[n] }
} print best }' $1 $2
