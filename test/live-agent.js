// 실제 Ollama로 에이전트 루프를 돌린다(모델 필요, npm test에는 포함되지 않음).
// 사용: node test/live-agent.js <모델> <ask|acceptEdits|plan> <작업 폴더> '<요청>|||<다음 요청>' [deny]
// 환경 변수: CTX(컨텍스트 길이, 기본 16384), THINK=0(생각 끄기), DEBUG_CALLS=1(도구 호출 인자 출력)
const Module = require('node:module'); const path = require('node:path');
const stub = path.join(__dirname, 'vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) { return req === 'vscode' ? stub : orig.call(this, req, ...rest); };
const OUT = path.join(__dirname, '..', 'out');
const { Agent, newSession } = require(OUT + '/agent.js');
const { Ollama } = require(OUT + '/ollama.js');
const [model, mode, ws, prompt, policy] = process.argv.slice(2);
(async () => {
  const ollama = new Ollama(() => 'http://127.0.0.1:11434');
  if (process.env.DEBUG_CALLS) { const chat = ollama.chat.bind(ollama); ollama.chat = async (r) => { const res = await chat(r); for (const c of res.toolCalls) console.log('  [call] ' + c.function.name + ' ' + JSON.stringify(c.function.arguments)); return res; }; }
  const info = (await ollama.models()).find(m => m.name === model);
  if (!info) throw new Error('model not installed: ' + model);
  const caps = { tools: info.capabilities.includes('tools'), thinking: info.capabilities.includes('thinking') };
  let currentMode = mode; const log = (...a) => console.log(...a);
  const items = new Map();
  const host = {
    post(m) {
      if (m.type === 'tool') { const prev = items.get(m.item.id); if (prev !== m.item.status) { items.set(m.item.id, m.item.status); log(`  [tool ${m.item.status}] ${m.item.verb} ${m.item.target} ${m.item.stat||''} ${m.item.summary||''}${m.item.status==='error' ? ' :: '+m.item.output : ''}`); } }
      else if (m.type === 'final') log(`  [assistant${m.item.thinkingSec ? ' think '+m.item.thinkingSec+'s' : ''}] ${m.item.text.slice(0, 700)}`);
      else if (m.type === 'item' && m.item.kind === 'notice') log(`  [notice ${m.item.level}] ${m.item.text}`);
      else if (m.type === 'todos') log('  [todos] ' + m.todos.map(t => `${t.status[0]}:${t.content}`).join(' | '));
      else if (m.type === 'usage') log(`  [usage] ${m.used}/${m.limit}`);
    },
    async askPermission(id) { const d = policy === 'deny' ? 'deny' : 'allow'; log(`  [permission asked] -> ${d}`); return d; },
    setMode(m) { currentMode = m; }, persist() {}
  };
  const settings = () => ({ model, caps, contextLimit: Number(process.env.CTX || 16384), batch: Number(process.env.BATCH || 512), think: process.env.THINK !== '0', mode: currentMode, restricted: false, maxTurns: Number(process.env.MAX_TURNS || 25), modelMaxContext: info.contextLength, modelOptions: process.env.OPTS ? JSON.parse(process.env.OPTS) : undefined, timeoutSec: 60, keepAlive: '10m', roots: [ws] });
  const agent = new Agent(ollama, host, settings, newSession());
  const t0 = Date.now();
  for (const p of prompt.split('|||')) { log('USER: ' + p); await agent.run({ display: p, prompt: p, chips: [] }, new AbortController().signal); }
  log(`done in ${((Date.now()-t0)/1000).toFixed(1)}s; messages=${agent.session.messages.length}; roles=${agent.session.messages.map(m=>m.role[0]).join('')}`);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
