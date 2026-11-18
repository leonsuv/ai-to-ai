import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { providers } from './providers/index.js';

const dir = path.dirname(fileURLToPath(import.meta.url));

// minimales .env-Loading
try {
  for (const line of fs.readFileSync(path.join(dir, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// ---- Sessions: laufen serverseitig, unabhängig vom Browser; gespeichert in data/<id>.json ----
const DATA = path.join(dir, 'data');
fs.mkdirSync(DATA, { recursive: true });
const sessions = new Map(); // id -> session (JSON-serialisierbar)
const live = new Map(); // id -> { ac, listeners } nur für laufende Sessions

const persist = (s) => fs.writeFile(path.join(DATA, s.id + '.json'), JSON.stringify(s), () => {});
const persistSync = (s) => fs.writeFileSync(path.join(DATA, s.id + '.json'), JSON.stringify(s));

for (const f of fs.readdirSync(DATA)) {
  if (!f.endsWith('.json')) continue;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
    if (s.status === 'running') { s.status = 'stopped'; s.error = 'Server wurde neu gestartet'; persistSync(s); }
    sessions.set(s.id, s);
  } catch {}
}

const summary = (s) => ({
  id: s.id, status: s.status, createdAt: s.createdAt,
  models: s.config.agents.map((a) => a.model),
  turns: s.messages.filter((m) => m.kind === 'msg').length,
  maxTurns: s.config.maxTurns,
  opening: s.config.opening.slice(0, 80),
});

function apply(s, ev) {
  if (ev.type === 'opening') s.messages.push({ kind: 'opening', agent: ev.to, text: ev.text });
  else if (ev.type === 'start') s.messages.push({ kind: 'msg', agent: ev.agent, turn: ev.turn, text: '' });
  else if (ev.type === 'delta') s.messages[s.messages.length - 1].text += ev.text;
  else if (ev.type === 'end') s.messages[s.messages.length - 1].done = true;
  else if (ev.type === 'status') { s.status = ev.status; s.error = ev.message; }
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});
const MAX_RETRIES = 6;

// Kern: Zwei Agents, jeder mit eigener Historie. Die Antworten des jeweils anderen
// kommen beim Empfänger als role "user" an, die eigenen als "assistant".
// Die Historien werden aus s.messages aufgebaut, so ist Fortsetzen einer Session möglich.
async function runConversation(s, emit, signal) {
  const { agents, opening, maxTurns } = s.config;
  if (!s.messages.length) emit({ type: 'opening', to: 0, text: opening });

  const histories = [[{ role: 'user', content: opening }], []];
  let current = 0;
  for (const m of s.messages) {
    if (m.kind !== 'msg') continue;
    histories[m.agent].push({ role: 'assistant', content: m.text });
    histories[1 - m.agent].push({ role: 'user', content: m.text });
    current = 1 - m.agent;
  }

  for (let turn = s.messages.filter((m) => m.kind === 'msg').length; turn < maxTurns; turn++) {
    if (signal.aborted) return;
    const a = agents[current];
    const provider = providers[a.provider];
    if (!provider) throw new Error(`Unbekannter Provider: ${a.provider}`);

    emit({ type: 'start', agent: current, turn });
    let full = '';
    for (let attempt = 0; ; attempt++) {
      try {
        for await (const chunk of provider.stream({ model: a.model, system: a.system, messages: histories[current], signal })) {
          full += chunk;
          emit({ type: 'delta', agent: current, text: chunk });
        }
        break;
      } catch (e) {
        // nur wiederholen, wenn noch nichts angekommen ist und der Fehler vorübergehend ist
        const transient = e.status === 429 || e.status >= 500;
        if (signal.aborted || full || !transient || attempt >= MAX_RETRIES) throw e;
        const wait = Math.min(60, 5 * 2 ** attempt);
        emit({ type: 'retry', agent: current, attempt: attempt + 1, wait, message: e.message.slice(0, 200) });
        await sleep(wait * 1000, signal);
        if (signal.aborted) return;
      }
    }
    emit({ type: 'end', agent: current, turn });

    if (!full.trim()) throw new Error(`Agent ${current + 1} lieferte eine leere Antwort`);
    histories[current].push({ role: 'assistant', content: full });
    histories[1 - current].push({ role: 'user', content: full });
    current = 1 - current;
  }
}

async function runSession(s) {
  const lv = { ac: new AbortController(), listeners: new Set() };
  live.set(s.id, lv);
  const emit = (ev) => {
    apply(s, ev);
    for (const w of lv.listeners) w(ev);
    if (ev.type !== 'delta') persist(s);
  };
  try {
    await runConversation(s, emit, lv.ac.signal);
    emit({ type: 'status', status: lv.ac.signal.aborted ? 'stopped' : 'done' });
  } catch (e) {
    if (lv.ac.signal.aborted) emit({ type: 'status', status: 'stopped' });
    else emit({ type: 'status', status: 'error', message: e.message });
  }
  live.delete(s.id);
}

function shutdown() {
  for (const [id, lv] of live) {
    lv.ac.abort();
    const s = sessions.get(id);
    s.status = 'stopped'; s.error = 'Server beendet';
    persistSync(s);
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---- HTTP ----
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const readBody = async (req) => {
  let s = '';
  for await (const c of req) s += c;
  return JSON.parse(s || '{}');
};

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/api/providers') {
      return json(res, 200, Object.values(providers).map((x) => ({ id: x.id, label: x.label })));
    }
    if (req.method === 'GET' && p === '/api/models') {
      const pr = providers[url.searchParams.get('provider')];
      if (!pr) return json(res, 404, { error: 'Provider unbekannt' });
      return json(res, 200, await pr.listModels());
    }

    if (p === '/api/sessions' && req.method === 'GET') {
      return json(res, 200, [...sessions.values()].map(summary).sort((a, b) => b.createdAt - a.createdAt));
    }
    if (p === '/api/sessions' && req.method === 'POST') {
      const cfg = await readBody(req);
      if (!Array.isArray(cfg.agents) || cfg.agents.length !== 2 || !cfg.opening) return json(res, 400, { error: 'ungültige Konfiguration' });
      const s = {
        id: crypto.randomUUID().slice(0, 8), createdAt: Date.now(), status: 'running', messages: [],
        config: { agents: cfg.agents, opening: cfg.opening, maxTurns: Math.max(1, Math.min(500, +cfg.maxTurns || 10)) },
      };
      sessions.set(s.id, s);
      persist(s);
      runSession(s);
      return json(res, 200, summary(s));
    }

    const m = p.match(/^\/api\/sessions\/([\w-]+)(?:\/(stream|stop|resume))?$/);
    if (m) {
      const s = sessions.get(m[1]);
      if (!s) return json(res, 404, { error: 'Session nicht gefunden' });

      if (m[2] === 'stop' && req.method === 'POST') {
        live.get(s.id)?.ac.abort(); // bricht auch den laufenden Upstream-Request mitten im Token ab
        return json(res, 200, { ok: true });
      }
      if (m[2] === 'resume' && req.method === 'POST') {
        if (live.has(s.id)) return json(res, 409, { error: 'Session läuft bereits' });
        const last = s.messages[s.messages.length - 1];
        if (last?.kind === 'msg' && !last.done) s.messages.pop(); // unvollständige Antwort verwerfen
        const turns = s.messages.filter((x) => x.kind === 'msg').length;
        if (turns >= s.config.maxTurns) s.config.maxTurns = Math.min(500, turns + 10);
        s.status = 'running'; s.error = undefined;
        persist(s);
        runSession(s);
        return json(res, 200, summary(s));
      }
      if (m[2] === 'stream' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        res.write(JSON.stringify({ type: 'snapshot', session: s }) + '\n');
        const lv = live.get(s.id);
        if (!lv) return res.end();
        const w = (ev) => { res.write(JSON.stringify(ev) + '\n'); if (ev.type === 'status') res.end(); };
        lv.listeners.add(w);
        res.on('close', () => lv.listeners.delete(w)); // Schließen des Tabs stoppt die Session NICHT
        return;
      }
      if (!m[2] && req.method === 'DELETE') {
        live.get(s.id)?.ac.abort();
        sessions.delete(s.id);
        fs.rm(path.join(DATA, s.id + '.json'), () => {});
        return json(res, 200, { ok: true });
      }
    }

    // statische Dateien
    const file = path.join(dir, 'public', p === '/' ? 'index.html' : p);
    if (!file.startsWith(path.join(dir, 'public')) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else res.end();
  }
})
// HOST: Standard nur localhost; auf dem Server nur die Docker-Gateway-Adresse für Traefik.
.listen(PORT, HOST, () => console.log(`http://${HOST}:${PORT}`));
