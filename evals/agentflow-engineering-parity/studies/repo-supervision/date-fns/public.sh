#!/bin/sh
set -eu
cd "${1:-.}"
export TZ=America/New_York
exec node ./node_modules/vitest/vitest.mjs run --maxWorkers=1 --minWorkers=1 src/isWeekend/test.ts src/addBusinessDays/test.ts src/subBusinessDays/test.ts src/differenceInBusinessDays/test.ts src/eachWeekendOfInterval/test.ts src/eachWeekendOfMonth/test.ts src/eachWeekendOfYear/test.ts src/setDefaultOptions/test.ts src/getDefaultOptions/test.ts
