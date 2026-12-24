#!/usr/bin/env node
import { runCli } from './cli.ts';

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
