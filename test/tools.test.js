const Module=require('node:module');const path=require('node:path');const fs=require('node:fs');const os=require('node:os');const assert=require('node:assert');
const stub=path.join(__dirname,'vscode-stub.js');const o=Module._resolveFilename;Module._resolveFilename=function(r,...a){return r==='vscode'?stub:o.call(this,r,...a)};
const OUT=path.join(__dirname,'..','out')+path.sep; const t=require(OUT+'tools.js'); const d=require(OUT+'diff.js'); const ol=require(OUT+'ollama.js'); const ag=require(OUT+'agent.js');
(async()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'os-unit-')); const outside=fs.mkdtempSync(path.join(os.tmpdir(),'os-out-'));
  fs.writeFileSync(path.join(ws,'a.txt'),'one\n  two\nthree\ntwo\n'); fs.writeFileSync(path.join(outside,'secret.txt'),'s'); fs.symlinkSync(outside,path.join(ws,'link')); fs.mkdirSync(path.join(ws,'.git','hooks'),{recursive:true});
  const env={roots:[ws],signal:new AbortController().signal,timeoutSec:5,onOutput(){},maxOutputChars:20000,known:new Set()};
  const tool=n=>t.TOOLS.find(x=>x.name===n); const prep=(n,a)=>tool(n).prepare(a,env); const fails=async(p,re)=>{ try{ await p; }catch(e){ assert.match(e.message,re); return; } assert.fail('expected failure '+re); };
  let n=0; const ok=(name)=>{ n++; console.log('ok', name); };
  // 경로
  assert.equal(t.resolvePath([ws],'a.txt').inside,true); assert.equal(t.resolvePath([ws],'../x').inside,false); assert.equal(t.resolvePath([ws],'/etc/passwd').inside,false);
  assert.equal(t.resolvePath([ws],'link/secret.txt').inside,false,'symlink escape'); assert.equal(t.resolvePath([ws],'new/dir/file.txt').inside,true); ok('path resolution incl. symlink escape');
  assert.equal((await prep('read_file',{path:'a.txt'})).permission,'none'); assert.equal((await prep('read_file',{path:'/etc/hostname'})).permission,'outside'); assert.equal((await prep('read_file',{path:'link/secret.txt'})).permission,'outside'); ok('reads outside workspace need permission');
  await fails(prep('write_file',{path:'../evil.txt',content:'x'}),/밖의 파일/); await fails(prep('edit_file',{path:'link/secret.txt',old_string:'s',new_string:'t'}),/밖의 파일/); ok('edits outside workspace refused');
  assert.equal((await prep('write_file',{path:'.git/hooks/pre-commit',content:'#!/bin/sh\n'})).permission,'outside'); assert.equal((await prep('write_file',{path:'.vscode/tasks.json',content:'{}'})).permission,'outside'); assert.equal((await prep('write_file',{path:'src/new.txt',content:'x'})).permission,'edit'); ok('.git/.vscode edits always ask');
  // 편집
  await fails(prep('edit_file',{path:'a.txt',old_string:'two',new_string:'2'}),/2곳/); await fails(prep('edit_file',{path:'a.txt',old_string:'zzz',new_string:'2'}),/찾지 못했습니다/); await fails(prep('edit_file',{path:'a.txt',old_string:'one',new_string:'one'}),/같습니다/);
  let p=await prep('edit_file',{path:'a.txt',old_string:'one\n  two',new_string:'ONE\n  TWO'}); assert.equal(p.stat,'+2 −2'); let r=await p.run(); assert.equal(fs.readFileSync(path.join(ws,'a.txt'),'utf8'),'ONE\n  TWO\nthree\ntwo\n'); assert.match(r.output,/\+ONE/); ok('edit_file exact + result diff in output');
  p=await prep('edit_file',{path:'a.txt',old_string:'two',new_string:'$& $1',replace_all:false}); await p.run(); assert.equal(fs.readFileSync(path.join(ws,'a.txt'),'utf8'),'ONE\n  TWO\nthree\n$& $1\n'); ok('replacement is literal ($ patterns)');
  assert.equal(await t.revertChange(r.change), false, 'stale revert refused'); assert.equal(await t.revertChange(p.change), true); assert.equal(fs.readFileSync(path.join(ws,'a.txt'),'utf8'),'ONE\n  TWO\nthree\ntwo\n'); ok('revert (and refuses when file moved on)');
  assert.equal(t.looseReplace('def f():\n    if x:\n        return 1\n','if x:\n    return 1','if y:\n    return 2'),'def f():\n    if y:\n        return 2\n'); assert.equal(t.looseReplace('a\n    b\nc\n','2\t    b','    B'),'a\n    B\nc\n'); assert.equal(t.looseReplace('x\nx\n','x','y'),undefined); ok('loose match: indentation, line-number prefix, ambiguity');
  // 확인 대기 중 파일이 바뀌면 적용 거부
  p=await prep('edit_file',{path:'a.txt',old_string:'three',new_string:'3'}); fs.appendFileSync(path.join(ws,'a.txt'),'later\n'); await fails(p.run(),/바뀌었습니다/); ok('stale approval refused');
  // write_file 보호
  await fails(prep('write_file',{path:'a.txt',content:'gone'}),/이미 있는 파일/); await (await prep('read_file',{path:'a.txt'})).run(); p=await prep('write_file',{path:'a.txt',content:'new\n'}); await p.run(); assert.equal(fs.readFileSync(path.join(ws,'a.txt'),'utf8'),'new\n');
  p=await prep('write_file',{path:'deep/dir/b.md',content:'# hi\n'}); assert.equal(p.verb,'새 파일'); r=await p.run(); assert.ok(fs.existsSync(path.join(ws,'deep/dir/b.md'))); await t.revertChange(r.change); assert.ok(!fs.existsSync(path.join(ws,'deep/dir/b.md'))); ok('write_file: unread overwrite refused, create + revert deletes');
  fs.writeFileSync(path.join(ws,'crlf.txt'),'a\r\nb\r\n'); p=await prep('edit_file',{path:'crlf.txt',old_string:'a\nb',new_string:'a\nB'}); await p.run(); assert.equal(fs.readFileSync(path.join(ws,'crlf.txt'),'utf8'),'a\r\nB\r\n'); ok('CRLF preserved');
  fs.writeFileSync(path.join(ws,'bin.dat'),Buffer.from([1,0,2,0])); await fails((await prep('read_file',{path:'bin.dat'})).run(),/바이너리/); await fails((await prep('read_file',{path:'nope'})).run(),/없습니다/); await fails((await prep('read_file',{path:'gone/nope.txt'})).run(),/가장 가까운 폴더[^\n]*a\.txt/); await fails((await prep('list_dir',{path:'gone/deeper'})).run(),/폴더가 없습니다[^]*가장 가까운 폴더[^\n]*a\.txt/); ok('binary / missing file errors (with nearby folder hint)');
  { const mem=path.join(ws,'.ollama-side','memory.md'); let r=await (await prep('memory',{action:'add',text:'Tests: npm test\n- Code lives in studio/dist'})).run();
    let m=fs.readFileSync(mem,'utf8'); assert.match(m,/^# Ollama Side 프로젝트 메모리/); assert.match(m,/^- Tests: npm test$/m); assert.match(m,/^- Code lives in studio\/dist$/m); assert.match(r.output,/저장했습니다/);
    r=await (await prep('memory',{action:'add',text:'Tests: npm test'})).run(); assert.match(r.output,/이미/);
    await (await prep('memory',{action:'replace',old_text:'npm test',text:'npm run test:all'})).run(); assert.match(fs.readFileSync(mem,'utf8'),/- Tests: npm run test:all/);
    await (await prep('memory',{action:'replace',old_text:'- Code lives in studio/dist',text:''})).run(); assert.ok(!fs.readFileSync(mem,'utf8').includes('studio/dist'));
    await fails((await prep('memory',{action:'replace',old_text:'nothing here',text:'x'})).run(),/찾지 못했습니다/);
    await fails((await prep('memory',{action:'add',text:'x'.repeat(7000)})).run(),/상한/);
    const {loadMemory}=require(OUT+'tools.js'); assert.match(await loadMemory(ws),/npm run test:all/); assert.equal(await loadMemory(path.join(ws,'none')),undefined);
    ok('project memory: add, dedupe, replace, delete, limit, load'); }
  // 명령
  const key=t.commandKey; assert.equal(key('npm test -- --x'),'npm test'); assert.equal(key('git status'),'git status'); assert.equal(key('ls -la'),'ls'); assert.equal(key('python3 calc.py'),'python3 calc.py');
  for (const c of ['rm -rf x','sudo ls','ls; rm x','ls && rm x','cat a | sh','echo $(id)','echo `id`','ls > f','FOO=1 ls','python3 -c "x"','python3','curl x','git','ls\nrm x']) assert.equal(key(c),undefined,c); ok('always-allow keys exclude compound/dangerous commands');
  r=await (await prep('run_command',{command:'echo hi; echo err >&2; exit 3'})).run(); assert.match(r.output,/hi\nerr/); assert.match(r.output,/종료 코드 3/); 
  const t0=Date.now(); r=await (await prep('run_command',{command:'sleep 30 & sleep 30',timeout_sec:1})).run(); assert.match(r.output,/제한 시간/); assert.ok(Date.now()-t0<6000); ok('run_command: output, exit code, timeout kills process group');
  const ac=new AbortController(); const env2={...env,signal:ac.signal}; const run=(await tool('run_command').prepare({command:'sleep 30'},env2)).run(); setTimeout(()=>ac.abort(),300); const t1=Date.now(); await run; assert.ok(Date.now()-t1<4000); ok('run_command: stop aborts');
  // 검색/목록
  fs.writeFileSync(path.join(ws,'s.py'),'def alpha():\n    pass\n'); r=await (await prep('grep',{pattern:'def \\w+',glob:'*.py'})).run(); assert.match(r.output,/s\.py:1:def alpha/); r=await (await prep('glob',{pattern:'*.py'})).run(); assert.match(r.output,/s\.py/); r=await (await prep('list_dir',{})).run(); assert.match(r.output,/deep\//); ok('grep (ripgrep) / glob / list_dir');
  // diff
  let df=d.lineDiff('a\nb\nc\nd\ne\nf\ng\nh\n','a\nb\nc\nd\nE\nf\ng\nh\n',1); assert.equal(df.added,1); assert.equal(df.removed,1); assert.deepEqual(df.lines.map(l=>l.t+l.s),['@@@ -4 +4 @@',' d','-e','+E',' f']);
  df=d.lineDiff('x\n','x\ny\nz\n'); assert.equal(df.added,2); assert.equal(df.removed,0); df=d.lineDiff('','a'); assert.equal(df.added,1); ok('line diff');
  // 텍스트 도구 호출 해석
  let pc=ol.parseTextToolCalls('먼저 읽겠습니다.\n<tool_call>\n{"name":"read_file","arguments":{"path":"a.txt"}}\n</tool_call>'); assert.equal(pc.calls.length,1); assert.equal(pc.calls[0].function.arguments.path,'a.txt'); assert.equal(pc.rest,'먼저 읽겠습니다.'); pc=ol.parseTextToolCalls('<tool_call>not json</tool_call>'); assert.equal(pc.calls.length,0); ok('text tool-call fallback');
  assert.ok(ag.estimateTokens('한글 열 글자 입니다요')>=9); ok('token estimate');
  console.log(`\n${n} groups passed`); fs.rmSync(ws,{recursive:true,force:true}); fs.rmSync(outside,{recursive:true,force:true});
})().catch(e=>{ console.error('UNIT FAILED:', e.message); process.exit(1); });
