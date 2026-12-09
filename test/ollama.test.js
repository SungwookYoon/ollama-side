// 모의 Ollama 서버로 다운로드·오류·재시도 경로를 시험한다
const http=require('node:http'); const assert=require('node:assert'); const Module=require('node:module'); const path=require('node:path');
const stub=path.join(__dirname,'vscode-stub.js');const o=Module._resolveFilename;Module._resolveFilename=function(r,...a){return r==='vscode'?stub:o.call(this,r,...a)};
const OUT=path.join(__dirname,'..','out')+path.sep; const {Ollama}=require(OUT+'ollama.js'); const {Agent,newSession}=require(OUT+'agent.js');
let mode='ok'; const seen=[];
const server=http.createServer((req,res)=>{ let body=''; req.on('data',c=>body+=c); req.on('end',async()=>{ const b=body?JSON.parse(body):{}; seen.push({url:req.url,tools:!!b.tools,think:b.think});
  const line=o=>res.write(JSON.stringify(o)+'\n'); const wait=ms=>new Promise(r=>setTimeout(r,ms));
  if (req.url==='/api/pull') { res.writeHead(200); line({status:'pulling manifest'}); for (const c of [10,55,100]) { line({status:'pulling abc',digest:'sha256:abc',total:1000,completed:c*10}); await wait(20); }
    if (mode==='pullfail') { line({error:'pull model manifest: file does not exist'}); return res.end(); } line({status:'verifying sha256 digest'}); line({status:'success'}); return res.end(); }
  if (req.url==='/api/chat') {
    if (b.tools && mode==='notools') { res.writeHead(400,{'content-type':'application/json'}); return res.end(JSON.stringify({error:'registry.ollama.ai/library/x:latest does not support tools'})); }
    if (b.think!==undefined && mode==='nothink') { res.writeHead(400,{'content-type':'application/json'}); return res.end(JSON.stringify({error:'"x" does not support thinking'})); }
    res.writeHead(200);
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
  server.close();
});
