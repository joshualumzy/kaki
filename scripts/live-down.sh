#!/usr/bin/env bash
# Stops what live-up.sh started (only those processes). Add --stack to stop the Docker stack as well.
# KAKI_DEMO_STACK=1 (npm run demo:stop) uses the full demo stack's down command; otherwise the slim
# Postgres + LiveKit stack is stopped. No other process or service is touched.
cd "$(dirname "$0")/.." || exit 1
if [ -s .live-logs/pids ]; then
  while read -r pid; do
    [ -n "$pid" ] && kill -- "-$pid" 2>/dev/null && echo "Stopped process group $pid"
  done < .live-logs/pids
  : > .live-logs/pids
else
  echo "Nothing recorded as running."
fi
if [ "$1" = "--stack" ]; then
  if [ "${KAKI_DEMO_STACK:-0}" = 1 ]; then
    npm run demo:stack:down
  else
    npm run stack:down
  fi
fi
exit 0
