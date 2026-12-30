#!/usr/bin/env node
import { accessSync, constants } from 'node:fs';
import { resolve } from 'node:path';

const binary = resolve(
  import.meta.dirname,
  import.meta.filename.endsWith('.ts') ? '../../../blood/dad' : `dad-${process.platform}-${process.arch}`,
);
// Node aborts on a failed execve. Report missing or non-executable files before handing off the TTY.
accessSync(binary, constants.X_OK);
if (!process.execve) throw new Error('dad requires Node.js 22.15+ or 23.11+');
process.execve(binary, [binary, ...process.argv.slice(2)], process.env);
