// Command hook shim. Usage: node hook.mjs <Event>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const event = process.argv[2] || 'Unknown';
function main() {
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let info;
  try {
    info = JSON.parse(fs.readFileSync(path.join(dir, '.antfarm', 'server.json'), 'utf8'));
    process.kill(info.pid, 0);
  } catch { return; } // fast path: no server
  const chunks = [];
  process.stdin.on('data', c => chunks.push(c));
  process.stdin.on('end', () => {
    const body = Buffer.concat(chunks);
    const req = http.request({ host: '127.0.0.1', port: info.port, path: '/hook/' + encodeURIComponent(event), method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, res => {
      const out = [];
      res.on('data', c => out.push(c));
      res.on('end', () => {
        try {
          const j = JSON.parse(Buffer.concat(out).toString('utf8'));
          if (j && typeof j === 'object' && !Array.isArray(j) && Object.keys(j).length) process.stdout.write(JSON.stringify(j));
        } catch {}
        process.exit(0);
      });
    });
    req.on('error', () => process.exit(0));
    req.setTimeout(600000, () => process.exit(0));
    req.end(body);
  });
}
try { main(); } catch { process.exit(0); }
