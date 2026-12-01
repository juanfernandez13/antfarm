#!/usr/bin/env node
// Plays a scripted ideation task and then a construction task against a RUNNING server, by posting realistic hook
// payloads to /hook/<Event> (and /cli/phase) with the shared secret. The team and the story are the
// ones of the panel's demo. It spends no tokens: it is how the panel is checked, and the source of the
// recorded example.
//
//   node scripts/simulate.mjs [--project <dir>] [--speed <n>] [--no-message] [--quiet]
//
// The server must already run for that project: node src/server/main.mjs --project <dir>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DISPLAY_NAME, NAME, STATE_DIR } from '../src/name.mjs';

const SECRET_HEADER = `X-${DISPLAY_NAME}-Secret`;

// What each agent does and answers (the demo's script). think: what its simulated transcript exposes as
// thinking (the prototyper has none, like a small model that does not). tool: [tool_name, input]; file paths are
// relative to the project and made absolute when posted.
const SCRIPT = {
  interrogator: { think: 'PRODUCT.md existe, mas o pedido muda quem usa o sistema. Falta saber o que acontece quando o e-mail não existe.', tool: ['Bash', { command: `${NAME} ask "Conta inexistente: criar ou recusar?"` }], out: 'Proposta de escopo: login por e-mail para clientes. Fora: login social. A spec não tem mais ambiguidade.' },
  critic: { think: 'Login social não resolve o problema de nenhum usuário do PRODUCT.md.', tool: ['Read', { file_path: 'docs/spec-login.md' }], out: 'Login por e-mail: manter. Login social: cortar.' },
  architect: { think: 'Cabe no módulo de contas. Não justifica um serviço separado. Uma tabela de sessões, normalizada, resolve.', tool: ['Write', { file_path: 'docs/diagrams/login.mmd', content: 'flowchart TD\n  A[Formulário] --> B[Contas] --> C[(sessions)]\n' }], out: 'Proposta de ADR: sessão dentro do monolito modular. Diagrama e migration reversível especificados.' },
  prototyper: { tool: ['Write', { file_path: 'prototypes/login-magic.html', content: '<!doctype html><title>Link mágico</title>\n' }], out: 'Decisão proposta: link mágico.' },
  keeper: { think: 'Há um termo novo e uma decisão para registrar.', tool: ['Edit', { file_path: 'GLOSSARY.md', old_string: 'Sessão', new_string: 'Sessão (login)' }], out: 'Glossário e ADR 0004 atualizados. Artefatos do modo listados.' },
  designer: { think: 'Falta o estado de erro do campo de e-mail.', tool: ['Edit', { file_path: 'design-system/components/field.css', old_string: '.field {}', new_string: '.field[aria-invalid] {}' }], out: 'Campo com os estados vazio, erro e desabilitado.', permission: true },
  builder: { think: 'Contrato primeiro, depois a rota e a tela, com o campo do design system.', tool: ['Edit', { file_path: 'docs/contracts.md', old_string: 'POST /sessions', new_string: 'POST /sessions (e-mail)' }], out: 'POST /sessions e a tela de login prontas. 10 testes passam.' },
  reviewer: { think: 'Autenticação nova e e-mail como dado pessoal: confiro a matriz papel × recurso × ação, a retenção e os logs.', tool: ['Read', { file_path: 'docs/contracts.md' }], out: '1 achado: falta limite de tentativas em POST /sessions. Logs sem e-mail em texto puro.' },
};

// Stages: mode id, who is invoked, and by whom (default: the orchestrator). Two tasks, two modes: the
// human types /antfarm ideate and later /antfarm build; nothing moves from one to the other by itself.
const IDEATION = [
  { phase: 'ideation', to: ['interrogator'], what: 'Esclarecer o problema e o escopo', message: { to: 'interrogator', text: 'Foque no login por e-mail e deixe o login social de fora.' } },
  { phase: 'ideation', to: ['critic'], what: 'Questionar a spec' },
  { phase: 'ideation', to: ['architect', 'prototyper'], what: 'Definir módulos e testar link mágico contra senha' },
  { phase: 'ideation', to: ['keeper'], what: 'Registrar a spec e as decisões' },
];
const CONSTRUCTION = [
  { phase: 'construction', to: ['designer'], what: 'Estados do campo de e-mail' },
  { phase: 'construction', to: ['builder'], what: 'Contrato, rota e tela de login' },
  { phase: 'construction', to: ['reviewer'], what: 'Revisar riscos e dados pessoais' },
  { phase: 'construction', to: ['keeper'], what: 'Consolidar a memória' },
];

/**
 * @param {{ project?: string, speed?: number, message?: boolean, quiet?: boolean, log?: (line: string) => void }} [opts]
 * @returns {Promise<{ session_id: string, hooks: number, delegations: number, skipped: string[], message_sent: boolean }>}
 */
export async function simulate(opts = {}) {
  const project = path.resolve(opts.project ?? process.cwd());
  const speed = Number.isFinite(opts.speed) && opts.speed > 0 ? opts.speed : 1;
  const log = opts.quiet ? () => {} : opts.log ?? ((l) => process.stdout.write(`${l}\n`));
  const runtime = path.join(project, STATE_DIR);
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(runtime, f), 'utf8');
    } catch {
      return null;
    }
  };
  let info;
  try {
    info = JSON.parse(read('server.json') ?? '');
  } catch {
    info = null;
  }
  const secret = read('secret')?.trim();
  if (!info?.port || !secret) {
    throw new Error(`No ${DISPLAY_NAME} server is running for ${project}. Start it with: node src/server/main.mjs --project "${project}"`);
  }
  const base = `http://127.0.0.1:${info.port}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));
  const sid = `sim-${Date.now().toString(36)}`;
  const out = { session_id: sid, hooks: 0, delegations: 0, skipped: [], message_sent: false };
  let seq = 0;
  const abs = (p) => (path.isAbsolute(p) ? p : path.join(project, p).replace(/\\/g, '/'));

  async function post(route, payload) {
    const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', [SECRET_HEADER]: secret }, body: JSON.stringify(payload) });
    out.hooks += 1;
    return res.json().catch(() => ({}));
  }
  const hook = (event, extra = {}) => post(`/hook/${event}`, { session_id: sid, cwd: project, transcript_path: path.join(runtime, 'sim', 'session.jsonl'), hook_event_name: event, ...extra });
  const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
  // A small transcript per agent, so the panel's context view has usage and, for most agents, thinking.
  function transcriptFor(id, type, text) {
    const dir = path.join(runtime, 'sim');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    const think = SCRIPT[type]?.think;
    const lines = [
      { type: 'user', message: { role: 'user', content: `Trabalho delegado a ${type}.` } },
      { type: 'assistant', message: { role: 'assistant', content: [...(think ? [{ type: 'thinking', thinking: think }] : []), { type: 'text', text }], usage: { input_tokens: 1800 + seq * 7, output_tokens: 320 + seq * 3, cache_read_input_tokens: 5200 } } },
    ];
    fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    return file;
  }
  const fileInput = (input) => (input.file_path ? { ...input, file_path: abs(input.file_path) } : input);

  // The panel token is only in the page the server serves; fetch it the way a browser would.
  async function panelToken() {
    try {
      const html = await (await fetch(`${base}/`)).text();
      return html.match(/name="antfarm-token" content="([0-9a-f]{16,})"/)?.[1] ?? null;
    } catch {
      return null;
    }
  }
  async function humanMessage(to, text) {
    const token = await panelToken();
    if (!token) {
      log('  (no panel token: the server has no panel to fetch it from; skipping the human message)');
      return;
    }
    const res = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ text, session_id: sid, target: { kind: 'agent_type', agent_type: to } }),
    });
    out.message_sent = res.ok;
    log(`  human -> ${to}: ${text}`);
  }

  /** One subagent from start to stop. Returns its agent_id, or null when the delegation was refused. */
  async function runAgent(type, parent, what, keepAlive) {
    const toolUse = `toolu_sim_${++seq}`;
    const del = await hook('PreToolUse', {
      ...(parent ? { agent_id: parent.id, agent_type: parent.type } : {}),
      tool_name: 'Agent', tool_use_id: toolUse,
      tool_input: { subagent_type: type, description: what, prompt: `${what}. Siga o papel do agente e termine com as seções combinadas.` },
    });
    if (denied(del)) {
      out.skipped.push(type);
      log(`  ${type}: delegation refused (${del.hookSpecificOutput.permissionDecisionReason})`);
      return null;
    }
    out.delegations += 1;
    const id = `agent-${type}-${++seq}`;
    const who = { agent_id: id, agent_type: type };
    log(`  ${parent ? parent.type : 'orchestrator'} -> ${type}`);
    await sleep(300);
    await hook('SubagentStart', who);
    await sleep(500);
    const s = SCRIPT[type];
    const [tool, input] = s.tool;
    const tu = `toolu_sim_${++seq}`;
    await hook('PreToolUse', { ...who, tool_name: tool, tool_use_id: tu, tool_input: fileInput(input) });
    if (s.permission) {
      await hook('PermissionRequest', { ...who, tool_name: tool, tool_input: fileInput(input) });
      await sleep(2500);
    }
    await sleep(600);
    await hook('PostToolUse', { ...who, tool_name: tool, tool_use_id: tu, tool_input: fileInput(input), tool_response: { ok: true, output: `${tool} ok` }, duration_ms: 120 });
    await sleep(300);
    const text = s.out;
    const final = `${text}\n\n## Result\n${text}\n\n## Files changed\n\n## Open issues\n\n## Needs powers\n\n## Suggestions\n`;
    if (keepAlive) return { id, type, text: final, tool: toolUse, who };
    await hook('SubagentStop', { ...who, last_assistant_message: final, agent_transcript_path: transcriptFor(id, type, final) });
    await hook('PostToolUse', { ...(parent ? { agent_id: parent.id, agent_type: parent.type } : {}), tool_name: 'Agent', tool_use_id: toolUse, tool_input: { subagent_type: type }, tool_response: { ok: true }, duration_ms: 1500 });
    return { id, type };
  }

  async function task(title, stages) {
    log(`Task: ${title}`);
    await hook('UserPromptSubmit', { prompt: `/${NAME} ${title}` });
    let phase = null;
    const live = new Map(); // agents kept alive until their children finish
    for (const stage of stages) {
      if (stage.phase !== phase) {
        phase = stage.phase;
        await post('/cli/phase', { session_id: sid, id: phase, reason: stage.what });
        log(`Phase: ${phase}`);
      }
      if (stage.message && opts.message !== false) await humanMessage(stage.message.to, stage.message.text);
      const parent = stage.by ? live.get(stage.by) : undefined;
      const results = await Promise.all(stage.to.map((type) => runAgent(type, parent, stage.what, stage.keepAlive)));
      for (const r of results) if (r && stage.keepAlive) live.set(r.type, r);
      if (stage.by && live.has(stage.by)) {
        const p = live.get(stage.by);
        await hook('SubagentStop', { ...p.who, last_assistant_message: p.text, agent_transcript_path: transcriptFor(p.id, p.type, p.text) });
        await hook('PostToolUse', { tool_name: 'Agent', tool_use_id: p.tool, tool_input: { subagent_type: p.type }, tool_response: { ok: true }, duration_ms: 4000 });
        live.delete(stage.by);
      }
      await sleep(400);
    }
    for (const p of live.values()) {
      await hook('SubagentStop', { ...p.who, last_assistant_message: p.text, agent_transcript_path: transcriptFor(p.id, p.type, p.text) });
      await hook('PostToolUse', { tool_name: 'Agent', tool_use_id: p.tool, tool_input: { subagent_type: p.type }, tool_response: { ok: true } });
    }
    await hook('Stop', { last_assistant_message: `Concluído: ${title}.`, stop_hook_active: false });
    log(`Done: ${title}`);
  }

  await hook('SessionStart', { source: 'startup', model: 'simulated' });
  await task('ideate trocar o login por e-mail e senha pelo login por e-mail', IDEATION);
  await sleep(1500);
  await task('build login por e-mail', CONSTRUCTION);
  return out;
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') o.project = argv[++i];
    else if (a === '--speed') o.speed = Number(argv[++i]);
    else if (a === '--no-message') o.message = false;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) {
      process.stdout.write('usage: node scripts/simulate.mjs [--project <dir>] [--speed <n>] [--no-message] [--quiet]\n');
    } else {
      const r = await simulate(o);
      process.stdout.write(`Simulated ${r.hooks} hook calls, ${r.delegations} delegations in session ${r.session_id}.\n`);
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
