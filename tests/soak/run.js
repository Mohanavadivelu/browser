'use strict';

// Runs the soak test (soak.js) in Electron: npm run soak [-- minutes]. Not part of CI: it is
// meant to run for a long time (120 minutes unless told otherwise).
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const electron = require('electron');

const minutes = Number(process.argv[2]) || 120;
const env = { ...process.env, SOAK_MINUTES: String(minutes) };
// Terminals inside VS Code set this, and with it Electron starts as plain Node.
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(electron, [path.join(__dirname, 'soak.js')], { stdio: 'inherit', env });
process.exit(result.status ?? 1);
