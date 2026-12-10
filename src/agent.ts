/** 에이전트 루프: 모델 호출 → 도구 실행(권한 확인) → 결과 전달을 답이 나올 때까지 반복한다 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChatMessage, ChatRequest, ChatResult, ContextOverflowError, Ollama, OllamaError, ToolCall } from './ollama';
import { INSTRUCTION_FILES, MEMORY_PROMPT, Mode, SUMMARY_PROMPT, systemPrompt } from './prompt';
import { DiffLine } from './diff';
import { appendMemory, FileChange, loadMemory, MEMORY_FILE, Prepared, revertChange, Todo, ToolEnv, ToolError, TOOLS, toolSchemas, toolsFor } from './tools';

export type Decision = 'allow' | 'always' | 'deny';

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  chips?: string[];
}
export interface AssistantItem {
  kind: 'assistant';
  id: string;
  text: string;
  thinking?: string;
  thinkingSec?: number;
}
export interface ToolItem {
  kind: 'tool';
  id: string;
  name: string;
  verb: string;
  target: string;
  file?: string;
  diff?: DiffLine[];
  stat?: string;
  status: 'pending' | 'running' | 'done' | 'error' | 'denied';
  summary?: string;
  output?: string;
  /** 확인 카드의 "항상 허용" 버튼 문구 */
  always?: string;
  canRevert?: boolean;
  reverted?: boolean;
}
export interface NoticeItem {
  kind: 'notice';
  id: string;
  text: string;
  level: 'info' | 'error';
}
export type Item = UserItem | AssistantItem | ToolItem | NoticeItem;

export interface Session {
  id: string;
  title: string;
  created: number;
  updated: number;
  /** 모델에게 보내는 대화 기록 */
  messages: ChatMessage[];
  /** 화면에 보여 주는 기록 */
  items: Item[];
  todos: Todo[];
  /** 마지막 요청이 쓴 토큰 수 */
  usage: number;
}

export interface AgentSettings {
  model: string;
  caps: { tools: boolean; thinking: boolean };
  contextLimit: number;
  /** 모델이 지원하는 최대 컨텍스트(알 때만) */
  modelMaxContext?: number;
  /** Ollama options에 그대로 더할 값(temperature 등) */
  modelOptions?: Record<string, unknown>;
  /** 도구를 많이 쓴 작업이 끝나면 프로젝트 메모리에 남길 사실을 모델에게 물어 저장한다 */
  autoMemory?: boolean;
  /** Ollama num_batch */
  batch: number;
  think: boolean;
  mode: Mode;
  /** 신뢰하지 않는 작업 폴더: 읽기 도구만 허용 */
  restricted: boolean;
  maxTurns: number;
  timeoutSec: number;
  keepAlive: string;
  roots: string[];
}

export interface AgentHost {
  post(message: Record<string, unknown>): void;
  askPermission(id: string, signal: AbortSignal): Promise<Decision>;
  setMode(mode: Mode): void;
  persist(): void;
}

let counter = 0;
export function uid(): string {
  return `${Date.now().toString(36)}-${(counter++).toString(36)}`;
}

export function newSession(): Session {
  const now = Date.now();
  return { id: uid(), title: '', created: now, updated: now, messages: [], items: [], todos: [], usage: 0 };
}

/** 한글·한자·가나는 글자당 약 1토큰, 그 밖(코드 포함)은 2.8자당 1토큰으로 어림한다. 실제 값으로 보정해서 쓴다. */
export function estimateTokens(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 0x1100 && c <= 0x11ff) || (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) {
      wide++;
    }
  }
  return Math.ceil(wide * 1.1 + (text.length - wide) / 2.8);
}

function messageTokens(message: ChatMessage): number {
  return 6 + estimateTokens(message.content) + (message.tool_calls ? estimateTokens(JSON.stringify(message.tool_calls)) : 0);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max}자 생략)` : text;
}

/** 앞뒤를 남기고 가운데를 줄인다. */
function middleClip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n… (${text.length - max}자 생략) …\n${text.slice(-tail)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function titleOf(text: string): string {
  const line = text.trim().split('\n')[0].trim();
  return line.length > 48 ? line.slice(0, 48) + '…' : line;
}

class Abort extends Error {}

export class Agent {
  /** 적용된 변경(되돌리기·비교용) */
  readonly changes = new Map<string, FileChange>();
  /** 확인을 기다리는 변경(비교용) */
  readonly previews = new Map<string, FileChange>();
  private readonly allowedCommands = new Set<string>();
  private readonly known = new Set<string>();
  private warnedShrink = false;
  private warnedSmall = false;
  /** 세션을 시작할 때 읽은 프로젝트 메모리. 세션 중에는 바꾸지 않는다(프롬프트 앞부분이 바뀌면 처음부터 다시 계산한다). */
  private memory: { loaded: boolean; text?: string } = { loaded: false };
  private prunedTotal = 0;
  /** 요청해 보니 지원하지 않는 것으로 확인된 "모델|기능" */
  private readonly unsupported = new Set<string>();
  /** 다음 요청 앞에 붙여 모델에게 알릴 내용 */
  private notes: string[] = [];
  /** 토큰 어림값 보정 계수(실제/어림) */
  private ratio = 1;

  constructor(
    private readonly ollama: Ollama,
    private readonly host: AgentHost,
    private readonly settings: () => AgentSettings,
    readonly session: Session
  ) {}

  // ───────────────────────── 요청 처리 ─────────────────────────

  /** display는 화면에 보일 입력, prompt는 모델에게 보낼 내용(슬래시 명령 전개·첨부 포함)이다. */
  async run(input: { display: string; prompt: string; chips: string[] }, signal: AbortSignal): Promise<void> {
    const s = this.session;
    const item: UserItem = { kind: 'user', id: uid(), text: input.display, chips: input.chips.length ? input.chips : undefined };
    s.items.push(item);
    this.host.post({ type: 'item', item });
    if (!s.title) s.title = titleOf(input.display);
    const notes = this.notes.length ? `[알림]\n${this.notes.join('\n')}\n\n` : '';
    this.notes = [];
    s.messages.push({ role: 'user', content: notes + input.prompt });
    try {
      await this.loop(signal);
    } catch (error) {
      if (signal.aborted) this.notice('중지했습니다.');
      else this.notice(messageOf(error), 'error');
    } finally {
      s.updated = Date.now();
      this.host.persist();
    }
  }

  private async loop(signal: AbortSignal): Promise<void> {
    const s = this.session;
    const maxTurns = this.settings().maxTurns;
    let lastFailure = '';
    let failures = 0;
    let overflowRetries = 0;
    let toolCalls = 0;

    for (let turn = 0; turn < maxTurns; turn++) {
      const cfg = this.settings();
      const readOnly = cfg.restricted || cfg.mode === 'plan';
      const tools = cfg.caps.tools && !this.unsupported.has(`${cfg.model}|tools`) ? toolsFor(readOnly) : [];
      const schemas = toolSchemas(tools);
      const system = systemPrompt({
        roots: cfg.roots,
        mode: cfg.mode,
        hasTools: tools.length > 0,
        readOnly,
        instructions: cfg.restricted ? undefined : await loadInstructions(cfg.roots),
        memory: cfg.restricted ? undefined : await this.projectMemory(cfg),
        memoryFile: MEMORY_FILE
      });
      const overhead = estimateTokens(system) + estimateTokens(JSON.stringify(schemas));
      await this.fit(cfg, overhead, signal);

      const item: AssistantItem = { kind: 'assistant', id: uid(), text: '' };
      this.host.post({ type: 'item', item, streaming: true });
      this.host.post({ type: 'busy', busy: true, label: turn ? '작업 중…' : '응답 대기 중…' });
      const estimated = overhead + s.messages.reduce((sum, m) => sum + messageTokens(m), 0);
      let thinkStart = 0;
      let thinkEnd = 0;
      let result: ChatResult;
      try {
        result = await this.chat(cfg, {
          model: cfg.model,
          messages: [{ role: 'system', content: system }, ...s.messages],
          tools: schemas,
          think: cfg.caps.thinking ? cfg.think : undefined,
          options: { ...cfg.modelOptions, num_ctx: cfg.contextLimit, num_batch: cfg.batch },
          keepAlive: cfg.keepAlive,
          signal,
          onThinking: (chunk) => {
            thinkStart ||= Date.now();
            item.thinking = (item.thinking ?? '') + chunk;
            this.host.post({ type: 'think', id: item.id, text: chunk });
          },
          onContent: (chunk) => {
            if (thinkStart && !thinkEnd) thinkEnd = Date.now();
            item.text += chunk;
            this.host.post({ type: 'delta', id: item.id, text: chunk });
          }
        });
      } catch (error) {
        if (error instanceof ContextOverflowError && !item.text.trim() && overflowRetries < 2) {
          // 추정보다 프롬프트가 컸다. 서버가 센 토큰 수로 보정하고 줄인 뒤 다시 보낸다.
          overflowRetries++;
          this.host.post({ type: 'remove', id: item.id });
          if (error.tokens) this.ratio = Math.min(3, Math.max(this.ratio, (error.tokens / Math.max(1, estimated)) * 1.05));
          else this.ratio = Math.min(3, this.ratio * 1.3);
          turn--;
          continue;
        }
        // 중지하거나 끊겼을 때 이미 받은 답은 남긴다.
        if (item.text.trim()) {
          s.messages.push({ role: 'assistant', content: item.text });
          this.finishAssistant(item, thinkStart, thinkEnd);
        } else {
          this.host.post({ type: 'remove', id: item.id });
        }
        throw error;
      }

      if (result.promptTokens) {
        // 한도를 넘긴 요청은 Ollama가 잘라서 처리하므로 그 토큰 수로는 보정하지 않는다.
        if (estimated * this.ratio < cfg.contextLimit * 0.95) {
          this.ratio = Math.min(3, Math.max(0.4, result.promptTokens / Math.max(1, estimated)));
        }
        s.usage = result.promptTokens + result.evalTokens;
        this.host.post({ type: 'usage', used: s.usage, limit: cfg.contextLimit });
      }
      item.text = result.content.trim();
      const message: ChatMessage = { role: 'assistant', content: result.content };
      if (result.toolCalls.length) message.tool_calls = result.toolCalls;
      s.messages.push(message);
      if (item.text || item.thinking) this.finishAssistant(item, thinkStart, thinkEnd);
      else this.host.post({ type: 'remove', id: item.id });

      if (!result.toolCalls.length) {
        if (result.doneReason !== 'length' && item.text && toolCalls >= 5) {
          await this.reflectMemory(cfg, { model: cfg.model, system, schemas }, signal);
        }
        if (result.doneReason === 'length') {
          this.notice('모델 출력 길이 한도에 도달해 답이 잘렸습니다. "계속"이라고 보내면 이어서 씁니다.');
        } else if (!item.text) {
          this.notice('모델이 빈 응답을 보냈습니다. 다시 시도하거나 다른 모델을 선택하세요.', 'error');
        }
        return;
      }

      toolCalls += result.toolCalls.length;
      let declined = false;
      for (let i = 0; i < result.toolCalls.length; i++) {
        const call = result.toolCalls[i];
        let output: string;
        if (declined) {
          output = 'Skipped because the user declined an earlier action.';
        } else {
          try {
            const done = await this.execute(call, signal);
            output = done.output;
            declined = done.declined;
            if (done.failed) {
              const key = call.function.name + JSON.stringify(call.function.arguments);
              failures = key === lastFailure ? failures + 1 : 1;
              lastFailure = key;
            } else {
              failures = 0;
              lastFailure = '';
            }
          } catch (error) {
            // 중지: 남은 도구 호출에도 결과를 채워 대화 기록의 짝을 맞춘다.
            for (const rest of result.toolCalls.slice(i)) s.messages.push(toolMessage(rest, 'Cancelled by the user.'));
            throw error;
          }
        }
        s.messages.push(toolMessage(call, output));
      }
      this.host.persist();
      if (declined) {
        this.notice('요청한 작업을 거절했습니다. 어떻게 진행할지 알려 주세요.');
        return;
      }
      if (failures >= 3) {
        this.notice('같은 도구 호출이 세 번 연속 실패해 멈췄습니다. 요청을 더 구체적으로 적거나 다른 모델을 선택해 보세요.', 'error');
        return;
      }
    }
    this.notice(`도구 호출이 ${maxTurns}회에 도달해 멈췄습니다. "계속"이라고 보내면 이어서 진행합니다.`);
  }

  /**
   * 모델 호출. 기능 정보를 알 수 없는 모델(구버전 Ollama)이 도구나 생각을 지원하지 않는다고 거절하면
   * 그 기능을 빼고 한 번 더 요청하고, 이후 요청에서도 빼도록 기억한다.
   */
  private async chat(cfg: AgentSettings, request: ChatRequest): Promise<ChatResult> {
    if (this.unsupported.has(`${cfg.model}|think`)) request.think = undefined;
    for (;;) {
      try {
        return await this.ollama.chat(request);
      } catch (error) {
        const reason = error instanceof OllamaError ? error.message : '';
        if (request.tools?.length && /does not support tools/i.test(reason)) {
          this.unsupported.add(`${cfg.model}|tools`);
          request.tools = undefined;
          this.notice(`${cfg.model} 모델은 도구 호출을 지원하지 않아 대화만 가능합니다. 파일을 읽거나 고치려면 다른 모델을 선택하세요.`);
        } else if (request.think !== undefined && /does not support thinking/i.test(reason)) {
          this.unsupported.add(`${cfg.model}|think`);
          request.think = undefined;
        } else {
          throw error;
        }
      }
    }
  }

  private finishAssistant(item: AssistantItem, thinkStart: number, thinkEnd: number): void {
    if (thinkStart) item.thinkingSec = Math.max(1, Math.round(((thinkEnd || Date.now()) - thinkStart) / 1000));
    if (item.thinking) item.thinking = clip(item.thinking.trim(), 20_000);
    this.session.items.push(item);
    this.host.post({ type: 'final', item });
  }

  private notice(text: string, level: 'info' | 'error' = 'info'): void {
    const item: NoticeItem = { kind: 'notice', id: uid(), text, level };
    this.session.items.push(item);
    this.host.post({ type: 'item', item });
  }

  // ───────────────────────── 도구 실행 ─────────────────────────

  private upsert(item: ToolItem): void {
    if (!this.session.items.includes(item)) this.session.items.push(item);
    this.host.post({ type: 'tool', item });
  }

  private async execute(call: ToolCall, signal: AbortSignal): Promise<{ output: string; declined: boolean; failed?: boolean }> {
    const cfg = this.settings();
    const name = call.function.name;
    const args = call.function.arguments ?? {};
    const item: ToolItem = { kind: 'tool', id: uid(), name, verb: name, target: brief(args), status: 'running' };
    const fail = (message: string) => {
      item.status = 'error';
      item.output = message;
      item.always = undefined;
      this.upsert(item);
      return { output: `Error: ${message}`, declined: false, failed: true };
    };

    const spec = TOOLS.find((t) => t.name === name);
    if (!spec) return fail(`알 수 없는 도구입니다: ${name}. 사용할 수 있는 도구: ${TOOLS.map((t) => t.name).join(', ')}`);
    if (spec.name === 'memory' && cfg.restricted) return fail('신뢰하지 않는 작업 폴더에서는 메모리를 저장할 수 없습니다.');
    if (spec.kind === 'edit' || spec.kind === 'exec') {
      if (cfg.mode === 'plan') return fail('계획 모드에서는 파일을 수정하거나 명령을 실행할 수 없습니다. 계획을 제시하고 멈추세요.');
      if (cfg.restricted) return fail('신뢰하지 않는 작업 폴더에서는 파일을 수정하거나 명령을 실행할 수 없습니다.');
    }

    const env: ToolEnv = {
      roots: cfg.roots,
      signal,
      timeoutSec: cfg.timeoutSec,
      onOutput: (chunk) => this.host.post({ type: 'toolOutput', id: item.id, chunk }),
      maxOutputChars: Math.max(1500, Math.floor(cfg.contextLimit * 0.2 * 2.6)),
      known: this.known
    };
    let prepared: Prepared;
    try {
      prepared = await spec.prepare(args, env);
    } catch (error) {
      return fail(messageOf(error));
    }

    if (prepared.todos) {
      // 할 일 목록은 카드 대신 입력창 위 패널에 보여 준다.
      this.session.todos = prepared.todos;
      this.host.post({ type: 'todos', todos: prepared.todos });
      return { output: 'Task list updated.', declined: false };
    }

    item.verb = prepared.verb;
    item.target = prepared.target;
    item.file = prepared.file;
    item.diff = prepared.diff;
    item.stat = prepared.stat;

    const need = prepared.permission;
    const automatic =
      need === 'none' ||
      (need === 'edit' && cfg.mode === 'acceptEdits') ||
      (need === 'exec' && prepared.alwaysKey !== undefined && this.allowedCommands.has(prepared.alwaysKey));
    if (prepared.change) this.previews.set(item.id, prepared.change);

    if (!automatic) {
      item.status = 'pending';
      item.always =
        need === 'edit' ? '이 대화에서 편집 모두 허용' : need === 'exec' && prepared.alwaysKey ? `'${prepared.alwaysKey}' 명령은 다시 묻지 않기` : undefined;
      this.upsert(item);
      this.host.post({ type: 'busy', busy: true, label: '확인을 기다리는 중…' });
      let decision: Decision;
      try {
        decision = await this.host.askPermission(item.id, signal);
      } catch (error) {
        item.status = 'denied';
        item.always = undefined;
        this.upsert(item);
        throw error;
      }
      item.always = undefined;
      if (decision === 'deny') {
        item.status = 'denied';
        this.previews.delete(item.id);
        this.upsert(item);
        return { output: 'The user declined this action. Stop and ask the user how they would like to proceed.', declined: true };
      }
      if (decision === 'always') {
        if (need === 'edit') this.host.setMode('acceptEdits');
        else if (prepared.alwaysKey) this.allowedCommands.add(prepared.alwaysKey);
      }
    }

    item.status = 'running';
    this.upsert(item);
    this.host.post({ type: 'busy', busy: true, label: need === 'exec' ? '명령 실행 중…' : '작업 중…' });
    try {
      const outcome = await prepared.run();
      if (signal.aborted) throw new Abort('중지했습니다.');
      item.status = 'done';
      item.summary = outcome.summary;
      item.output = name === 'read_file' ? '' : clip(outcome.display ?? outcome.output, 8000);
      this.previews.delete(item.id);
      if (outcome.change) {
        this.changes.set(item.id, outcome.change);
        item.canRevert = true;
      }
      this.upsert(item);
      return { output: middleClip(outcome.output, Math.floor(env.maxOutputChars * 1.2)), declined: false };
    } catch (error) {
      this.previews.delete(item.id);
      if (signal.aborted) {
        item.status = 'error';
        item.output = '중지했습니다.';
        this.upsert(item);
        throw error;
      }
      if (!(error instanceof ToolError)) console.error('[ollama-side]', name, error);
      return fail(messageOf(error));
    }
  }

  /** 도구가 적용한 파일 변경을 되돌린다. 오류 문구를 돌려주면 실패. */
  async revert(id: string, confirmOverwrite: (file: string) => Promise<boolean>): Promise<string | undefined> {
    const change = this.changes.get(id);
    const item = this.session.items.find((i): i is ToolItem => i.kind === 'tool' && i.id === id);
    if (!change || !item) return '이 변경은 더 이상 되돌릴 수 없습니다.';
    try {
      if (!(await revertChange(change))) {
        if (!(await confirmOverwrite(change.path))) return undefined;
        await revertChange(change, true);
      }
    } catch (error) {
      return `되돌리지 못했습니다: ${messageOf(error)}`;
    }
    this.changes.delete(id);
    item.canRevert = false;
    item.reverted = true;
    this.upsert(item);
    this.notes.push(`사용자가 ${item.target} 파일에 대한 변경(${item.verb})을 되돌렸습니다. 파일은 그 변경 전 상태입니다.`);
    this.host.persist();
    return undefined;
  }

  /**
   * 도구를 많이 쓴 작업이 끝나면, 다음 대화에 도움이 될 사실을 모델에게 한 번 더 물어 프로젝트 메모리에 저장한다.
   * 모델이 memory 도구를 스스로 잘 부르지 않기 때문이다. 같은 시스템 프롬프트·도구·대화 뒤에 질문만 덧붙여
   * Ollama의 프롬프트 캐시를 그대로 쓰므로 짧은 답 하나만큼만 든다. 이 질문과 답은 대화에 남기지 않는다.
   */
  private async reflectMemory(
    cfg: AgentSettings,
    prompt: { model: string; system: string; schemas: unknown[] },
    signal: AbortSignal
  ): Promise<void> {
    const root = cfg.roots[0];
    if (cfg.autoMemory === false || cfg.restricted || !root || signal.aborted) return;
    this.host.post({ type: 'busy', busy: true, label: '프로젝트 메모리 정리 중…' });
    try {
      const current = (await loadMemory(root)) ?? '(empty)';
      const result = await this.ollama.chat({
        model: prompt.model,
        messages: [
          { role: 'system', content: prompt.system },
          ...this.session.messages,
          { role: 'user', content: `${MEMORY_PROMPT}\n\n<current_memory>\n${current}\n</current_memory>` }
        ],
        tools: prompt.schemas,
        think: cfg.caps.thinking ? false : undefined,
        options: { ...cfg.modelOptions, num_ctx: cfg.contextLimit, num_batch: cfg.batch },
        keepAlive: cfg.keepAlive,
        signal
      });
      // 도구 목록을 같이 보내므로(캐시를 맞추려고) 모델이 memory 도구로 답하기도 한다. 그 내용도 받는다.
      const viaTool = result.toolCalls
        .filter((c) => c.function.name === 'memory' && (c.function.arguments?.action ?? 'add') === 'add')
        .map((c) => String(c.function.arguments?.text ?? ''))
        .join('\n');
      const raw = viaTool
        ? viaTool.split('\n').map((l) => l.trim()).filter(Boolean)
        : result.content.split('\n').map((l) => l.trim()).filter((l) => /^[-*]\s+\S/.test(l));
      const lines = raw
        .map((l) => '- ' + l.replace(/^[-*]\s+/, ''))
        .filter((l) => l.length >= 8 && l.length <= 240 && !/(password|passwd|secret|token|api[_ -]?key|비밀번호)/i.test(l))
        .slice(0, 8);
      if (!lines.length) return;
      const { added } = await appendMemory(root, lines.join('\n'));
      if (added) this.notice(`다음 대화를 위해 프로젝트 메모리(${MEMORY_FILE})에 ${added}개를 저장했습니다. /memory로 확인하고 고칠 수 있습니다.`);
    } catch (error) {
      if (error instanceof ToolError) this.notice(`프로젝트 메모리에 저장하지 못했습니다: ${error.message} /memory로 열어 정리해 주세요.`);
      // 그 밖의 실패(중지, 연결 끊김)는 작업 결과와 무관하므로 조용히 넘긴다.
    }
  }

  private async projectMemory(cfg: AgentSettings): Promise<string | undefined> {
    if (!this.memory.loaded) this.memory = { loaded: true, text: await loadMemory(cfg.roots[0]) };
    return this.memory.text;
  }

  // ───────────────────────── 컨텍스트 관리 ─────────────────────────

  private used(overhead: number): number {
    return (overhead + this.session.messages.reduce((sum, m) => sum + messageTokens(m), 0)) * this.ratio;
  }

  /**
   * 요청 전에 컨텍스트 한도를 넘지 않게 한다.
   * 1) 오래된 도구 출력부터 하나씩 지우되, 무엇을 지웠는지는 남긴다(모델 호출 없음).
   * 2) 그래도 넘치면 대화를 요약한다.
   * 3) 그래도 넘치면 가장 긴 메시지의 가운데를 줄인다.
   * 도구 출력을 한꺼번에 지우거나 곧바로 요약하면 같은 파일을 다시 읽고 요약을 되풀이하게 된다.
   */
  private async fit(cfg: AgentSettings, overhead: number, signal: AbortSignal): Promise<void> {
    const limit = cfg.contextLimit;
    if (this.used(overhead) < limit * 0.75) return;
    const messages = this.session.messages;
    // 마지막 도구 왕복(아직 모델이 보지 못한 결과)은 남긴다.
    let keepFrom = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        keepFrom = i;
        break;
      }
    }
    const labels = toolCallLabels(messages);
    let pruned = 0;
    // 지우면 그 뒤를 처음부터 다시 계산하므로(qwen3.6 같은 혼합 구조는 지운 곳이 어디든 전체를 다시 계산),
    // 조금씩 자주 지우지 않고 한 번에 절반 아래까지 지운다.
    for (let i = 0; i < keepFrom && this.used(overhead) > limit * 0.45; i++) {
      const m = messages[i];
      if (m.role !== 'tool' || m.content.length <= 600 || m.content.startsWith(PRUNED)) continue;
      m.content = `${PRUNED} output of ${labels.get(i) ?? m.tool_name ?? 'a tool call'} was removed to save context. Rely on the notes you wrote; re-read only the exact lines you still need.]`;
      pruned++;
    }
    if (pruned) this.prunedTotal += pruned;
    if (this.used(overhead) < limit * 0.85) {
      if (pruned) this.suggestLargerContext(cfg);
      return;
    }
    await this.compact(signal, false);

    // 요약으로도 맞지 않으면(큰 첨부나 도구 출력 하나가 한도를 넘는 경우) 가장 긴 메시지부터 줄인다.
    // 그대로 보내면 Ollama가 알리지 않고 프롬프트 앞부분을 잘라 버린다.
    let shrunk = false;
    for (let round = 0; round < 24 && this.used(overhead) > limit * 0.85; round++) {
      const list = this.session.messages;
      const longest = list.reduce((best, m) => (m.content.length > best.content.length ? m : best), list[0]);
      if (!longest || longest.content.length < 800) break;
      longest.content = middleClip(longest.content, Math.floor(longest.content.length * 0.6));
      shrunk = true;
    }
    if (shrunk && !this.warnedShrink) {
      this.warnedShrink = true;
      this.notice('내용이 컨텍스트 길이를 넘어 긴 첨부나 도구 출력의 가운데를 줄였습니다. 설정의 contextLength를 늘리면 더 많이 담을 수 있습니다.');
    }
  }

  /** 오래된 도구 출력을 여러 번 지워야 할 만큼 컨텍스트가 작으면 한 번 알린다. */
  private suggestLargerContext(cfg: AgentSettings): void {
    if (this.warnedSmall || this.prunedTotal < 6) return;
    const max = cfg.modelMaxContext;
    if (max && max <= cfg.contextLimit) return;
    this.warnedSmall = true;
    const hint = max ? ` 이 모델은 최대 ${max.toLocaleString()}까지 지원합니다(메모리를 더 씁니다).` : '';
    this.notice(
      `컨텍스트(${cfg.contextLimit.toLocaleString()})를 거의 다 써서 앞서 읽은 파일 내용을 지우며 진행하고 있습니다. 모델이 같은 파일을 다시 읽을 수 있습니다. ` +
        `설정 ollamaSide.contextLength를 늘리면 줄어듭니다.${hint}`
    );
  }

  /** 대화를 요약으로 바꿔 컨텍스트를 확보한다. manual이면 전체를, 아니면 진행 중인 부분을 남기고 요약한다. */
  async compact(signal: AbortSignal, manual: boolean): Promise<boolean> {
    const s = this.session;
    const cfg = this.settings();
    const messages = s.messages;
    let cut = messages.length;
    if (!manual) {
      const total = messages.reduce((sum, m) => sum + messageTokens(m), 0);
      cut = messages.map((m) => m.role).lastIndexOf('user');
      const before = messages.slice(0, Math.max(0, cut)).reduce((sum, m) => sum + messageTokens(m), 0);
      if (cut <= 0 || before < total * 0.4) {
        // 진행 중인 요청이 대부분을 차지한다: 최근 도구 왕복만 남기고 요약한다.
        cut = -1;
        for (let i = messages.length - 3; i > 0; i--) {
          if (messages[i].role === 'assistant') {
            cut = i;
            break;
          }
        }
      }
    }
    if (cut < 2) {
      if (manual) this.notice('요약할 대화가 아직 충분하지 않습니다.');
      return false;
    }

    this.host.post({ type: 'busy', busy: true, label: '대화 요약 중…' });
    const budget = (cfg.contextLimit * 0.6) / this.ratio;
    const parts = messages.slice(0, cut).map(transcript);
    let size = parts.reduce((sum, p) => sum + estimateTokens(p), 0);
    while (size > budget && parts.length > 2) size -= estimateTokens(parts.splice(1, 1)[0]);
    const result = await this.ollama.chat({
      model: cfg.model,
      messages: [
        { role: 'system', content: SUMMARY_PROMPT },
        { role: 'user', content: `<conversation>\n${parts.join('\n\n')}\n</conversation>\n\nSummarize the conversation above.` }
      ],
      think: cfg.caps.thinking ? false : undefined,
      options: { ...cfg.modelOptions, num_ctx: cfg.contextLimit, num_batch: cfg.batch },
      keepAlive: cfg.keepAlive,
      signal
    });
    const summary = result.content.trim();
    if (!summary) {
      this.notice('대화를 요약하지 못했습니다. 새 대화를 시작해 주세요.', 'error');
      return false;
    }
    const head: ChatMessage[] = [
      { role: 'user', content: `[이전 대화 요약]\n이 대화의 앞부분은 길어서 아래 요약으로 대체되었습니다.\n\n${summary}` }
    ];
    const rest = messages.slice(cut);
    if (!rest.length || rest[0].role === 'user') head.push({ role: 'assistant', content: '요약한 내용을 바탕으로 이어서 진행하겠습니다.' });
    s.messages = [...head, ...rest];
    s.usage = 0;
    this.memory.loaded = false; // 어차피 프롬프트가 바뀌었으니 그동안 저장한 메모리를 다시 읽는다.
    this.host.post({ type: 'usage', used: Math.round(this.used(0)), limit: cfg.contextLimit, approximate: true });
    this.notice('대화가 길어져 앞부분을 요약했습니다. 세부 내용 일부는 모델이 다시 확인해야 할 수 있습니다.');
    this.host.persist();
    return true;
  }
}

const PRUNED = '[Context note:';

/** 도구 결과 메시지 위치 → 그 결과를 낸 호출 설명 */
function toolCallLabels(messages: ChatMessage[]): Map<number, string> {
  const labels = new Map<number, string>();
  for (let i = 0; i < messages.length; i++) {
    const calls = messages[i].tool_calls;
    if (messages[i].role !== 'assistant' || !calls?.length) continue;
    for (let k = 0, j = i + 1; k < calls.length && j < messages.length && messages[j].role === 'tool'; k++, j++) {
      labels.set(j, `${calls[k].function.name} ${clip(JSON.stringify(calls[k].function.arguments), 200)}`);
    }
  }
  return labels;
}

function toolMessage(call: ToolCall, content: string): ChatMessage {
  const message: ChatMessage = { role: 'tool', content, tool_name: call.function.name };
  if (call.id) message.tool_call_id = call.id;
  return message;
}

/** 준비 단계에서 실패한 도구 카드에 보여 줄 인자 요약 */
function brief(args: Record<string, unknown>): string {
  const value = args.path ?? args.command ?? args.pattern ?? '';
  const textValue = typeof value === 'string' ? value : JSON.stringify(value);
  return textValue.length > 120 ? textValue.slice(0, 120) + '…' : textValue;
}

function transcript(message: ChatMessage): string {
  if (message.role === 'tool') return `[tool result: ${message.tool_name ?? ''}]\n${clip(message.content, 1200)}`;
  let body = clip(message.content, 4000);
  for (const call of message.tool_calls ?? []) {
    body += `\n(tool call: ${call.function.name} ${clip(JSON.stringify(call.function.arguments), 400)})`;
  }
  return `[${message.role}]\n${body}`;
}

async function loadInstructions(roots: string[]): Promise<{ file: string; text: string } | undefined> {
  const root = roots[0];
  if (!root) return undefined;
  for (const file of INSTRUCTION_FILES) {
    try {
      const textValue = (await fs.promises.readFile(path.join(root, file), 'utf8')).trim();
      if (textValue) return { file, text: clip(textValue, 8000) };
    } catch {
      /* 없으면 다음 후보 */
    }
  }
  return undefined;
}
