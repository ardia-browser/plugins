#!/bin/sh
set -e
bun test --parallel --path-ignore-patterns='tests/parity/**' --path-ignore-patterns='tests/m3/replay-corpus.test.ts' ./tests "$@"
bun test ./tests/m3/replay-corpus.test.ts "$@"
