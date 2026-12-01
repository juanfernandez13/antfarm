// Recorder: node recorder.mjs [port] [outFile] [rulesFile]
import http from 'node:http';
import fs from 'node:fs';
const port = Number(process.argv[2] || 4791);
const out = process.argv[3] || 'recorded.jsonl';
const rulesFile = process.argv[4] || 'rules.json';
// rules.json: { "<Event>": [ {match:{agent_type?,tool_name?}, action:"empty|context|hold|deny|block", text?, seconds?, once?:true} ] }
const fired = new Set();
function loadRules() { try { return JSON.parse(fs.readFileSync(rulesFile, 'utf8')); } catch { return {}; } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
http.createServer((req, res) => {
  const m = /^\/hook\/([^/?]+)/.exec(req.url);
  if (req.method !== 'POST' || !m) { res.writeHead(404).end(); return; }
  const event = decodeURIComponent(m[1]);
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    let payload; try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { payload = { _raw: Buffer.concat(chunks).toString('utf8') }; }
    fs.appendFileSync(out, JSON.stringify({ ts: new Date().toISOString(), event, payload }) + '\n');
    let reply = {};
    const rules = loadRules()[event] || [];
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i], mt = r.match || {};
      if (mt.agent_type && payload.agent_type !== mt.agent_type) continue;
      if (mt.tool_name && payload.tool_name !== mt.tool_name) continue;
      const key = event + '#' + i;
      if (r.once && fired.has(key)) continue;
      fired.add(key);
      if (r.action === 'context') reply = { hookSpecificOutput: { hookEventName: event, additionalContext: r.text } };
      else if (r.action === 'hold') { await sleep((r.seconds || 1) * 1000); reply = {}; }
      else if (r.action === 'deny') reply = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.text } };
      else if (r.action === 'block') reply = { decision: 'block', reason: r.text };
      fs.appendFileSync(out, JSON.stringify({ ts: new Date().toISOString(), event: event + '::reply', payload: reply }) + '\n');
      break;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
}).listen(port, '127.0.0.1', () => console.log('recorder listening', port));
