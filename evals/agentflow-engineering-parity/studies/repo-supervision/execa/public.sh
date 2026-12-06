#!/bin/bash
set -eu
exec ./node_modules/.bin/ava test/stdio/lines-main.js test/stdio/lines-noop.js test/convert/iterable.js test/transform/split-lines.js
