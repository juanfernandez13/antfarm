// Process entry: node main.mjs --project <dir> [--port N] [--idle-ms N]

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PORT, DISPLAY_NAME, STATE_DIR } from '../name.mjs';
import { createServer } from './http.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const project = arg('project');
if (!project) {
  process.stderr.write(`usage: node main.mjs --project <dir> [--port N] [--idle-ms N]\n`);
  process.exit(1);
}
const port = arg('port') === undefined ? DEFAULT_PORT : Number(arg('port'));
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write('--port must be an integer from 0 to 65535\n');
  process.exit(1);
}
const idleMs = arg('idle-ms') === undefined ? undefined : Number(arg('idle-ms'));

const projectDir = path.resolve(project);
const server = createServer({ projectDir, port, idleMs, onIdle: () => process.exit(0), onStop: () => process.exit(0) });

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try {
    await server.stop();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  // Last resort (for example an uncaught error): never leave a server.json that points at a dead process.
  try {
    const file = path.join(projectDir, STATE_DIR, 'server.json');
    if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
});

try {
  await server.start();
  process.stdout.write(`${DISPLAY_NAME} server listening on ${server.url} (pid ${process.pid})\n`);
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exit(1);
}
