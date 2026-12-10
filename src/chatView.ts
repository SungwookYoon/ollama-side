/** 사이드바 채팅 뷰: 웹뷰와 에이전트 사이를 잇고 모델·모드·대화 기록·편집기 컨텍스트를 관리한다 */
import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Agent, AgentHost, AgentSettings, Decision, estimateTokens, newSession, Session } from './agent';
import { ModelInfo, Ollama } from './ollama';
import { Mode, MODE_LABEL, SLASH_COMMANDS } from './prompt';
import { SessionStore } from './sessions';
import { EXCLUDE, MEMORY_FILE, readText, resolvePath } from './tools';

const DIFF_SCHEME = 'ollama-side-diff';
const MODES: Mode[] = ['ask', 'acceptEdits', 'plan'];

interface ModelView {
  name: string;
  tools: boolean;
  thinking: boolean;
  detail: string;
  contextLength?: number;
}

function config() {
  const c = vscode.workspace.getConfiguration('ollamaSide');
  const mode = c.get<string>('permissionMode', 'ask');
  return {
    apiBase: (c.get<string>('apiBase') || 'http://127.0.0.1:11434').trim(),
    model: (c.get<string>('model') || 'qwen3.6:35b').trim(),
    contextLength: Math.max(4096, c.get<number>('contextLength', 32768)),
    batchSize: Math.min(2048, Math.max(32, c.get<number>('batchSize', 512))),
    modelOptions: c.get<Record<string, unknown>>('modelOptions', {}) ?? {},
    autoMemory: c.get<boolean>('autoMemory', true),
    thinking: c.get<boolean>('thinking', true),
    mode: (MODES.includes(mode as Mode) ? mode : 'ask') as Mode,
    maxTurns: Math.max(1, c.get<number>('maxTurns', 40)),
    timeoutSec: Math.min(600, Math.max(5, c.get<number>('commandTimeout', 120))),
    keepAlive: c.get<string>('keepAlive', '10m')
  };
}

function sameModel(a: string, b: string): boolean {
  const full = (name: string) => (name.includes(':') ? name : name + ':latest');
  return full(a) === full(b);
}

export class ChatView implements vscode.WebviewViewProvider, AgentHost {
  static readonly viewType = 'ollamaSide.chat';

  private view?: vscode.WebviewView;
  private ready = false;
  private queue: (() => void)[] = [];
  private readonly ollama = new Ollama(() => config().apiBase);
  private readonly store: SessionStore;
  private agent: Agent;
  private models: ModelView[] = [];
  private model = '';
  private connectionError = '';
  private mode: Mode;
  private thinking: boolean;
  private active?: AbortController;
  private running: Promise<void> = Promise.resolve();
  private pulling?: AbortController;
  private readonly waiting = new Map<string, (decision: Decision) => void>();
  private fileCache?: { at: number; files: string[] };
  private saveTimer?: NodeJS.Timeout;

  /** 프로젝트 메모리 파일을 연다. 없으면 안내한다. */
  async openMemory(): Promise<void> {
    const root = this.roots()[0];
    if (!root) return void vscode.window.showInformationMessage('열린 작업 폴더가 없습니다.');
    const abs = path.join(root, MEMORY_FILE);
    if (!fs.existsSync(abs)) {
      return void vscode.window.showInformationMessage(
        `아직 저장된 프로젝트 메모리가 없습니다. 모델이 작업하며 알게 된 사실을 ${MEMORY_FILE}에 저장하면 다음 대화부터 사용합니다.`
      );
    }
    await vscode.window.showTextDocument(vscode.Uri.file(abs), { preview: false });
  }

  openSettings(): void {
    void vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${this.context.extension.id}`);
  }

  constructor(private readonly context: vscode.ExtensionContext) {
    this.store = new SessionStore(context.workspaceState);
    const saved = context.workspaceState.get<string>('ollamaSide.mode');
    this.mode = MODES.includes(saved as Mode) ? (saved as Mode) : config().mode;
    this.thinking = context.workspaceState.get<boolean>('ollamaSide.thinking') ?? config().thinking;
    this.agent = this.createAgent(this.store.current() ?? newSession());

    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
        provideTextDocumentContent: (uri) => {
          const [, id, side] = uri.path.split('/');
          const change = this.agent.changes.get(id) ?? this.agent.previews.get(id);
          if (!change) return '';
          return side === 'before' ? change.before ?? '' : change.after;
        }
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.postContext()),
      vscode.window.onDidChangeTextEditorSelection(() => this.postContext()),
      vscode.workspace.onDidChangeConfiguration(async (event) => {
        if (!event.affectsConfiguration('ollamaSide')) return;
        if (event.affectsConfiguration('ollamaSide.model')) await context.globalState.update('ollamaSide.model', undefined);
        await this.refreshModels();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.post({ type: 'trusted', trusted: true })),
      { dispose: () => this.active?.abort() }
    );
  }

  // ───────────────────────── AgentHost ─────────────────────────

  post(message: Record<string, unknown>): void {
    void this.view?.webview.postMessage(message);
  }

  askPermission(id: string, signal: AbortSignal): Promise<Decision> {
    return new Promise<Decision>((resolve, reject) => {
      const onAbort = () => {
        this.waiting.delete(id);
        reject(new Error('중지했습니다.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.set(id, (decision) => {
        signal.removeEventListener('abort', onAbort);
        this.waiting.delete(id);
        resolve(decision);
      });
      if (!this.view?.visible) {
        void vscode.window.showInformationMessage('Ollama Side가 확인을 기다리고 있습니다.', '열기').then((pick) => {
          if (pick) void this.reveal();
        });
      }
    });
  }

  setMode(mode: Mode): void {
    if (!MODES.includes(mode)) return;
    this.mode = mode;
    void this.context.workspaceState.update('ollamaSide.mode', mode);
    this.post({ type: 'mode', mode });
  }

  persist(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.store.save(this.agent.session), 300);
  }

  // ───────────────────────── 상태 ─────────────────────────

  private roots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  }

  private contextLimit(): number {
    const info = this.models.find((m) => m.name === this.model);
    return Math.min(config().contextLength, info?.contextLength ?? Number.MAX_SAFE_INTEGER);
  }

  private settings(): AgentSettings {
    const c = config();
    const info = this.models.find((m) => m.name === this.model);
    return {
      model: this.model,
      caps: { tools: info?.tools ?? true, thinking: info?.thinking ?? false },
      contextLimit: this.contextLimit(),
      modelMaxContext: info?.contextLength,
      batch: c.batchSize,
      modelOptions: c.modelOptions,
      autoMemory: c.autoMemory,
      think: this.thinking,
      mode: this.mode,
      restricted: !vscode.workspace.isTrusted,
      maxTurns: c.maxTurns,
      timeoutSec: c.timeoutSec,
      keepAlive: c.keepAlive,
      roots: this.roots()
    };
  }

  private createAgent(session: Session): Agent {
    return new Agent(this.ollama, this, () => this.settings(), session);
  }

  private postInit(): void {
    const s = this.agent.session;
    this.post({
      type: 'init',
      items: s.items,
      todos: s.todos,
      mode: this.mode,
      modes: MODES.map((id) => ({ id, label: MODE_LABEL[id] })),
      thinking: this.thinking,
      busy: Boolean(this.active),
      usage: { used: s.usage, limit: this.contextLimit() },
      commands: SLASH_COMMANDS.map(({ name, hint, kind }) => ({ name, hint, kind })),
      trusted: vscode.workspace.isTrusted,
      hasFolder: this.roots().length > 0
    });
    this.postModels();
    this.postContext();
  }

  private postModels(): void {
    const wanted = config().model;
    this.post({
      type: 'models',
      models: this.models,
      model: this.model,
      wanted,
      missing: !this.connectionError && !this.models.some((m) => sameModel(m.name, wanted)),
      error: this.connectionError,
      limit: this.contextLimit()
    });
  }

  async refreshModels(): Promise<void> {
    let list: ModelInfo[] = [];
    try {
      list = await this.ollama.models();
      this.connectionError = '';
    } catch (error) {
      this.connectionError = error instanceof Error ? error.message : String(error);
    }
    // 구버전 Ollama는 목록에 capabilities가 없다: 모델별로 조회한다.
    await Promise.all(
      list
        .filter((m) => !m.capabilities)
        .map(async (m) => {
          try {
            const extra = await this.ollama.describe(m.name);
            m.capabilities = extra.capabilities;
            m.contextLength ??= extra.contextLength;
          } catch {
            /* 알 수 없으면 도구 지원으로 가정하고 요청 시 오류로 확인한다 */
          }
        })
    );
    this.models = list
      .filter((m) => !m.capabilities || m.capabilities.includes('completion'))
      .map((m) => ({
        name: m.name,
        tools: m.capabilities ? m.capabilities.includes('tools') : true,
        thinking: m.capabilities ? m.capabilities.includes('thinking') : false,
        detail: [m.parameterSize, m.size ? `${(m.size / 1e9).toFixed(1)}GB` : ''].filter(Boolean).join(' · '),
        contextLength: m.contextLength
      }))
      .sort((a, b) => Number(b.tools) - Number(a.tools) || a.name.localeCompare(b.name));

    const installed = (name?: string) => (name ? this.models.find((m) => sameModel(m.name, name))?.name : undefined);
    this.model =
      installed(this.context.globalState.get<string>('ollamaSide.model')) ??
      installed(config().model) ??
      this.fallbackModel() ??
      '';
    this.postModels();
    this.post({ type: 'usage', used: this.agent.session.usage, limit: this.contextLimit() });
  }

  /** 기본 모델이 없을 때: 도구 호출을 지원하는 모델, 그중에서도 코딩용·생각 지원 모델을 먼저 고른다. */
  private fallbackModel(): string | undefined {
    const score = (m: ModelView) => (m.tools ? 4 : 0) + (/qwen|coder|code|devstral|deepseek/i.test(m.name) ? 2 : 0) + (m.thinking ? 1 : 0);
    return [...this.models].sort((a, b) => score(b) - score(a))[0]?.name;
  }

  private async chooseModel(name: string): Promise<void> {
    if (!this.models.some((m) => m.name === name)) return;
    this.model = name;
    await this.context.globalState.update('ollamaSide.model', name);
    this.postModels();
  }

  // ───────────────────────── 편집기 컨텍스트 ─────────────────────────

  private relative(file: string): string {
    const root = this.roots().find((r) => !path.relative(r, file).startsWith('..'));
    return root ? path.relative(root, file) : file;
  }

  private editor(): vscode.TextEditor | undefined {
    const editor = vscode.window.activeTextEditor;
    return editor && ['file', 'untitled', 'vscode-remote'].includes(editor.document.uri.scheme) ? editor : undefined;
  }

  private postContext(): void {
    const editor = this.editor();
    if (!editor) return this.post({ type: 'context', label: '' });
    const s = editor.selection;
    const name = path.basename(editor.document.fileName);
    const lines = s.isEmpty ? '' : s.start.line === s.end.line ? ` · L${s.start.line + 1}` : ` · L${s.start.line + 1}–${s.end.line + 1}`;
    this.post({ type: 'context', label: name + lines, selection: !s.isEmpty });
  }

  /** 편집기에서 보고 있는 파일·선택 영역과 @로 언급한 파일을 모델에게 보낼 첨부로 만든다. */
  private async buildContext(prompt: string, includeEditor: boolean, budget: number): Promise<{ text: string; chips: string[] }> {
    const blocks: string[] = [];
    const chips: string[] = [];
    let left = budget;
    const attach = (header: string, body: string, footer: string): boolean => {
      const cost = estimateTokens(body);
      if (cost > left) return false;
      left -= cost;
      blocks.push(`${header}\n${body}\n${footer}`);
      return true;
    };
    const canRead = this.settings().caps.tools;

    const editor = includeEditor ? this.editor() : undefined;
    if (editor) {
      const doc = editor.document;
      const rel = doc.isUntitled ? doc.fileName : this.relative(doc.fileName);
      const s = editor.selection;
      if (!s.isEmpty) {
        const range = `${s.start.line + 1}-${s.end.line + 1}`;
        const ok = attach(`<editor_selection path="${rel}" lines="${range}" language="${doc.languageId}">`, doc.getText(s), '</editor_selection>');
        if (!ok) blocks.push(`<editor_selection path="${rel}" lines="${range}">(선택 영역이 너무 커서 첨부하지 못했습니다. read_file로 필요한 부분을 읽으세요.)</editor_selection>`);
        chips.push(`${path.basename(doc.fileName)} L${s.start.line + 1}–${s.end.line + 1}`);
      } else if (doc.isUntitled || !canRead) {
        if (attach(`<editor_file path="${rel}" language="${doc.languageId}">`, doc.getText(), '</editor_file>')) chips.push(path.basename(doc.fileName));
      } else {
        blocks.push(`<editor_context>The user has ${rel} (${doc.lineCount} lines) open in the editor. Read it with read_file if it is relevant to the request.</editor_context>`);
        chips.push(path.basename(doc.fileName));
      }
    }

    const roots = this.roots();
    const seen = new Set<string>();
    for (const match of prompt.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
      const parsed = /^(.*?)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(match[1])!;
      let stat: fs.Stats | undefined;
      let target;
      for (const candidate of [parsed[1], parsed[1].replace(/[.,;:!?)\]]+$/, '')]) {
        try {
          target = resolvePath(roots, candidate);
          stat = await fs.promises.stat(target.abs);
          break;
        } catch {
          stat = undefined;
        }
      }
      if (!stat || !target || !target.inside || seen.has(target.abs + match[1])) continue;
      seen.add(target.abs + match[1]);
      if (stat.isDirectory()) {
        const entries = (await fs.promises.readdir(target.abs, { withFileTypes: true })).map((e) => (e.isDirectory() ? e.name + '/' : e.name)).sort();
        attach(`<directory path="${target.rel}">`, entries.slice(0, 200).join('\n'), '</directory>');
        chips.push(target.rel + '/');
        continue;
      }
      try {
        let content = (await readText(target.abs)).replace(/\r\n/g, '\n');
        let range = '';
        if (parsed[2]) {
          const from = Math.max(1, Number(parsed[2]));
          const to = Math.max(from, Number(parsed[3] ?? parsed[2]));
          content = content.split('\n').slice(from - 1, to).join('\n');
          range = ` lines="${from}-${to}"`;
        }
        if (!attach(`<file path="${target.rel}"${range}>`, content, '</file>')) {
          blocks.push(`<file path="${target.rel}"${range}>(파일이 커서 첨부하지 못했습니다. read_file이나 grep으로 필요한 부분을 읽으세요.)</file>`);
        }
        chips.push(target.rel + (parsed[2] ? `#L${parsed[2]}${parsed[3] ? '-' + parsed[3] : ''}` : ''));
      } catch {
        /* 읽을 수 없는 파일(바이너리 등)은 건너뛴다 */
      }
    }
    return { text: blocks.join('\n\n'), chips };
  }

  private async findFiles(query: string): Promise<string[]> {
    const root = this.roots()[0];
    if (!root) return [];
    if (!this.fileCache || Date.now() - this.fileCache.at > 20_000) {
      const found = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(root), '**/*'), EXCLUDE, 8000);
      this.fileCache = { at: Date.now(), files: found.map((u) => path.relative(root, u.fsPath)).sort() };
    }
    const files = this.fileCache.files;
    const q = query.toLowerCase();
    if (!q) {
      const open = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .map((t) => (t.input instanceof vscode.TabInputText && t.input.uri.scheme === 'file' ? path.relative(root, t.input.uri.fsPath) : ''))
        .filter((p) => p && !p.startsWith('..'));
      return [...new Set([...open, ...files])].slice(0, 12);
    }
    const scored: { file: string; score: number }[] = [];
    for (const file of files) {
      const lower = file.toLowerCase();
      const base = path.basename(lower);
      let score = -1;
      if (base.startsWith(q)) score = 0;
      else if (base.includes(q)) score = 1;
      else if (lower.includes(q)) score = 2;
      else if (subsequence(q, lower)) score = 3;
      if (score >= 0) scored.push({ file, score });
    }
    return scored
      .sort((a, b) => a.score - b.score || a.file.length - b.file.length)
      .slice(0, 12)
      .map((s) => s.file);
  }

  // ───────────────────────── 요청 ─────────────────────────

  async submit(text: string, includeEditor: boolean): Promise<void> {
    const display = text.trim();
    if (!display || this.active) return;

    let prompt = display;
    const slash = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(display);
    const command = slash && SLASH_COMMANDS.find((c) => c.name === slash[1]);
    if (command) {
      if (command.kind === 'action') return this.runAction(command.name);
      prompt = command.template!.replace('{input}', slash![2] ?? '').trim();
    }
    if (!this.model) {
      this.post({ type: 'notice', level: 'error', text: this.connectionError || '사용할 수 있는 모델이 없습니다. 모델을 설치한 뒤 새로고침하세요.' });
      this.post({ type: 'insert', text: display }); // 보내지 못한 입력을 입력창에 되돌린다
      return;
    }

    const controller = new AbortController();
    this.active = controller;
    this.post({ type: 'busy', busy: true, label: '응답 대기 중…' });
    this.running = (async () => {
      try {
        const attached = await this.buildContext(prompt, includeEditor, Math.floor(this.contextLimit() * 0.4));
        await this.agent.run({ display, prompt: attached.text ? `${prompt}\n\n${attached.text}` : prompt, chips: attached.chips }, controller.signal);
      } catch (error) {
        this.post({ type: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
      } finally {
        this.active = undefined;
        this.fileCache = undefined;
        this.post({ type: 'busy', busy: false });
      }
    })();
    await this.running;
  }

  private async runAction(name: string): Promise<void> {
    switch (name) {
      case 'new':
        return this.newChat();
      case 'history':
        return this.showHistory();
      case 'memory':
        return this.openMemory();
      case 'model':
        return this.selectModel();
      case 'settings':
        return this.openSettings();
      case 'compact': {
        if (this.active || !this.model) return;
        const controller = new AbortController();
        this.active = controller;
        this.post({ type: 'busy', busy: true, label: '대화 요약 중…' });
        this.running = (async () => {
          try {
            await this.agent.compact(controller.signal, true);
          } catch (error) {
            if (!controller.signal.aborted) this.post({ type: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
          } finally {
            this.active = undefined;
            this.post({ type: 'busy', busy: false });
          }
        })();
        return this.running;
      }
    }
  }

  stop(): void {
    this.active?.abort();
  }

  private async settle(): Promise<void> {
    if (this.active) {
      this.active.abort();
      await this.running;
    }
    clearTimeout(this.saveTimer);
    await this.store.save(this.agent.session);
  }

  async newChat(): Promise<void> {
    await this.settle();
    this.agent = this.createAgent(newSession());
    await this.store.setCurrent(undefined);
    this.postInit();
    await this.reveal();
  }

  async showHistory(): Promise<void> {
    type Pick = vscode.QuickPickItem & { id: string };
    const remove: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: '이 대화 삭제' };
    const picker = vscode.window.createQuickPick<Pick>();
    const fill = () => {
      picker.items = this.store.list().map((m) => ({
        id: m.id,
        label: m.title,
        description: (m.id === this.agent.session.id ? '현재 대화 · ' : '') + ago(m.updated),
        buttons: [remove]
      }));
    };
    picker.title = 'Ollama Side: 이전 대화';
    picker.placeholder = this.store.list().length ? '이어서 할 대화를 고르세요' : '저장된 대화가 없습니다';
    fill();
    picker.onDidTriggerItemButton(async (event) => {
      await this.store.remove(event.item.id);
      if (event.item.id === this.agent.session.id) {
        await this.settle();
        await this.store.remove(event.item.id);
        this.agent = this.createAgent(newSession());
        this.postInit();
      }
      fill();
    });
    picker.onDidAccept(async () => {
      const pick = picker.selectedItems[0];
      picker.hide();
      if (!pick || pick.id === this.agent.session.id) return;
      await this.settle();
      const session = this.store.load(pick.id);
      if (!session) return;
      this.agent = this.createAgent(session);
      await this.store.setCurrent(session.id);
      this.postInit();
      await this.reveal();
    });
    picker.onDidHide(() => picker.dispose());
    picker.show();
  }

  async selectModel(): Promise<void> {
    await this.refreshModels();
    if (!this.models.length) {
      void vscode.window.showWarningMessage(this.connectionError || '설치된 Ollama 모델이 없습니다. 예: ollama pull ' + config().model);
      return;
    }
    const pick = await vscode.window.showQuickPick(
      this.models.map((m) => ({
        label: m.name,
        description: [m.name === this.model ? '사용 중' : '', m.detail].filter(Boolean).join(' · '),
        detail: m.tools ? (m.thinking ? '도구 호출 · 생각 지원' : '도구 호출 지원') : '대화 전용(파일 편집·명령 실행 불가)'
      })),
      { title: 'Ollama Side: 모델 선택', matchOnDescription: true }
    );
    if (pick) await this.chooseModel(pick.label);
  }

  private async pull(): Promise<void> {
    if (this.pulling) return;
    const name = config().model;
    const controller = new AbortController();
    this.pulling = controller;
    try {
      this.post({ type: 'pull', status: '준비 중…' });
      await this.ollama.pull(name, controller.signal, (status, percent) => this.post({ type: 'pull', status, percent }));
      this.post({ type: 'pull', done: true });
      await this.refreshModels();
    } catch (error) {
      this.post({ type: 'pull', done: true });
      if (!controller.signal.aborted) this.post({ type: 'notice', level: 'error', text: `모델을 받지 못했습니다: ${error instanceof Error ? error.message : error}` });
    } finally {
      this.pulling = undefined;
    }
  }

  // ───────────────────────── 편집기 명령 ─────────────────────────

  reveal(): Thenable<unknown> {
    return vscode.commands.executeCommand(`${ChatView.viewType}.focus`);
  }

  private whenReady(action: () => void): void {
    if (this.ready && this.view) action();
    else this.queue.push(action);
  }

  async addSelection(): Promise<void> {
    const editor = this.editor();
    if (!editor || editor.document.isUntitled) return;
    const s = editor.selection;
    const rel = this.relative(editor.document.fileName);
    const mention = s.isEmpty ? `@${rel} ` : `@${rel}#L${s.start.line + 1}-${s.end.line + 1} `;
    await this.reveal();
    this.whenReady(() => this.post({ type: 'insert', text: mention }));
  }

  async quick(command: 'explain' | 'fix' | 'polish'): Promise<void> {
    const text = { explain: '/explain 선택한 부분', fix: '/fix 선택한 코드에서 문제를 찾아 줘', polish: '/polish 선택한 부분' }[command];
    await this.reveal();
    this.whenReady(() => void this.submit(text, true));
  }

  // ───────────────────────── 웹뷰 ─────────────────────────

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const web = view.webview;
    web.options = { enableScripts: true, localResourceRoots: [media] };
    const asset = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    web.html = fs
      .readFileSync(path.join(this.context.extensionPath, 'media', 'chat.html'), 'utf8')
      .replaceAll('__SOURCE__', web.cspSource)
      .replace('__CSS__', asset('chat.css'))
      .replace('__JS__', asset('chat.js'));

    const listener = web.onDidReceiveMessage((m) => {
      this.onMessage(m).catch((error) => {
        this.post({ type: 'notice', level: 'error', text: error instanceof Error ? error.message : String(error) });
      });
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible && !this.active) void this.refreshModels();
    });
    view.onDidDispose(() => {
      listener.dispose();
      visibility.dispose();
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
        this.active?.abort();
      }
    });
  }

  private async onMessage(m: any): Promise<void> {
    switch (m?.type) {
      case 'ready':
        this.ready = true;
        this.postInit();
        await this.refreshModels();
        for (const action of this.queue.splice(0)) action();
        break;
      case 'send':
        await this.submit(String(m.text ?? ''), Boolean(m.context));
        break;
      case 'stop':
        this.stop();
        break;
      case 'permission':
        if (['allow', 'always', 'deny'].includes(m.decision)) this.waiting.get(String(m.id))?.(m.decision);
        break;
      case 'mode':
        this.setMode(m.mode);
        break;
      case 'model':
        await this.chooseModel(String(m.model));
        break;
      case 'thinking':
        this.thinking = Boolean(m.on);
        await this.context.workspaceState.update('ollamaSide.thinking', this.thinking);
        break;
      case 'refresh':
        await this.refreshModels();
        break;
      case 'new':
        await this.newChat();
        break;
      case 'history':
        await this.showHistory();
        break;
      case 'settings':
        await this.runAction('settings');
        break;
      case 'files':
        this.post({ type: 'files', token: m.token, files: await this.findFiles(String(m.query ?? '')) });
        break;
      case 'open':
        await this.open(String(m.file ?? ''), Number(m.line) || undefined);
        break;
      case 'link':
        await this.link(String(m.href ?? ''));
        break;
      case 'diff':
        await this.showDiff(String(m.id));
        break;
      case 'revert': {
        if (this.active) return void this.post({ type: 'notice', level: 'error', text: '작업이 끝난 뒤에 되돌릴 수 있습니다.' });
        const problem = await this.agent.revert(String(m.id), async (file) => {
          const pick = await vscode.window.showWarningMessage(
            `${path.basename(file)} 파일이 이 변경 뒤에 다시 바뀌었습니다. 그래도 이 변경 전 내용으로 되돌릴까요? 이후의 변경은 사라집니다.`,
            { modal: true },
            '되돌리기'
          );
          return pick === '되돌리기';
        });
        if (problem) this.post({ type: 'notice', level: 'error', text: problem });
        break;
      }
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'insertCode': {
        const editor = this.editor();
        if (!editor) return void this.post({ type: 'notice', level: 'error', text: '코드를 넣을 편집기를 먼저 열어 주세요.' });
        await editor.edit((builder) => builder.replace(editor.selection, String(m.text ?? '')));
        break;
      }
      case 'pull':
        await this.pull();
        break;
      case 'cancelPull':
        this.pulling?.abort();
        break;
      case 'trust':
        await vscode.commands.executeCommand('workbench.trust.manage');
        break;
    }
  }

  private async open(file: string, line?: number): Promise<void> {
    if (!file) return;
    const target = resolvePath(this.roots(), file);
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(target.abs), { preview: true });
    if (line) {
      const position = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }
  }

  /** 답변 안의 링크: 웹 주소는 브라우저로, 그 밖은 작업 폴더의 파일(경로:줄)로 연다. */
  private async link(href: string): Promise<void> {
    if (/^https?:\/\//i.test(href)) return void vscode.env.openExternal(vscode.Uri.parse(href));
    const match = /^(.*?)(?::(\d+))?(?::\d+)?$/.exec(href.replace(/^file:\/\//, ''));
    if (!match) return;
    try {
      const target = resolvePath(this.roots(), match[1]);
      if (target.inside && fs.existsSync(target.abs)) await this.open(target.abs, Number(match[2]) || undefined);
    } catch {
      /* 파일이 아니면 무시 */
    }
  }

  private async showDiff(id: string): Promise<void> {
    const change = this.agent.changes.get(id) ?? this.agent.previews.get(id);
    if (!change) {
      this.post({ type: 'notice', level: 'error', text: '이 변경의 비교 정보는 창을 다시 열면서 사라졌습니다.' });
      return;
    }
    const name = path.basename(change.path);
    const uri = (side: string) => vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${id}/${side}/${name}` });
    const pending = this.agent.previews.has(id);
    await vscode.commands.executeCommand('vscode.diff', uri('before'), uri('after'), `${name} · ${pending ? '수정 제안' : '적용한 변경'}`, { preview: true });
  }
}

function subsequence(needle: string, hay: string): boolean {
  let at = 0;
  for (const ch of needle) {
    at = hay.indexOf(ch, at);
    if (at === -1) return false;
    at++;
  }
  return true;
}

function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}시간 전`;
  return `${Math.floor(minutes / (60 * 24))}일 전`;
}
