/** 에이전트가 쓰는 도구: 파일 읽기·검색·편집, 명령 실행, 진단, 할 일 목록 */
import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { additionPreview, DiffLine, lineDiff } from './diff';

export class ToolError extends Error {}

export interface ToolEnv {
  /** 열려 있는 작업 폴더(파일 시스템 경로). 첫 번째가 상대 경로의 기준이다. */
  roots: string[];
  signal: AbortSignal;
  timeoutSec: number;
  onOutput: (chunk: string) => void;
  /** 도구 출력 하나의 최대 글자 수(컨텍스트 길이에 비례) */
  maxOutputChars: number;
  /** 이 대화에서 모델이 끝까지 읽었거나 직접 쓴 파일(절대 경로). 읽지 않은 파일을 통째로 덮어쓰지 못하게 한다. */
  known: Set<string>;
}

export interface FileChange {
  path: string;
  before: string | null;
  after: string;
}

export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ToolOutcome {
  /** 모델에게 돌려주는 결과 */
  output: string;
  /** 카드에 보여 줄 내용(없으면 output) */
  display?: string;
  /** 카드 제목 옆 한 줄 요약 */
  summary?: string;
  /** 적용된 파일 변경(되돌리기용) */
  change?: FileChange;
}

/** none: 확인 없음, edit: 모드에 따라, exec: 허용한 명령이 아니면 확인, outside: 항상 확인 */
export type Permission = 'none' | 'edit' | 'exec' | 'outside';

export interface Prepared {
  verb: string;
  target: string;
  /** 카드에서 클릭하면 열 파일 */
  file?: string;
  permission: Permission;
  /** 명령 "항상 허용"에 쓰는 접두어 */
  alwaysKey?: string;
  diff?: DiffLine[];
  stat?: string;
  change?: FileChange;
  todos?: Todo[];
  run: () => Promise<ToolOutcome>;
}

export interface ToolSpec {
  name: string;
  kind: 'read' | 'edit' | 'exec' | 'meta';
  description: string;
  parameters: Record<string, unknown>;
  prepare: (args: Record<string, unknown>, env: ToolEnv) => Promise<Prepared>;
}

export const EXCLUDE = '**/{node_modules,.git,out,dist,build,.venv,venv,__pycache__,.next,target}/**';
const MAX_FILE_BYTES = 2 * 1024 * 1024;

// ───────────────────────── 경로 ─────────────────────────

/** 심볼릭 링크로 작업 폴더를 벗어나는 경로를 걸러내기 위해, 존재하는 가장 깊은 상위 경로까지 실제 경로로 푼다. */
function realish(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export interface Resolved {
  abs: string;
  /** 작업 폴더 안이면 상대 경로, 밖이면 절대 경로 */
  rel: string;
  inside: boolean;
}

export function resolvePath(roots: string[], value: unknown, fallback?: string): Resolved {
  let raw = typeof value === 'string' ? value.trim() : '';
  if (!raw && fallback !== undefined) raw = fallback;
  if (!raw) throw new ToolError('path 인자가 필요합니다.');
  raw = raw.replace(/^@/, '');
  if (raw === '~' || raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(1));
  const root = roots[0];
  if (!root && !path.isAbsolute(raw)) {
    throw new ToolError('열린 작업 폴더가 없습니다. VS Code에서 폴더를 열거나 절대 경로를 사용하세요.');
  }
  const abs = path.resolve(root ?? path.sep, raw);
  const real = realish(abs);
  const home = roots.find((r) => within(realish(r), real));
  return { abs, rel: home ? path.relative(home, abs) || '.' : abs, inside: Boolean(home) };
}

function requireInside(target: Resolved): void {
  if (!target.inside) throw new ToolError('작업 폴더 밖의 파일은 수정할 수 없습니다.');
}

/**
 * 고치면 사용자 확인 없이 코드가 실행될 수 있는 파일(git 훅·설정, VS Code 작업·설정).
 * "편집 자동 적용" 모드에서도 매번 확인받는다.
 */
function editPermission(target: Resolved): Permission {
  return /(^|[\\/])\.(git|vscode)([\\/]|$)/.test(target.rel) ? 'outside' : 'edit';
}

// ───────────────────────── 파일 입출력 ─────────────────────────

function openDocument(abs: string): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.scheme === 'file' && d.uri.fsPath === abs);
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fs.promises.stat(abs);
    return true;
  } catch {
    return false;
  }
}

/** 없는 경로를 찾을 때, 실제로 있는 가장 가까운 상위 폴더의 내용을 알려 준다. */
async function nearby(abs: string): Promise<string> {
  let dir = path.dirname(abs);
  for (let i = 0; i < 6; i++) {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const names = entries
        .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
        .map((e) => (e.isDirectory() ? e.name + '/' : e.name))
        .sort();
      const shown = names.slice(0, 40).join(', ') + (names.length > 40 ? ` 외 ${names.length - 40}개` : '');
      return `\n실제로 있는 가장 가까운 폴더 ${dir}의 내용: ${shown || '(비어 있음)'}`;
    } catch {
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return '';
}

/** 편집기에 열려 있으면 저장 전 내용까지 포함해 읽는다. */
export async function readText(abs: string): Promise<string> {
  const open = openDocument(abs);
  if (open) return open.getText();
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    throw new ToolError(`파일이 없습니다: ${abs}${await nearby(abs)}`);
  }
  if (stat.isDirectory()) throw new ToolError('디렉터리입니다. list_dir을 사용하세요.');
  if (stat.size > MAX_FILE_BYTES) throw new ToolError('파일이 2MB보다 큽니다. grep으로 필요한 부분을 찾으세요.');
  const buffer = await fs.promises.readFile(abs);
  if (buffer.subarray(0, 8000).includes(0)) throw new ToolError('바이너리 파일은 읽을 수 없습니다.');
  return buffer.toString('utf8');
}

/** 편집기에 열려 있으면 편집기를 통해 바꾸고 저장해서, 화면과 디스크가 어긋나지 않게 한다. */
export async function writeText(abs: string, text: string): Promise<void> {
  const open = openDocument(abs);
  if (open) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(open.uri, new vscode.Range(open.positionAt(0), open.positionAt(open.getText().length)), text);
    if (!(await vscode.workspace.applyEdit(edit))) throw new ToolError('편집기에 변경을 적용하지 못했습니다.');
    await open.save();
    return;
  }
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, text, 'utf8');
}

async function currentText(abs: string): Promise<string | null> {
  return (await exists(abs)) || openDocument(abs) ? readText(abs) : null;
}

/** 승인된 변경을 적용한다. 확인을 기다리는 사이 파일이 바뀌었으면 거부한다. */
async function applyChange(change: FileChange): Promise<void> {
  if ((await currentText(change.path)) !== change.before) {
    throw new ToolError('확인을 기다리는 동안 파일이 바뀌었습니다. read_file로 다시 읽고 시도하세요.');
  }
  await writeText(change.path, change.after);
}

/** 되돌리기: 적용 직후 상태 그대로일 때만 조용히 되돌리고, 아니면 false를 돌려준다. */
export async function revertChange(change: FileChange, force = false): Promise<boolean> {
  if (!force && (await currentText(change.path)) !== change.after) return false;
  if (change.before === null) {
    await vscode.workspace.fs.delete(vscode.Uri.file(change.path), { useTrash: false });
  } else {
    await writeText(change.path, change.before);
  }
  return true;
}

// ───────────────────────── 문자열 편집 ─────────────────────────

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count++;
  return count;
}

function indentOf(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

/**
 * 정확히 일치하지 않을 때의 보조 매칭: 줄 앞뒤 공백 차이와 read_file의 줄 번호 접두어를 무시한다.
 * 한 곳만 일치할 때에만 적용하고, 새 텍스트의 들여쓰기를 파일에 맞춘다.
 */
export function looseReplace(text: string, oldString: string, newString: string): string | undefined {
  const candidates = [oldString];
  if (/^\s*\d+\t/.test(oldString)) candidates.push(oldString.replace(/^\s*\d+\t/gm, ''));
  const lines = text.split('\n');
  for (const candidate of candidates) {
    const want = candidate.split('\n');
    while (want.length && !want[0].trim()) want.shift();
    while (want.length && !want[want.length - 1].trim()) want.pop();
    if (!want.length) continue;
    const trimmed = want.map((l) => l.trim());
    const hits: number[] = [];
    for (let i = 0; i + trimmed.length <= lines.length; i++) {
      let same = true;
      for (let j = 0; j < trimmed.length; j++) {
        if (lines[i + j].trim() !== trimmed[j]) {
          same = false;
          break;
        }
      }
      if (same) hits.push(i);
    }
    if (hits.length !== 1) continue;
    const at = hits[0];
    const fileIndent = indentOf(lines[at]);
    const givenIndent = indentOf(want[0]);
    let replacement = newString.split('\n');
    if (fileIndent !== givenIndent) {
      if (fileIndent.endsWith(givenIndent)) {
        const extra = fileIndent.slice(0, fileIndent.length - givenIndent.length);
        replacement = replacement.map((l) => (l.trim() ? extra + l : l));
      } else if (givenIndent.endsWith(fileIndent)) {
        const surplus = givenIndent.slice(0, givenIndent.length - fileIndent.length);
        replacement = replacement.map((l) => (l.startsWith(surplus) ? l.slice(surplus.length) : l));
      }
    }
    return [...lines.slice(0, at), ...replacement, ...lines.slice(at + trimmed.length)].join('\n');
  }
  return undefined;
}

/** 편집 결과를 모델에게 되돌려 줄 때 쓰는 diff 텍스트. 모델이 자기 편집의 실제 결과를 보고 잘못을 알아챌 수 있게 한다. */
function unified(lines: DiffLine[], max = 60): string {
  const shown = lines.slice(0, max).map((l) => (l.t === '@' ? l.s : l.t + l.s));
  if (lines.length > max) shown.push('…');
  return shown.join('\n');
}

// ───────────────────────── 명령 실행 ─────────────────────────

const COMPOUND = /[;&|`<>\n]|\$\(/;
const WITH_SUBCOMMAND = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'go', 'pip', 'pip3', 'docker', 'make', 'dotnet', 'gradle', 'mvn', 'uv', 'poetry'
]);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bash', 'sh', 'zsh', 'deno', 'bun', 'ruby', 'perl', 'php']);
const NEVER_ALWAYS = new Set([
  'rm', 'sudo', 'su', 'dd', 'mkfs', 'chmod', 'chown', 'mv', 'curl', 'wget', 'kill', 'pkill', 'shutdown', 'reboot', 'eval', 'exec', 'xargs', 'ssh', 'scp'
]);

/**
 * "항상 허용"에 쓸 명령 접두어. 여러 명령을 잇거나 리디렉션하는 명령, 위험한 명령,
 * 스크립트 없이 인터프리터만 부르는 명령에는 접두어를 만들지 않아 매번 확인받게 한다.
 */
export function commandKey(command: string): string | undefined {
  const text = command.trim();
  if (!text || COMPOUND.test(text)) return undefined;
  const parts = text.split(/\s+/);
  const head = parts[0];
  if (NEVER_ALWAYS.has(head) || head.includes('=')) return undefined;
  const second = parts[1] && !parts[1].startsWith('-') ? parts[1] : undefined;
  if (INTERPRETERS.has(head)) return second ? `${head} ${second}` : undefined;
  if (WITH_SUBCOMMAND.has(head)) return second ? `${head} ${second}` : undefined;
  return head;
}

function clip(text: string, head: number, tail: number): string {
  if (text.length <= head + tail) return text;
  return `${text.slice(0, head)}\n… (${text.length - head - tail}자 생략) …\n${text.slice(-tail)}`;
}

interface ProcessResult {
  output: string;
  code: number | null;
  timedOut: boolean;
}

function runProcess(
  file: string,
  args: string[] | undefined,
  options: { cwd: string; shell?: boolean | string; timeoutMs: number; signal: AbortSignal; onOutput?: (chunk: string) => void }
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(file, args ?? [], {
      cwd: options.cwd,
      shell: options.shell ?? false,
      detached: group,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' }
    });
    let output = '';
    let timedOut = false;
    let settled = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* 이미 종료됨 */
      }
    };
    const stop = () => {
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 2000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    const onAbort = () => stop();
    options.signal.addEventListener('abort', onAbort, { once: true });
    const collect = (data: Buffer) => {
      const chunk = data.toString('utf8');
      output += chunk;
      if (output.length > 200_000) output = clip(output, 20_000, 100_000);
      options.onOutput?.(chunk);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve({ output, code, timedOut });
    };
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code));
  });
}

function shellPath(): boolean | string {
  if (process.platform === 'win32') return true;
  return fs.existsSync('/bin/bash') ? '/bin/bash' : true;
}

let ripgrep: string | null | undefined;
function findRipgrep(): string | null {
  if (ripgrep !== undefined) return ripgrep;
  const name = process.platform === 'win32' ? 'rg.exe' : 'rg';
  // VS Code 버전에 따라 ripgrep 위치가 다르다.
  const candidates: string[] = [];
  for (const modules of ['node_modules.asar.unpacked', 'node_modules']) {
    candidates.push(
      path.join(vscode.env.appRoot, modules, '@vscode', 'ripgrep-universal', 'bin', `${process.platform}-${process.arch}`, name),
      path.join(vscode.env.appRoot, modules, '@vscode', 'ripgrep', 'bin', name)
    );
  }
  ripgrep = candidates.find((c) => fs.existsSync(c)) ?? null;
  return ripgrep;
}

// ───────────────────────── 도구 정의 ─────────────────────────

const text = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value));
const integer = (value: unknown, fallback: number): number => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const readFile: ToolSpec = {
  name: 'read_file',
  kind: 'read',
  description:
    'Read a text file. Returns lines prefixed with their line number and a tab. Reads up to 400 lines per call; use offset/limit to page through longer files.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root' },
      offset: { type: 'integer', description: 'First line to read, 1-based (default 1)' },
      limit: { type: 'integer', description: 'Number of lines to read (default 400, max 2000)' }
    },
    required: ['path']
  },
  async prepare(args, env) {
    const target = resolvePath(env.roots, args.path);
    const offset = integer(args.offset, 1);
    const limit = Math.min(integer(args.limit, 400), 2000);
    return {
      verb: '읽기',
      target: target.rel + (offset > 1 ? `:${offset}~` : ''),
      file: target.abs,
      permission: target.inside ? 'none' : 'outside',
      async run() {
        const content = await readText(target.abs);
        if (!content) return { output: '(빈 파일)', summary: '빈 파일' };
        const lines = content.replace(/\r\n/g, '\n').split('\n');
        if (offset > lines.length) throw new ToolError(`파일은 ${lines.length}줄입니다. offset을 줄이세요.`);
        let out = '';
        let last = offset - 1;
        for (let i = offset - 1; i < Math.min(lines.length, offset - 1 + limit); i++) {
          const line = `${i + 1}\t${lines[i].length > 1000 ? lines[i].slice(0, 1000) + '…' : lines[i]}\n`;
          if (out.length + line.length > Math.min(40_000, env.maxOutputChars)) break;
          out += line;
          last = i + 1;
        }
        const partial = last < lines.length || offset > 1;
        if (last >= lines.length) env.known.add(target.abs);
        if (partial) {
          out += `\n(전체 ${lines.length}줄 중 ${offset}–${last}줄.${last < lines.length ? ` 이어서 읽으려면 offset=${last + 1}` : ''})`;
        }
        return { output: out, summary: partial ? `${offset}–${last}줄 / ${lines.length}줄` : `${lines.length}줄` };
      }
    };
  }
};

const listDir: ToolSpec = {
  name: 'list_dir',
  kind: 'read',
  description: 'List the entries of a directory. Directories end with "/".',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Directory path relative to the workspace root (default ".")' } }
  },
  async prepare(args, env) {
    const target = resolvePath(env.roots, args.path, '.');
    return {
      verb: '목록',
      target: target.rel,
      permission: target.inside ? 'none' : 'outside',
      async run() {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(target.abs, { withFileTypes: true });
        } catch (error) {
          const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
          throw new ToolError(
            missing ? `폴더가 없습니다: ${target.rel}${await nearby(target.abs)}` : `디렉터리를 읽을 수 없습니다: ${target.rel}`
          );
        }
        const names = entries
          .map((e) => (e.isDirectory() ? e.name + '/' : e.name))
          .sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b));
        const shown = names.slice(0, 300);
        const more = names.length > shown.length ? `\n… 외 ${names.length - shown.length}개` : '';
        return { output: (shown.join('\n') || '(비어 있음)') + more, summary: `${names.length}개` };
      }
    };
  }
};

const glob: ToolSpec = {
  name: 'glob',
  kind: 'read',
  description: 'Find files in the workspace by glob pattern, e.g. "**/*.ts" or "src/**/*.test.js". Ignores node_modules and .git.',
  parameters: {
    type: 'object',
    properties: { pattern: { type: 'string', description: 'Glob pattern relative to the workspace root' } },
    required: ['pattern']
  },
  async prepare(args, env) {
    let pattern = text(args.pattern).trim();
    if (!pattern) throw new ToolError('pattern 인자가 필요합니다.');
    const root = env.roots[0];
    if (!root) throw new ToolError('열린 작업 폴더가 없습니다.');
    if (!pattern.includes('/') && !pattern.startsWith('**')) pattern = '**/' + pattern;
    return {
      verb: '파일 찾기',
      target: pattern,
      permission: 'none',
      async run() {
        const found = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(root), pattern), EXCLUDE, 400);
        const paths = found.map((u) => path.relative(root, u.fsPath)).sort();
        const shown = paths.slice(0, 200);
        const more = paths.length > shown.length ? `\n… 외 ${paths.length - shown.length}개 이상. 패턴을 좁히세요.` : '';
        return { output: (shown.join('\n') || '일치하는 파일이 없습니다.') + more, summary: `${paths.length}개` };
      }
    };
  }
};

const grep: ToolSpec = {
  name: 'grep',
  kind: 'read',
  description:
    'Search file contents with a regular expression. Returns matching lines as path:line:text. Respects .gitignore. Use the glob argument to limit file types.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for' },
      path: { type: 'string', description: 'File or directory to search in (default: workspace root)' },
      glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts"' },
      ignore_case: { type: 'boolean', description: 'Case-insensitive search' }
    },
    required: ['pattern']
  },
  async prepare(args, env) {
    const pattern = text(args.pattern);
    if (!pattern) throw new ToolError('pattern 인자가 필요합니다.');
    const target = resolvePath(env.roots, args.path, '.');
    const include = text(args.glob).trim();
    return {
      verb: '검색',
      target: pattern + (target.rel !== '.' ? ` — ${target.rel}` : '') + (include ? ` (${include})` : ''),
      permission: target.inside ? 'none' : 'outside',
      async run() {
        const lines = await search(pattern, target, include, Boolean(args.ignore_case), env);
        if (!lines.length) return { output: '일치하는 내용이 없습니다.', summary: '0건' };
        const shown = lines.slice(0, 120);
        let out = '';
        for (const line of shown) {
          if (out.length + line.length > 14_000) break;
          out += line + '\n';
        }
        if (lines.length > shown.length) out += `… 결과가 더 있습니다. 패턴이나 경로를 좁히세요.`;
        return { output: out, summary: `${lines.length}${lines.length > shown.length ? '+' : ''}건` };
      }
    };
  }
};

async function search(pattern: string, target: Resolved, include: string, ignoreCase: boolean, env: ToolEnv): Promise<string[]> {
  const cwd = env.roots[0] ?? path.dirname(target.abs);
  const rg = findRipgrep();
  if (rg) {
    const args = ['--line-number', '--no-heading', '--color', 'never', '--max-columns', '300', '--max-columns-preview', '--max-count', '40'];
    args.push(ignoreCase ? '-i' : '-S', '--glob', '!.git');
    if (include) args.push('--glob', include);
    args.push('-e', pattern, '--', target.inside ? target.rel : target.abs);
    const result = await runProcess(rg, args, { cwd, timeoutMs: 30_000, signal: env.signal });
    if (result.code === 0 || result.code === 1) return result.output.split('\n').filter(Boolean).slice(0, 400);
    throw new ToolError(`검색 실패: ${result.output.trim().slice(0, 400) || '알 수 없는 오류'}`);
  }

  // ripgrep 이 없을 때의 대체 구현
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, ignoreCase ? 'i' : '');
  } catch (error) {
    throw new ToolError(`정규식이 올바르지 않습니다: ${(error as Error).message}`);
  }
  let files: string[];
  const stat = await fs.promises.stat(target.abs).catch(() => undefined);
  if (!stat) throw new ToolError(`경로가 없습니다: ${target.rel}`);
  if (stat.isFile()) {
    files = [target.abs];
  } else {
    const base = new vscode.RelativePattern(vscode.Uri.file(target.abs), include ? (include.includes('/') ? include : '**/' + include) : '**/*');
    files = (await vscode.workspace.findFiles(base, EXCLUDE, 3000)).map((u) => u.fsPath);
  }
  const matches: string[] = [];
  for (const file of files) {
    if (env.signal.aborted || matches.length >= 400) break;
    const info = await fs.promises.stat(file).catch(() => undefined);
    if (!info || info.size > 512 * 1024) continue;
    const buffer = await fs.promises.readFile(file).catch(() => undefined);
    if (!buffer || buffer.subarray(0, 8000).includes(0)) continue;
    const relative = path.relative(cwd, file);
    let perFile = 0;
    buffer
      .toString('utf8')
      .split('\n')
      .forEach((line, index) => {
        if (perFile < 40 && regex.test(line)) {
          perFile++;
          matches.push(`${relative}:${index + 1}:${line.length > 300 ? line.slice(0, 300) + '…' : line}`);
        }
      });
  }
  return matches;
}

const writeFile: ToolSpec = {
  name: 'write_file',
  kind: 'edit',
  description:
    'Create a new file or overwrite an existing file with the given content. Use edit_file for partial changes to existing files. The content must be the complete file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root' },
      content: { type: 'string', description: 'Complete new content of the file' }
    },
    required: ['path', 'content']
  },
  async prepare(args, env) {
    const target = resolvePath(env.roots, args.path);
    requireInside(target);
    if (typeof args.content !== 'string') throw new ToolError('content 인자(문자열)가 필요합니다.');
    const before = await currentText(target.abs);
    if (before !== null && before.trim() && !env.known.has(target.abs)) {
      throw new ToolError('이미 있는 파일입니다. 일부만 바꾸려면 edit_file을 쓰고, 통째로 다시 쓰려면 먼저 read_file로 끝까지 읽으세요.');
    }
    const eol = before?.includes('\r\n') ? '\r\n' : '\n';
    const after = args.content.replace(/\r\n/g, '\n').replace(/\n/g, eol);
    if (before === after) throw new ToolError('파일 내용이 이미 같습니다.');
    const preview = before === null ? additionPreview(after) : lineDiff(before.replace(/\r\n/g, '\n'), after.replace(/\r\n/g, '\n'));
    const change: FileChange = { path: target.abs, before, after };
    return {
      verb: before === null ? '새 파일' : '덮어쓰기',
      target: target.rel,
      file: target.abs,
      permission: editPermission(target),
      diff: preview.lines,
      stat: `+${preview.added} −${preview.removed}`,
      change,
      async run() {
        await applyChange(change);
        env.known.add(target.abs);
        return {
          output:
            before === null
              ? `${target.rel} 파일을 만들었습니다 (${preview.added}줄).`
              : `${target.rel} 파일을 덮어썼습니다 (+${preview.added} −${preview.removed}). 적용된 변경:\n${unified(preview.lines)}`,
          display: '',
          change
        };
      }
    };
  }
};

const editFile: ToolSpec = {
  name: 'edit_file',
  kind: 'edit',
  description:
    'Replace an exact string in a file. old_string must match the file text exactly (without the line-number prefixes shown by read_file) and must be unique in the file unless replace_all is true. Include a few surrounding lines to make it unique. Read the file first.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root' },
      old_string: { type: 'string', description: 'Exact text to replace' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' }
    },
    required: ['path', 'old_string', 'new_string']
  },
  async prepare(args, env) {
    const target = resolvePath(env.roots, args.path);
    requireInside(target);
    if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
      throw new ToolError('old_string과 new_string 인자(문자열)가 필요합니다.');
    }
    const before = await readText(target.abs);
    const eol = before.includes('\r\n') ? '\r\n' : '\n';
    const source = before.replace(/\r\n/g, '\n');
    const oldString = args.old_string.replace(/\r\n/g, '\n');
    const newString = args.new_string.replace(/\r\n/g, '\n');
    if (!oldString) throw new ToolError('old_string이 비어 있습니다. 새 파일은 write_file로 만드세요.');
    if (oldString === newString) throw new ToolError('old_string과 new_string이 같습니다.');

    let updated: string;
    const count = countOccurrences(source, oldString);
    if (count === 0) {
      const loose = looseReplace(source, oldString, newString);
      if (loose === undefined) {
        throw new ToolError('old_string을 파일에서 찾지 못했습니다. read_file로 현재 내용을 확인하고, 줄 번호 없이 정확히 복사하세요.');
      }
      updated = loose;
    } else if (count > 1 && !args.replace_all) {
      throw new ToolError(
        `old_string이 ${count}곳에서 발견되었습니다. 주변 줄을 더 포함해 한 곳만 가리키게 하거나 replace_all을 true로 하세요.`
      );
    } else {
      updated = args.replace_all ? source.split(oldString).join(newString) : source.replace(oldString, () => newString);
    }
    const preview = lineDiff(source, updated);
    const change: FileChange = { path: target.abs, before, after: eol === '\n' ? updated : updated.replace(/\n/g, eol) };
    return {
      verb: '편집',
      target: target.rel,
      file: target.abs,
      permission: editPermission(target),
      diff: preview.lines,
      stat: `+${preview.added} −${preview.removed}`,
      change,
      async run() {
        await applyChange(change);
        return { output: `${target.rel} 파일을 수정했습니다 (+${preview.added} −${preview.removed}). 적용된 변경:\n${unified(preview.lines)}`, display: '', change };
      }
    };
  }
};

const runCommand: ToolSpec = {
  name: 'run_command',
  kind: 'exec',
  description:
    'Run a shell command in the workspace root and return its combined stdout/stderr and exit code. Non-interactive, with a timeout. Do not start servers, watchers or other long-running processes.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run' },
      timeout_sec: { type: 'integer', description: 'Timeout in seconds (max 600)' }
    },
    required: ['command']
  },
  async prepare(args, env) {
    const command = text(args.command).trim();
    if (!command) throw new ToolError('command 인자가 필요합니다.');
    const cwd = env.roots[0];
    if (!cwd) throw new ToolError('열린 작업 폴더가 없어 명령을 실행할 수 없습니다.');
    const timeout = Math.min(integer(args.timeout_sec, env.timeoutSec), 600);
    return {
      verb: '실행',
      target: command,
      permission: 'exec',
      alwaysKey: commandKey(command),
      async run() {
        const result = await runProcess(command, undefined, {
          cwd,
          shell: shellPath(),
          timeoutMs: timeout * 1000,
          signal: env.signal,
          onOutput: env.onOutput
        });
        const body = result.output.trim();
        const status = result.timedOut ? `제한 시간 ${timeout}초를 넘겨 중단했습니다.` : `종료 코드 ${result.code ?? '없음(신호로 종료)'}`;
        return {
          output: `${clip(body, 5000, 12_000) || '(출력 없음)'}\n\n[${status}]`,
          display: clip(body, 3000, 6000),
          summary: result.timedOut ? '시간 초과' : `종료 코드 ${result.code ?? '?'}`
        };
      }
    };
  }
};

const diagnostics: ToolSpec = {
  name: 'diagnostics',
  kind: 'read',
  description:
    'Get the errors and warnings VS Code currently reports (compiler, linter) for a file, or for the whole workspace when no path is given. Useful to check your edits.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'File path relative to the workspace root (optional)' } }
  },
  async prepare(args, env) {
    const target = text(args.path).trim() ? resolvePath(env.roots, args.path) : undefined;
    return {
      verb: '진단',
      target: target?.rel ?? '작업 폴더 전체',
      permission: 'none',
      async run() {
        const root = env.roots[0];
        const rows: string[] = [];
        const entries = target
          ? [[vscode.Uri.file(target.abs), vscode.languages.getDiagnostics(vscode.Uri.file(target.abs))] as const]
          : vscode.languages.getDiagnostics();
        for (const [uri, list] of entries) {
          if (uri.scheme !== 'file') continue;
          if (!target && !env.roots.some((r) => within(r, uri.fsPath))) continue;
          for (const d of list) {
            if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
            const level = d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning';
            const file = root ? path.relative(root, uri.fsPath) : uri.fsPath;
            rows.push(`${file}:${d.range.start.line + 1}:${d.range.start.character + 1} [${level}] ${d.message}${d.source ? ` (${d.source})` : ''}`);
          }
        }
        if (!rows.length) return { output: '오류나 경고가 없습니다.', summary: '0건' };
        const shown = rows.slice(0, 100);
        return {
          output: shown.join('\n') + (rows.length > shown.length ? `\n… 외 ${rows.length - shown.length}건` : ''),
          summary: `${rows.length}건`
        };
      }
    };
  }
};

const todoWrite: ToolSpec = {
  name: 'todo_write',
  kind: 'meta',
  description:
    'Create or update the task list shown to the user for multi-step work. Send the full list every time. Keep exactly one task in_progress while working and mark tasks completed as soon as they are done.',
  parameters: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'What needs to be done' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
          },
          required: ['content', 'status']
        }
      }
    },
    required: ['todos']
  },
  async prepare(args) {
    let list: unknown = args.todos;
    if (typeof list === 'string') {
      try {
        list = JSON.parse(list);
      } catch {
        /* 아래에서 오류 처리 */
      }
    }
    if (!Array.isArray(list)) throw new ToolError('todos 인자(배열)가 필요합니다.');
    const todos: Todo[] = list
      .filter((t) => t && typeof t === 'object' && text((t as any).content).trim())
      .map((t) => {
        const status = text((t as any).status);
        return {
          content: text((t as any).content).trim(),
          status: status === 'completed' || status === 'in_progress' ? status : 'pending'
        } as Todo;
      });
    const done = todos.filter((t) => t.status === 'completed').length;
    return {
      verb: '할 일',
      target: `${done}/${todos.length} 완료`,
      permission: 'none',
      todos,
      async run() {
        return { output: '할 일 목록을 갱신했습니다.', display: '' };
      }
    };
  }
};

// ───────────────────────── 프로젝트 메모리 ─────────────────────────

/** 작업 폴더 안에서 모델이 쓰는 기억 파일. 세션을 시작할 때 시스템 프롬프트에 들어간다. */
export const MEMORY_FILE = '.ollama-side/memory.md';
export const MEMORY_LIMIT = 6000;
const MEMORY_HEADER =
  '# Ollama Side 프로젝트 메모리\n\n' +
  'Ollama Side가 이 프로젝트에서 작업하며 알게 된 사실입니다. 새 대화를 시작할 때 모델에게 전달됩니다. 직접 고치거나 지워도 됩니다.\n\n';

export async function loadMemory(root: string | undefined): Promise<string | undefined> {
  if (!root) return undefined;
  const abs = path.join(root, MEMORY_FILE);
  try {
    const content = (await currentText(abs))?.trim();
    if (!content) return undefined;
    return content.length > MEMORY_LIMIT * 1.5 ? content.slice(0, MEMORY_LIMIT * 1.5) + '\n… (잘림)' : content;
  } catch {
    return undefined;
  }
}

/** 메모리에 줄을 더한다(이미 있는 줄은 건너뜀). 상한을 넘으면 ToolError. 더한 줄 수를 돌려준다. */
export async function appendMemory(root: string, value: string): Promise<{ added: number; size: number }> {
  const abs = path.join(root, MEMORY_FILE);
  const before = (await currentText(abs)) ?? '';
  const lines = [
    ...new Set(
      value
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => (/^([-*#]|\d+\.)\s/.test(l) ? l : `- ${l}`))
    )
  ].filter((l) => !before.includes(l));
  const size = (b: string) => (b.startsWith(MEMORY_HEADER) ? b.length - MEMORY_HEADER.length : b.length);
  if (!lines.length) return { added: 0, size: size(before) };
  const after = (before.trim() ? before.trimEnd() + '\n' : MEMORY_HEADER) + lines.join('\n') + '\n';
  if (size(after) > MEMORY_LIMIT) {
    throw new ToolError(`메모리가 상한(${MEMORY_LIMIT}자)을 넘습니다. replace로 겹치거나 오래된 항목을 줄이거나 합친 뒤 다시 저장하세요.`);
  }
  await writeText(abs, after);
  return { added: lines.length, size: size(after) };
}

const memory: ToolSpec = {
  name: 'memory',
  kind: 'meta',
  description:
    `Save durable facts about this project to ${MEMORY_FILE}, which is given to you at the start of every future conversation. ` +
    'Save what would save time next session: where the code lives, how to build/test/run, architecture, conventions, and pitfalls you hit (for example a folder that does not exist). ' +
    'One short line per fact. Do not save task progress, guesses, secrets, or anything already in memory. ' +
    'action "add" appends text; "replace" swaps old_text for text (empty text deletes it). Use replace to fix wrong or outdated entries.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'replace'] },
      text: { type: 'string', description: 'Fact(s) to add, one per line; or the replacement text' },
      old_text: { type: 'string', description: 'For replace: the exact existing text to change' }
    },
    required: ['action']
  },
  async prepare(args, env) {
    const root = env.roots[0];
    if (!root) throw new ToolError('열린 작업 폴더가 없어 메모리를 저장할 수 없습니다.');
    const abs = path.join(root, MEMORY_FILE);
    const action = text(args.action) || 'add';
    const value = text(args.text).trim();
    const old = text(args.old_text).trim();
    if (action === 'add' && !value) throw new ToolError('저장할 text가 필요합니다.');
    if (action === 'replace' && !old) throw new ToolError('replace에는 old_text가 필요합니다.');
    if (action !== 'add' && action !== 'replace') throw new ToolError('action은 add 또는 replace입니다.');
    return {
      verb: '기억',
      target: MEMORY_FILE,
      permission: 'none',
      async run() {
        if (action === 'add') {
          const { added, size } = await appendMemory(root, value);
          if (!added) return { output: '이미 메모리에 있는 내용입니다.', summary: '이미 있음' };
          return { output: `${MEMORY_FILE}에 저장했습니다(${size}/${MEMORY_LIMIT}자). 다음 대화부터 시작할 때 전달됩니다.`, summary: '추가' };
        }
        const before = (await currentText(abs)) ?? '';
        const count = before.split(old).length - 1;
        if (count === 0) throw new ToolError('old_text를 메모리에서 찾지 못했습니다. 메모리 내용을 그대로 복사하세요.');
        if (count > 1) throw new ToolError(`old_text가 ${count}곳에 있습니다. 더 길게 지정하세요.`);
        const after = before.replace(old, value).replace(/\n{3,}/g, '\n\n');
        const body = after.startsWith(MEMORY_HEADER) ? after.length - MEMORY_HEADER.length : after.length;
        if (body > MEMORY_LIMIT) {
          throw new ToolError(
            `메모리가 상한(${MEMORY_LIMIT}자)을 넘습니다. replace로 겹치거나 오래된 항목을 줄이거나 합친 뒤 다시 저장하세요.`
          );
        }
        await writeText(abs, after);
        return {
          output: `${MEMORY_FILE}에 저장했습니다(${body}/${MEMORY_LIMIT}자). 다음 대화부터 시작할 때 전달됩니다.`,
          summary: value ? '수정' : '삭제'
        };
      }
    };
  }
};

export const TOOLS: ToolSpec[] = [readFile, listDir, glob, grep, editFile, writeFile, runCommand, diagnostics, todoWrite, memory];

/** 권한 모드에 따라 모델에게 제공할 도구. 계획 모드에서는 읽기 도구만 준다. */
export function toolsFor(planOnly: boolean): ToolSpec[] {
  return planOnly ? TOOLS.filter((t) => t.kind === 'read' || t.kind === 'meta') : TOOLS;
}

export function toolSchemas(tools: ToolSpec[]): unknown[] {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}
