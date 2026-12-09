// 최소한의 vscode 모듈 대역: 도구와 에이전트를 VS Code 없이 돌리기 위한 것
const fs = require('node:fs'); const path = require('node:path');
class Uri { constructor(p){ this.fsPath=p; this.scheme='file'; this.path=p; } static file(p){ return new Uri(p); } }
function walk(dir, out=[]) { for (const e of fs.readdirSync(dir,{withFileTypes:true})) { if (['node_modules','.git','out'].includes(e.name)) continue; const p=path.join(dir,e.name); e.isDirectory()?walk(p,out):out.push(p);} return out; }
function globToRe(g){ return new RegExp('^'+g.replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*\*\//g,'§').replace(/\*/g,'[^/]*').replace(/§/g,'(?:.*/)?')+'$'); }
module.exports = {
  Uri, Range: class { constructor(a,b){ this.start=a; this.end=b; } }, Position: class { constructor(l,c){ this.line=l; this.character=c; } },
  RelativePattern: class { constructor(base, pattern){ this.base=base.fsPath||base; this.pattern=pattern; } },
  WorkspaceEdit: class {}, DiagnosticSeverity: { Error:0, Warning:1, Information:2, Hint:3 },
  workspace: { textDocuments: [], applyEdit: async()=>true, fs: { delete: async (u)=>fs.promises.unlink(u.fsPath) },
    findFiles: async (rp, _ex, max) => { const re=globToRe(rp.pattern); return walk(rp.base).filter(f=>re.test(path.relative(rp.base,f))).slice(0,max).map(f=>new Uri(f)); } },
  languages: { getDiagnostics: (u) => u ? [] : [] },
  env: { appRoot: process.env.VSCODE_APP_ROOT || '/usr/share/code/resources/app' },
};
