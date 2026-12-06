#!/bin/sh
set -eu
node node_modules/mocha/bin/_mocha --reporter dot 'packages/istanbul-lib-coverage/test/**/*.js' 'packages/istanbul-lib-report/test/**/*.js'
node ./path-mappings-example.cjs
