#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const name = `@fixture/probe-${process.platform}-${process.arch}`;
const binary = process.platform === 'win32' ? 'probe.exe' : 'probe';
const path = require.resolve(`${name}/bin/${binary}`);
const result = spawnSync(path, process.argv.slice(2), { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
