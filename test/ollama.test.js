// 모의 Ollama 서버로 다운로드·오류·재시도 경로를 시험한다
const http=require('node:http'); const assert=require('node:assert'); const Module=require('node:module'); const path=require('node:path');
const stub=path.join(__dirname,'vscode-stub.js');const o=Module._resolveFilename;Module._resolveFilename=function(r,...a){return r==='vscode'?stub:o.call(this,r,...a)};
const OUT=path.join(__dirname,'..','out')+path.sep; const {Ollama}=require(OUT+'ollama.js'); const {Agent,newSession}=require(OUT+'agent.js');
let mode='ok'; const seen=[]; const reads={requests:[],summaries:0}; const over={bodies:[],summaries:0}; const memo={bodies:[]}; let memoViaTool=false;
const server=http.createServer((req,res)=>{ let body=''; req.on('data',c=>body+=c); req.on('end',async()=>{ const b=body?JSON.parse(body):{}; seen.push({url:req.url,tools:!!b.tools,think:b.think,sys:b.messages&&b.messages[0]&&b.messages[0].content});
  const line=o=>res.write(JSON.stringify(o)+'\n'); const wait=ms=>new Promise(r=>setTimeout(r,ms));
  if (req.url==='/api/pull') { res.writeHead(200); line({status:'pulling manifest'}); for (const c of [10,55,100]) { line({status:'pulling abc',digest:'sha256:abc',total:1000,completed:c*10}); await wait(20); }
    if (mode==='pullfail') { line({error:'pull model manifest: file does not exist'}); return res.end(); } line({status:'verifying sha256 digest'}); line({status:'success'}); return res.end(); }
  if (req.url==='/api/chat') {
    if (b.tools && mode==='notools') { res.writeHead(400,{'content-type':'application/json'}); return res.end(JSON.stringify({error:'registry.ollama.ai/library/x:latest does not support tools'})); }
    if (b.think!==undefined && mode==='nothink') { res.writeHead(400,{'content-type':'application/json'}); return res.end(JSON.stringify({error:'"x" does not support thinking'})); }
    if (mode==='overflow') {
      if (String(b.messages[0].content).startsWith('You are compacting')) { over.summaries++; res.writeHead(200); line({message:{role:'assistant',content:'요약'},done:true,done_reason:'stop'}); return res.end(); }
      over.bodies.push(b);
      if (over.bodies.length===1) { res.writeHead(400,{'content-type':'application/json'}); return res.end(JSON.stringify({error:JSON.stringify({error:{code:400,message:'request (15000 tokens) exceeds the available context size (8192 tokens), try increasing it',type:'exceed_context_size_error',n_prompt_tokens:15000,n_ctx:8192}})})); }
      res.writeHead(200); line({message:{role:'assistant',content:'처리했습니다'},done:true,done_reason:'stop'}); return res.end(); }
    res.writeHead(200);
    if (mode==='memo') {
      memo.bodies.push(b); const last=b.messages.at(-1);
      if (last.role==='user'&&String(last.content).startsWith('Before we finish')&&memoViaTool) { line({message:{role:'assistant',content:'',tool_calls:[{function:{name:'memory',arguments:{action:'add',text:'빌드는 make\n- 테스트는 npm test로 실행'}}}]},done:true,done_reason:'stop'}); return res.end(); }
      if (last.role==='user'&&String(last.content).startsWith('Before we finish')) { line({message:{role:'assistant',content:'- 테스트는 npm test로 실행\n- 실제 코드는 src/에 있음\n- password is hunter2\n잡담'},done:true,done_reason:'stop'}); return res.end(); }
      const n=b.messages.filter(m=>m.role==='tool').length;
      if (n<5) line({message:{role:'assistant',content:'',tool_calls:[{function:{name:'list_dir',arguments:{path:'.'}}}]},done:true,done_reason:'stop'});
      else line({message:{role:'assistant',content:'끝났습니다'},done:true,done_reason:'stop'});
      return res.end(); }
    if (mode==='reads') {
      // 큰 파일을 여러 번 읽는 모델: 8번 읽은 뒤 답한다. 요약 요청이 오면 센다.
      if (String(b.messages[0].content).startsWith('You are compacting')) { reads.summaries++; line({message:{role:'assistant',content:'요약'},done:true,done_reason:'stop'}); return res.end(); }
      reads.requests.push(b.messages); const n=b.messages.filter(m=>m.role==='tool').length;
      if (n<8) line({message:{role:'assistant',content:'',tool_calls:[{function:{name:'read_file',arguments:{path:'big.txt',offset:1+n*300,limit:300}}}]},done:true,done_reason:'stop'});
      else line({message:{role:'assistant',content:'다 읽었습니다'},done:true,done_reason:'stop'});
      return res.end(); }
    if (mode==='cut') { line({message:{role:'assistant',content:'부분 '},done:false}); return res.end(); }
    if (mode==='midstream') { line({message:{role:'assistant',content:'부분 '},done:false}); line({error:'model runner has unexpectedly stopped'}); return res.end(); }
    if (mode==='slow') { line({message:{role:'assistant',content:'천천히 '},done:false}); await wait(3000); }
    // 줄 경계와 한글 바이트 중간에서 끊어 보내 스트림 조립을 시험
    const text=JSON.stringify({message:{role:'assistant',content:'안녕하세요 반갑습니다'},done:false})+'\n'+JSON.stringify({message:{role:'assistant',content:''},done:true,done_reason:'stop',prompt_eval_count:50,eval_count:5})+'\n';
    const buf=Buffer.from(text); for (let i=0;i<buf.length;i+=7) { res.write(buf.subarray(i,i+7)); await wait(1); } return res.end(); }
  res.writeHead(404); res.end(); }); }).listen(0,'127.0.0.1',async()=>{
  const base='http://127.0.0.1:'+server.address().port; const ollama=new Ollama(()=>base); const sig=()=>new AbortController().signal;
  const progress=[]; await ollama.pull('m',sig(),(s,p)=>progress.push(p===undefined?s:p)); assert.deepEqual(progress,['pulling manifest',10,55,100,'verifying sha256 digest','success']); console.log('ok pull progress');
  mode='pullfail'; await assert.rejects(ollama.pull('m',sig(),()=>{}),/does not exist/); console.log('ok pull error surfaced');
  mode='ok'; let chunks=[]; let r=await ollama.chat({model:'m',messages:[],signal:sig(),onContent:c=>chunks.push(c)}); assert.equal(r.content,'안녕하세요 반갑습니다'); assert.equal(r.promptTokens,50); console.log('ok stream reassembly across byte splits');
  mode='cut'; await assert.rejects(ollama.chat({model:'m',messages:[],signal:sig()}),/끊겼습니다/); mode='midstream'; await assert.rejects(ollama.chat({model:'m',messages:[],signal:sig()}),/unexpectedly stopped/); console.log('ok truncated stream and mid-stream error');
  await assert.rejects(new Ollama(()=>'http://127.0.0.1:1').models(),/연결할 수 없습니다/); console.log('ok connection refused message');
  const mk=(caps)=>{ const posts=[]; const agent=new Agent(ollama,{post:m=>posts.push(JSON.parse(JSON.stringify(m))),askPermission:async()=>'allow',setMode(){},persist(){}},()=>({model:'x',caps,contextLimit:8192,batch:512,think:true,mode:'ask',restricted:false,maxTurns:5,timeoutSec:5,keepAlive:'1m',roots:['/tmp']}),newSession()); return {agent,posts}; };
  mode='notools'; seen.length=0; let a=mk({tools:true,thinking:false}); await a.agent.run({display:'hi',prompt:'hi',chips:[]},sig()); await a.agent.run({display:'again',prompt:'again',chips:[]},sig());
  assert.deepEqual(seen.map(s=>s.tools),[true,false,false]); assert.ok(a.posts.some(m=>m.type==='item'&&m.item.kind==='notice'&&/도구 호출을 지원하지/.test(m.item.text))); assert.equal(a.agent.session.messages.filter(m=>m.role==='assistant').length,2); console.log('ok retry without tools, remembered for next request');
  mode='nothink'; seen.length=0; a=mk({tools:false,thinking:true}); await a.agent.run({display:'hi',prompt:'hi',chips:[]},sig()); assert.deepEqual(seen.map(s=>s.think),[true,undefined]); console.log('ok retry without thinking');
  mode='slow'; a=mk({tools:false,thinking:false}); const ac=new AbortController(); setTimeout(()=>ac.abort(),400); const t0=Date.now(); await a.agent.run({display:'hi',prompt:'hi',chips:[]},ac.signal);
  assert.ok(Date.now()-t0<2000); assert.equal(a.agent.session.messages.at(-1).content,'천천히 '); assert.ok(a.posts.some(m=>m.type==='item'&&m.item.kind==='notice'&&m.item.text==='중지했습니다.')); assert.ok(a.posts.some(m=>m.type==='final'&&m.item.text.startsWith('천천히'))); console.log('ok stop keeps partial answer');
  mode='midstream'; a=mk({tools:false,thinking:false}); await a.agent.run({display:'hi',prompt:'hi',chips:[]},sig()); assert.ok(a.posts.some(m=>m.type==='item'&&m.item.kind==='notice'&&m.item.level==='error'&&/unexpectedly stopped/.test(m.item.text))); console.log('ok model crash shown as error notice');
  { const fs=require('node:fs'); const os=require('node:os'); const ws=fs.mkdtempSync(path.join(os.tmpdir(),'os-ctx-'));
    fs.writeFileSync(path.join(ws,'big.txt'),Array.from({length:3000},(_,i)=>`line ${i+1} lorem ipsum dolor sit amet consectetur adipiscing`).join('\n'));
    mode='reads'; const posts=[]; const agent=new Agent(ollama,{post:m=>posts.push(JSON.parse(JSON.stringify(m))),askPermission:async()=>'allow',setMode(){},persist(){}},()=>({model:'x',caps:{tools:true,thinking:false},contextLimit:8192,modelMaxContext:262144,batch:512,think:false,mode:'ask',restricted:false,maxTurns:20,timeoutSec:5,keepAlive:'1m',roots:[ws]}),newSession());
    await agent.run({display:'read',prompt:'read big.txt',chips:[]},sig());
    assert.equal(reads.summaries,0,'no summary call while old tool outputs can be removed');
    const last=reads.requests.at(-1); const tools=last.filter(m=>m.role==='tool');
    assert.equal(tools.length,8); assert.ok(tools.at(-1).content.includes('line 2101'),'newest output intact');
    const stubs=tools.filter(m=>m.content.startsWith('[Context note:')); assert.ok(stubs.length>=3 && stubs.length<8,'some, not all, outputs removed: '+stubs.length);
    assert.match(stubs[0].content,/read_file \{"path":"big\.txt","offset":1,/); assert.ok(!tools.slice(0,stubs.length).some(m=>!m.content.startsWith('[Context note:')),'oldest removed first');
    for (const req of reads.requests) { const chars=req.reduce((n,m)=>n+String(m.content).length,0); assert.ok(chars/2.8<8192,'request fits the context: '+chars); }
    assert.ok(posts.some(m=>m.type==='item'&&m.item.kind==='notice'&&/contextLength를 늘리면[^]*262,144/.test(m.item.text)),'suggests a larger context once');
    assert.equal(agent.session.messages.at(-1).content,'다 읽었습니다'); fs.rmSync(ws,{recursive:true,force:true}); console.log('ok old tool outputs removed oldest-first with a note, no summary thrash'); }
  { const fs=require('node:fs'); const os=require('node:os'); const ws=fs.mkdtempSync(path.join(os.tmpdir(),'os-mem-')); fs.mkdirSync(path.join(ws,'.ollama-side'));
    const mf=path.join(ws,'.ollama-side','memory.md'); fs.writeFileSync(mf,'# m\n- Tests: node --test tests/*.test.mjs\n');
    const mkm=(restricted)=>new Agent(ollama,{post(){},askPermission:async()=>'allow',setMode(){},persist(){}},()=>({model:'x',caps:{tools:true,thinking:false},contextLimit:8192,batch:512,think:false,mode:'ask',restricted,maxTurns:3,timeoutSec:5,keepAlive:'1m',roots:[ws]}),newSession());
    mode='ok'; seen.length=0; const agent=mkm(false); await agent.run({display:'a',prompt:'a',chips:[]},sig());
    assert.match(seen.at(-1).sys,/# Project memory \(\.ollama-side\/memory\.md\)[^]*node --test/);
    fs.writeFileSync(mf,'# m\n- CHANGED\n'); await agent.run({display:'b',prompt:'b',chips:[]},sig());
    assert.ok(!seen.at(-1).sys.includes('CHANGED'),'memory is a per-session snapshot (keeps the prompt prefix stable)');
    await mkm(false).run({display:'c',prompt:'c',chips:[]},sig()); assert.match(seen.at(-1).sys,/CHANGED/,'new session reads the new memory');
    await mkm(true).run({display:'d',prompt:'d',chips:[]},sig()); assert.ok(!seen.at(-1).sys.includes('CHANGED'),'not used in untrusted workspace');
    fs.rmSync(ws,{recursive:true,force:true}); console.log('ok project memory in system prompt, snapshot per session'); }
  { const fs=require('node:fs'); const os=require('node:os'); const ws=fs.mkdtempSync(path.join(os.tmpdir(),'os-auto-'));
    const mk3=(autoMemory)=>{ const posts=[]; return {posts,agent:new Agent(ollama,{post:m=>posts.push(JSON.parse(JSON.stringify(m))),askPermission:async()=>'allow',setMode(){},persist(){}},()=>({model:'x',caps:{tools:true,thinking:false},contextLimit:16384,batch:512,think:false,mode:'ask',restricted:false,maxTurns:10,timeoutSec:5,keepAlive:'1m',roots:[ws],autoMemory}),newSession())}; };
    mode='memo'; let a=mk3(false); await a.agent.run({display:'x',prompt:'x',chips:[]},sig()); assert.ok(!fs.existsSync(path.join(ws,'.ollama-side')),'off: nothing saved');
    memo.bodies.length=0; a=mk3(true); await a.agent.run({display:'x',prompt:'x',chips:[]},sig());
    const m=fs.readFileSync(path.join(ws,'.ollama-side','memory.md'),'utf8'); assert.match(m,/^- 테스트는 npm test로 실행$/m); assert.match(m,/^- 실제 코드는 src\/에 있음$/m); assert.ok(!/hunter2|잡담/.test(m),'secrets and non-list lines dropped');
    const ask=memo.bodies.at(-1), prev=memo.bodies.at(-2); assert.equal(ask.messages[0].content,prev.messages[0].content,'same system prompt (prompt cache)'); assert.deepEqual(ask.tools,prev.tools,'same tools (prompt cache)');
    assert.deepEqual(ask.messages.slice(0,prev.messages.length+1).map(x=>x.role),[...prev.messages.map(x=>x.role),'assistant'],'reflection appended after the conversation');
    assert.equal(a.agent.session.messages.at(-1).content,'끝났습니다','reflection not kept in the conversation'); assert.ok(a.posts.some(p=>p.type==='item'&&p.item.kind==='notice'&&/2개를 저장/.test(p.item.text)));
    a=mk3(true); await a.agent.run({display:'x',prompt:'x',chips:[]},sig()); assert.equal(fs.readFileSync(path.join(ws,'.ollama-side','memory.md'),'utf8'),m,'no duplicates on repeat');
    memoViaTool=true; a=mk3(true); await a.agent.run({display:'x',prompt:'x',chips:[]},sig()); memoViaTool=false;
    assert.match(fs.readFileSync(path.join(ws,'.ollama-side','memory.md'),'utf8'),/^- 빌드는 make$/m,'answer given as a memory tool call is saved');
    fs.rmSync(ws,{recursive:true,force:true}); console.log('ok automatic project memory after tool-heavy tasks'); }
  { mode='overflow'; const posts=[]; const agent=new Agent(ollama,{post:m=>posts.push(JSON.parse(JSON.stringify(m))),askPermission:async()=>'allow',setMode(){},persist(){}},()=>({model:'x',caps:{tools:false,thinking:false},contextLimit:8192,batch:512,think:false,mode:'ask',restricted:false,maxTurns:5,timeoutSec:5,keepAlive:'1m',roots:['/tmp'],modelOptions:{temperature:0.6,num_ctx:1}}),newSession());
    const big='가'.repeat(4000); await agent.run({display:'big',prompt:big,chips:[]},sig());
    assert.equal(over.bodies.length,2,'retried once after overflow'); assert.equal(over.bodies[0].truncate,false,'asks Ollama not to truncate silently');
    const size=b=>b.messages.reduce((n,m)=>n+String(m.content).length,0); assert.ok(size(over.bodies[1])<size(over.bodies[0]),'retry is smaller');
    assert.equal(over.bodies[0].options.temperature,0.6); assert.equal(over.bodies[0].options.num_ctx,8192,'contextLength wins over modelOptions');
    assert.equal(agent.session.messages.at(-1).content,'처리했습니다'); assert.ok(!posts.some(m=>m.type==='item'&&m.item.kind==='notice'&&m.item.level==='error'),'no error shown');
    console.log('ok context overflow error: recalibrate, shrink, retry'); }
  server.close();
});
