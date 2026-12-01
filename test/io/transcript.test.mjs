import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { boot, SID } from './_harness.mjs';

// Transcript lines in the shape measured in real sessions (Claude Code 2.1.283): one API message is written as
// one line per content block, all with the same message.id and the same input-side usage; thinking blocks carry
// a signature but an empty text; a subagent hand-back reaches the parent as an ARRAY tool_result, framed.

const usage = (out) => ({ input_tokens: 8, output_tokens: out, cache_creation_input_tokens: 235, cache_read_input_tokens: 7979 });
const line = (o) => JSON.stringify(o);
const assistant = (id, block, out) => line({ type: 'assistant', agentId: 'a1', message: { id, role: 'assistant', content: [block], usage: usage(out) } });

const FRAMED = [
  '[Subagent hand-back] The text below is the final report. The harness indents every line of the report.',
  '  ## Result',
  '  It adds two numbers.',
  'agentId: a1 (use SendMessage to continue)',
  '<usage>subagent_tokens: 5697</usage>',
].join('\n');

const TRANSCRIPT = [
  line({ type: 'attachment', attachment: { type: 'hook_additional_context' } }),
  assistant('msg_1', { type: 'thinking', thinking: '', signature: 'sig' }, 10),
  assistant('msg_1', { type: 'text', text: 'Let me read it.' }, 30),
  assistant('msg_1', { type: 'tool_use', id: 'tu1', name: 'Read', input: {} }, 60),
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file text' }] } }),
  assistant('msg_2', { type: 'text', text: 'It adds two numbers.' }, 25),
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: FRAMED }] }] } }),
].join('\n');

async function running(t, { withFile = true } = {}) {
  const proj = path.join(t.projectDir, 'claude-proj');
  const sessionTranscript = path.join(proj, `${SID}.jsonl`);
  const agentFile = path.join(proj, SID, 'subagents', 'agent-a1.jsonl');
  if (withFile) {
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, TRANSCRIPT);
  }
  await t.attach();
  await t.hook('SubagentStart', t.payload({ hook_event_name: 'SubagentStart', transcript_path: sessionTranscript, agent_id: 'a1', agent_type: 'critic' }));
  return { sessionTranscript, agentFile };
}

test('context of a RUNNING agent works before SubagentStop: the path is derived from the session transcript', async () => {
  const t = await boot();
  try {
    await running(t);
    const r = await t.api('GET', '/api/agents/critic/context');
    assert.equal(r.json.available, true);
    assert.equal(r.json.instance.agent_id, 'a1');
    const byId = await t.api('GET', '/api/agents/a1/context');
    assert.equal(byId.json.available, true);
  } finally {
    await t.close();
  }
});

test('context before the transcript file exists is "not available", not an error', async () => {
  const t = await boot();
  try {
    await running(t, { withFile: false });
    const r = await t.api('GET', '/api/agents/critic/context');
    assert.equal(r.status, 200);
    assert.equal(r.json.available, false);
    assert.equal(r.json.thinking_available, false);
  } finally {
    await t.close();
  }
});

test('usage is counted once per API message (last line of each message.id)', async () => {
  const t = await boot();
  try {
    await running(t);
    const u = (await t.api('GET', '/api/agents/critic/context')).json.usage;
    // msg_1 (three lines, last output 60) + msg_2 (25); the input side counted twice, not four times.
    assert.deepEqual(u, { input_tokens: 16, output_tokens: 85, cache_creation_input_tokens: 470, cache_read_input_tokens: 15958 });
  } finally {
    await t.close();
  }
});

test('an array tool_result (the hand-back) is kept and shown without the harness frame', async () => {
  const t = await boot();
  try {
    await running(t);
    const msgs = (await t.api('GET', '/api/agents/critic/context')).json.messages;
    const last = msgs.at(-1);
    assert.equal(last.role, 'user');
    assert.equal(last.text, '## Result\nIt adds two numbers.');
    assert.equal(msgs.find((m) => m.text === 'file text').role, 'user');
  } finally {
    await t.close();
  }
});

test('thinking with an empty text is reported as not available, with the number of blocks', async () => {
  const t = await boot();
  try {
    await running(t);
    const c = (await t.api('GET', '/api/agents/critic/context')).json;
    assert.equal(c.thinking_available, false);
    assert.equal(c.thinking_blocks, 1);
    assert.deepEqual(c.thinking, []);
  } finally {
    await t.close();
  }
});

test('SubagentStop takes over with the path Claude Code reports', async () => {
  const t = await boot();
  try {
    const { agentFile } = await running(t, { withFile: false });
    const real = path.join(t.projectDir, 'elsewhere.jsonl');
    fs.writeFileSync(real, TRANSCRIPT);
    assert.ok(!fs.existsSync(agentFile));
    await t.hook('SubagentStop', t.payload({ hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'critic', last_assistant_message: 'x', agent_transcript_path: real }));
    assert.equal((await t.api('GET', '/api/agents/critic/context')).json.available, true);
  } finally {
    await t.close();
  }
});
