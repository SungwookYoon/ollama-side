/** Ollama HTTP API 클라이언트: 모델 목록과 스트리밍 채팅(도구 호출·생각 포함) */

export interface ModelInfo {
  name: string;
  size: number;
  parameterSize?: string;
  contextLength?: number;
  capabilities?: string[];
}

export interface ToolCall {
  id?: string;
  function: { name: string; arguments: Record<string, unknown> };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_name?: string;
  tool_call_id?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: unknown[];
  think?: boolean;
  options?: Record<string, unknown>;
  keepAlive?: string;
  signal: AbortSignal;
  onContent?: (text: string) => void;
  onThinking?: (text: string) => void;
}

export interface ChatResult {
  content: string;
  thinking: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  evalTokens: number;
  doneReason: string;
}

export class OllamaError extends Error {}

/** 프롬프트가 컨텍스트 길이를 넘었다(truncate:false일 때). tokens는 서버가 센 실제 프롬프트 토큰 수. */
export class ContextOverflowError extends OllamaError {
  constructor(message: string, readonly tokens?: number) {
    super(message);
  }
}

export function overflowOf(message: string): ContextOverflowError | undefined {
  if (!/exceeds the available context size|exceed_context_size/i.test(message)) return undefined;
  const m = /request \((\d+) tokens\)/.exec(message) ?? /n_prompt_tokens\\?"?:\s*(\d+)/.exec(message);
  return new ContextOverflowError(message, m ? Number(m[1]) : undefined);
}

export class Ollama {
  constructor(private readonly base: () => string) {}

  private async request(route: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
    const url = this.base().replace(/\/+$/, '') + '/api/' + route;
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new OllamaError(
        `Ollama(${this.base()})에 연결할 수 없습니다. 'ollama serve'가 실행 중인지, 설정의 서버 주소가 맞는지 확인하세요.`
      );
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      const text = body.error || `Ollama HTTP ${response.status}`;
      throw overflowOf(text) ?? new OllamaError(text);
    }
    return response;
  }

  async models(): Promise<ModelInfo[]> {
    const response = await this.request('tags', { signal: AbortSignal.timeout(8000) });
    const data = (await response.json()) as { models?: any[] };
    return (data.models ?? []).map((m) => ({
      name: String(m.name),
      size: Number(m.size) || 0,
      parameterSize: m.details?.parameter_size,
      contextLength: Number(m.details?.context_length) || undefined,
      capabilities: Array.isArray(m.capabilities) ? m.capabilities.map(String) : undefined
    }));
  }

  /** /api/tags 가 capabilities 를 주지 않는 구버전 Ollama 용 보조 조회 */
  async describe(model: string): Promise<{ capabilities?: string[]; contextLength?: number }> {
    const response = await this.request('show', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(8000)
    });
    const data = (await response.json()) as { capabilities?: unknown; model_info?: Record<string, unknown> };
    const key = Object.keys(data.model_info ?? {}).find((k) => k.endsWith('.context_length'));
    return {
      capabilities: Array.isArray(data.capabilities) ? data.capabilities.map(String) : undefined,
      contextLength: key ? Number(data.model_info![key]) || undefined : undefined
    };
  }

  /** 모델을 내려받는다. 진행 상황을 상태 문구와 백분율로 알린다. */
  async pull(model: string, signal: AbortSignal, onProgress: (status: string, percent?: number) => void): Promise<void> {
    const response = await this.request('pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true }),
      signal
    });
    if (!response.body) throw new OllamaError('Ollama가 빈 응답을 보냈습니다.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let succeeded = false;
    const consume = (line: string) => {
      if (!line.trim()) return;
      let part: any;
      try {
        part = JSON.parse(line);
      } catch {
        return;
      }
      if (part.error) throw new OllamaError(String(part.error));
      if (part.status === 'success') succeeded = true;
      const percent = part.total ? Math.floor(((Number(part.completed) || 0) / Number(part.total)) * 100) : undefined;
      onProgress(String(part.status ?? ''), percent);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(consume);
    }
    consume(pending);
    if (!succeeded) throw new OllamaError('모델을 끝까지 받지 못했습니다. 다시 시도하세요.');
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    // truncate:false — 한도를 넘는 프롬프트를 몰래 자르지 말고 오류로 알려 달라(0.12.6 이전 서버는 무시).
    // shift는 건드리지 않는다: 일부 버전에서 프롬프트 캐시가 shift 값에 묶여 있다.
    const body: Record<string, unknown> = { model: req.model, messages: req.messages, stream: true, truncate: false };
    if (req.tools?.length) body.tools = req.tools;
    if (req.think !== undefined) body.think = req.think;
    if (req.options) body.options = req.options;
    if (req.keepAlive) body.keep_alive = req.keepAlive;

    const response = await this.request('chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: req.signal
    });
    if (!response.body) throw new OllamaError('Ollama가 빈 응답을 보냈습니다.');

    const result: ChatResult = { content: '', thinking: '', toolCalls: [], promptTokens: 0, evalTokens: 0, doneReason: '' };
    let finished = false;
    const consume = (line: string) => {
      if (!line.trim()) return;
      let part: any;
      try {
        part = JSON.parse(line);
      } catch {
        return;
      }
      if (part.error) throw new OllamaError(String(part.error));
      const message = part.message ?? {};
      if (message.thinking) {
        result.thinking += message.thinking;
        req.onThinking?.(message.thinking);
      }
      if (message.content) {
        result.content += message.content;
        req.onContent?.(message.content);
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const fn = call?.function;
          if (!fn?.name) continue;
          result.toolCalls.push({ id: call.id, function: { name: String(fn.name), arguments: parseArguments(fn.arguments) } });
        }
      }
      if (part.done) {
        finished = true;
        result.doneReason = part.done_reason ?? '';
        result.promptTokens = Number(part.prompt_eval_count) || 0;
        result.evalTokens = Number(part.eval_count) || 0;
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      lines.forEach(consume);
    }
    consume(pending);
    if (!finished) throw new OllamaError('응답이 중간에 끊겼습니다. 다시 시도하세요.');

    // 일부 모델은 도구 호출을 본문에 <tool_call> 텍스트로 내보낸다. 구조화된 호출이 없을 때만 해석한다.
    if (!result.toolCalls.length && req.tools?.length) {
      const parsed = parseTextToolCalls(result.content);
      if (parsed.calls.length) {
        result.toolCalls = parsed.calls;
        result.content = parsed.rest;
      }
    }
    return result;
  }
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      /* 아래에서 빈 객체 반환 */
    }
  }
  return {};
}

export function parseTextToolCalls(content: string): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  const rest = content.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (whole, json: string) => {
    try {
      const value = JSON.parse(json);
      if (value && typeof value.name === 'string') {
        calls.push({ function: { name: value.name, arguments: parseArguments(value.arguments ?? value.parameters) } });
        return '';
      }
    } catch {
      /* 해석하지 못한 블록은 본문에 그대로 둔다 */
    }
    return whole;
  });
  return { calls, rest: calls.length ? rest.trim() : content };
}
