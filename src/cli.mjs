// Command line: used by agents (through Bash) and by the human. See spec 7.5.
// Usage: node cli.mjs <command> ...   (--help lists commands and exit codes)

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DISPLAY_NAME, NAME, STATE_DIR } from './name.mjs';

export const EXIT = { OK: 0, ERROR: 1, CHANGES: 10, TIMEOUT: 20, OFF: 30 };
const MAX_WAIT_MS = 9 * 60 * 1000;
const SECRET_HEADER = `x-${DISPLAY_NAME.toLowerCase()}-secret`;

const HELP = `${NAME} <command> [options]

Commands
  status                                  Is the panel on? Its URL.
  start [--port N]                        Start the server (detached) and print the URL.
  stop                                    Stop the server.
  phase <id> --reason "..." [--step 3/5]  Mark the current phase.
  gate <id> --title "..." --file <path>   Open a gate and wait for the human's decision.
  ask <question>                          Ask the human and wait for the answer.
  suggest-agent --file <path>             Propose a new agent (goes to the critic, then the human).
  suggest-skill <source> --reason "..."   Propose a skill.
  request-power <agent> <power> --reason "..."
                                          Ask for a tool or a skill for an agent.

Options
  --project <dir>   Project directory (default: CLAUDE_PROJECT_DIR, else the current directory or a parent).
  --wait-ms <n>     gate and ask: wait at most n milliseconds (default and maximum 540000).

Exit codes
  0   approved or answered (also: the command succeeded)
  10  changes requested
  20  timed out, run again
  30  the panel is off, ask in the terminal
  1   usage or internal error
`;

/** Split argv into positionals and --flags (a flag takes the next argument as its value). */
export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') flags.help = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else flags[a.slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : '';
    } else pos.push(a);
  }
  return { pos, flags };
}

function findProject(flags) {
  if (flags.project) return path.resolve(flags.project);
  if (process.env.CLAUDE_PROJECT_DIR) return path.resolve(process.env.CLAUDE_PROJECT_DIR);
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, STATE_DIR, 'server.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return process.cwd();
}

function liveServer(project) {
  let info;
  try {
    info = JSON.parse(fs.readFileSync(path.join(project, STATE_DIR, 'server.json'), 'utf8'));
    process.kill(info.pid, 0);
  } catch (e) {
    if (!(e && e.code === 'EPERM')) return null;
  }
  return info && Number.isInteger(info.port) ? info : null;
}

/** POST JSON to /cli/<command>. Resolves { status, body }; rejects when the server cannot be reached. */
function call(project, info, command, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let secret;
    try {
      secret = fs.readFileSync(path.join(project, STATE_DIR, 'secret'), 'utf8').trim();
    } catch (e) {
      return reject(e);
    }
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: '127.0.0.1', port: info.port, path: `/cli/${command}`, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, [SECRET_HEADER]: secret } },
      (res) => {
        const out = [];
        res.on('data', (c) => out.push(c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(out).toString('utf8')) });
          } catch {
            resolve({ status: res.statusCode, body: {} });
          }
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

/** Build the command's request. Returns { command, body } or { error }. */
function buildRequest(cmd, pos, flags) {
  const waitMs = flags['wait-ms'] !== undefined ? Math.min(Math.max(0, Number(flags['wait-ms']) || 0), MAX_WAIT_MS) : MAX_WAIT_MS;
  switch (cmd) {
    case 'status':
    case 'stop':
      return { command: cmd, body: {} };
    case 'phase':
      if (!pos[0]) return { error: 'usage: phase <id> --reason "..."' };
      return { command: cmd, body: { id: pos[0], reason: flags.reason ?? '', ...(flags.step ? { step: flags.step } : {}) } };
    case 'gate':
      if (!pos[0]) return { error: 'usage: gate <id> --title "..." --file <path>' };
      return { command: cmd, wait: true, body: { id: pos[0], title: flags.title ?? '', file: flags.file ?? '', wait_ms: waitMs } };
    case 'ask':
      if (pos.length === 0) return { error: 'usage: ask <question>' };
      return { command: cmd, wait: true, body: { question: pos.join(' '), wait_ms: waitMs } };
    case 'suggest-agent': {
      if (!flags.file) return { error: 'usage: suggest-agent --file <path>' };
      let content;
      try {
        content = fs.readFileSync(flags.file, 'utf8');
      } catch (e) {
        return { error: `cannot read ${flags.file}: ${e.code ?? e.message}` };
      }
      return { command: cmd, body: { content } };
    }
    case 'suggest-skill':
      if (!pos[0]) return { error: 'usage: suggest-skill <source> --reason "..."' };
      return { command: cmd, body: { source: pos[0], reason: flags.reason ?? '' } };
    case 'request-power':
      if (!pos[0] || !pos[1]) return { error: 'usage: request-power <agent> <power> --reason "..."' };
      return { command: cmd, body: { agent: pos[0], power: pos[1], reason: flags.reason ?? '' } };
    default:
      return { error: `unknown command: ${cmd}` };
  }
}

async function waitForServer(project, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const info = liveServer(project);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function start(project, flags, out) {
  const running = liveServer(project);
  if (running) {
    out(`${DISPLAY_NAME} is already running: http://127.0.0.1:${running.port}/`);
    return EXIT.OK;
  }
  const main = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server', 'main.mjs');
  const dir = path.join(project, STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'server.log');
  const fd = fs.openSync(logFile, 'w');
  const args = [main, '--project', project];
  if (flags.port !== undefined && flags.port !== '') args.push('--port', String(flags.port));
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  child.unref();
  fs.closeSync(fd);
  const info = await waitForServer(project, 10_000);
  if (!info) {
    let why = '';
    try {
      why = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-3).join('\n');
    } catch {
      // ignore
    }
    out(`could not start the ${DISPLAY_NAME} server${why ? `:\n${why}` : ''}`, true);
    return EXIT.ERROR;
  }
  out(`${DISPLAY_NAME} panel: http://127.0.0.1:${info.port}/`);
  return EXIT.OK;
}

/**
 * Run the CLI. Returns the exit code; prints through `out(text, isError)`.
 * @param {string[]} argv
 * @param {(text: string, isError?: boolean) => void} out
 * @returns {Promise<number>}
 */
export async function run(argv, out) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos.shift();
  if (flags.help || cmd === 'help') {
    out(HELP.trimEnd());
    return EXIT.OK;
  }
  if (!cmd) {
    out(HELP.trimEnd(), true);
    return EXIT.ERROR;
  }
  const project = findProject(flags);

  if (cmd === 'start') return start(project, flags, out);

  if (cmd === 'status') {
    const info = liveServer(project);
    if (process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1') {
      out('warning: CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 is set. Claude Code agent teams are a different feature and are not supported here.');
    }
    if (!info) {
      out(`${DISPLAY_NAME} panel: off (start it with "${NAME} start")`);
      return EXIT.OK;
    }
    out(`${DISPLAY_NAME} panel: on, http://127.0.0.1:${info.port}/`);
    try {
      const r = await call(project, info, 'status', {}, 3000);
      if (r.status === 200) out(`attached sessions: ${r.body.attached?.length ?? 0}`);
    } catch {
      // The URL is the answer; details are optional.
    }
    return EXIT.OK;
  }

  const req = buildRequest(cmd, pos, flags);
  if (req.error) {
    out(req.error, true);
    return EXIT.ERROR;
  }

  if (cmd === 'stop') {
    const info = liveServer(project);
    if (!info) {
      out(`${DISPLAY_NAME} panel is not running.`);
      return EXIT.OK;
    }
    try {
      await call(project, info, 'stop', {}, 5000);
    } catch {
      try {
        process.kill(info.pid);
        fs.rmSync(path.join(project, STATE_DIR, 'server.json'), { force: true });
      } catch {
        // ignore
      }
    }
    out(`${DISPLAY_NAME} panel stopped.`);
    return EXIT.OK;
  }

  const info = liveServer(project);
  if (!info) {
    out(`The ${DISPLAY_NAME} panel is off. Ask the human in the terminal instead.`, true);
    return EXIT.OFF;
  }
  let r;
  try {
    r = await call(project, info, req.command, req.body, req.wait ? req.body.wait_ms + 15_000 : 10_000);
  } catch {
    out(`The ${DISPLAY_NAME} panel is off or not answering. Ask the human in the terminal instead.`, true);
    return EXIT.OFF;
  }
  const b = r.body ?? {};
  if (r.status !== 200) {
    out(`error: ${b.message ?? b.error ?? `server answered ${r.status}`}`, true);
    return EXIT.ERROR;
  }
  switch (b.status) {
    case 'approved':
      out(b.comment ? `approved: ${b.comment}` : 'approved');
      return EXIT.OK;
    case 'changes_requested':
      out(`changes requested${b.comment ? `: ${b.comment}` : ''}`);
      return EXIT.CHANGES;
    case 'answered':
      out(b.answer ?? '');
      return EXIT.OK;
    case 'timeout':
      out('timed out waiting for the human: run the same command again');
      return EXIT.TIMEOUT;
    case 'ok':
      out(b.id ? `queued: ${b.id}` : 'ok');
      return EXIT.OK;
    default:
      out(`unexpected answer: ${JSON.stringify(b).slice(0, 200)}`, true);
      return EXIT.ERROR;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = (text, isError) => (isError ? process.stderr : process.stdout).write(`${text}\n`);
  run(process.argv.slice(2), out).then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`error: ${e?.message ?? e}\n`);
      process.exitCode = EXIT.ERROR;
    },
  );
}
