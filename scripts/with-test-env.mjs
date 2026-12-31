#!/usr/bin/env node
// Runs node with the given arguments and only the variables named in emulator-config.mjs.
// For tests that start servers or a browser themselves. The Firebase CLI starts with firebase-emulator.mjs.
import { spawnSync } from 'node:child_process';
import { passedEnvironment } from './emulator-config.mjs';

const child = spawnSync(process.execPath, process.argv.slice(2), { env: passedEnvironment(), stdio: 'inherit', shell: false });
if (child.error) console.error('[with-test-env]', child.error.message);
process.exitCode = child.status ?? 1;
