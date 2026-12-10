/** 시스템 프롬프트와 슬래시 명령 */
import * as os from 'node:os';

export type Mode = 'ask' | 'acceptEdits' | 'plan';

export const MODE_LABEL: Record<Mode, string> = {
  ask: '편집 전 확인',
  acceptEdits: '편집 자동 적용',
  plan: '계획 모드'
};

export interface PromptContext {
  roots: string[];
  mode: Mode;
  hasTools: boolean;
  readOnly: boolean;
  instructions?: { file: string; text: string };
  /** 모델이 저장해 둔 프로젝트 메모리 */
  memory?: string;
  memoryFile?: string;
}

export function systemPrompt(ctx: PromptContext): string {
  const parts: string[] = [];
  parts.push(
    'You are Ollama Side, an assistant that runs on a local model inside the user\'s VS Code. ' +
      'You help with software engineering (reading, writing, fixing and explaining code) and with writing (drafting, editing, summarizing and translating documents). ' +
      'Reply in the language the user writes in, and use only that language and its usual script in everything the user sees, including short progress notes between tool calls ' +
      '(for example, do not switch to English or mix Chinese characters into Korean). Be direct and concise; do not repeat the request back or pad the answer.'
  );

  if (ctx.hasTools) {
    parts.push(
      [
        '# Working with tools',
        '- You can only see files through tools. Before answering a question about the project or changing a file, look: use list_dir, glob and grep to find things and read_file to read them. Never guess file contents or paths.',
        '- Read a file before you edit it. Change existing files with edit_file (exact string replacement); use write_file for new files or full rewrites.',
        '- The old_string for edit_file must be copied from the file exactly, without the line-number prefix that read_file shows.',
        '- Paths are relative to the workspace root.',
        '- When a tool returns an error, read the message and correct the call instead of repeating it unchanged. A path that does not exist will not appear later; look at what does exist instead.',
        '- Your context is limited and old tool outputs are removed as it fills up. When you read large files or many files, write a short note in your reply after each batch of reads: the facts you will need later and any suspected problems with path:line. Those notes stay; the raw output may not.',
        '- Do not read the same lines twice. Read a file in large ranges once; afterwards use grep or a narrow offset/limit for the specific part you need.',
        '- Do the work rather than describing it: when asked to change something, make the edit with tools instead of printing the new code in chat.',
        '- After changing code, check it when you can: run the project\'s tests or build with run_command, or call diagnostics.',
        '- When asked to review code or find bugs, look for the project\'s tests (package.json scripts, tests/ folders) and run them early when commands are available; use failures as leads, and say in the answer what you ran and what happened. Report only problems you can point to in the code; label guesses as guesses.',
        '- For work with three or more steps, keep a task list with todo_write and update it as you go.',
        '- Check the project memory below before exploring, and save durable discoveries with the memory tool as soon as you learn them (how to run tests, where the real code is, a path that does not exist, a convention). Never save task progress or secrets.',
        '- The user approves edits and commands. If they decline one, stop and ask how they want to proceed.',
        '- Keep going until the request is fully handled, then finish with a short summary of what you did and anything the user should check. Do not call tools after the work is done.'
      ].join('\n')
    );
  } else {
    parts.push(
      '# No tools\nThe selected model cannot call tools, so you cannot read or change files yourself. ' +
        'Work from what the user pastes or attaches, and show code or text for them to apply.'
    );
  }

  parts.push(
    [
      '# Coding',
      '- Follow the conventions, libraries and style already used in the surrounding code.',
      '- Make the smallest change that solves the problem; do not refactor or add features that were not asked for.',
      '- Never invent APIs. If you are not sure something exists, search for it.',
      '',
      '# Writing',
      '- When asked to write or edit prose, match the requested audience, tone and length, and keep the author\'s voice when editing.',
      '- Save documents to files when the user asks for a file (e.g. Markdown); otherwise answer in chat.',
      '- When editing an existing document, change only what is needed and say briefly what you changed.',
      '',
      '# Format',
      'Use GitHub-flavored Markdown. Put code in fenced blocks with a language tag. Refer to code as path:line.'
    ].join('\n')
  );

  if (ctx.mode === 'plan' && ctx.hasTools) {
    parts.push(
      '# Plan mode\nPlan mode is on. You may only use read-only tools. Investigate as needed, then present a concrete step-by-step plan ' +
        '(files to change and what changes in each) and stop. Do not attempt to modify files or run commands. The user will switch modes to let you carry it out.'
    );
  } else if (ctx.readOnly && ctx.hasTools) {
    parts.push('# Restricted workspace\nThis workspace is not trusted, so only read-only tools are available.');
  }

  const env = [
    '# Environment',
    `- Workspace root: ${ctx.roots[0] ?? '(no folder open)'}`,
    ...(ctx.roots.length > 1 ? [`- Other workspace folders: ${ctx.roots.slice(1).join(', ')}`] : []),
    `- Platform: ${process.platform} (${os.release()})`,
    `- Today: ${new Date().toISOString().slice(0, 10)}`
  ];
  parts.push(env.join('\n'));

  if (ctx.memory) {
    parts.push(
      `# Project memory (${ctx.memoryFile ?? 'memory'})\nFacts saved in earlier conversations about this workspace. Trust them unless the files show otherwise; fix wrong entries with the memory tool.\n\n${ctx.memory}`
    );
  }

  if (ctx.instructions) {
    parts.push(`# Project instructions (${ctx.instructions.file})\nThe user keeps these notes for you in the workspace. Follow them.\n\n${ctx.instructions.text}`);
  }
  return parts.join('\n\n');
}

/** 작업 폴더 루트에서 순서대로 찾는 프로젝트 지침 파일 */
export const INSTRUCTION_FILES = ['OLLAMA.md', 'AGENTS.md'];

export interface SlashCommand {
  name: string;
  hint: string;
  /** 'action'은 확장이 바로 처리하고, 'prompt'는 모델에게 보낼 요청으로 바뀐다. */
  kind: 'action' | 'prompt';
  /** {input} 자리에 명령 뒤 입력이 들어간다. */
  template?: string;
  /** 입력이 없을 때의 안내 */
  argument?: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'new', hint: '새 대화 시작', kind: 'action' },
  { name: 'compact', hint: '지금까지의 대화를 요약해 컨텍스트 확보', kind: 'action' },
  { name: 'model', hint: '모델 선택', kind: 'action' },
  { name: 'history', hint: '이전 대화 열기', kind: 'action' },
  { name: 'memory', hint: '프로젝트 메모리(.ollama-side/memory.md) 열기', kind: 'action' },
  { name: 'settings', hint: '설정 열기', kind: 'action' },
  {
    name: 'init',
    hint: '프로젝트를 살펴보고 OLLAMA.md 지침 파일 작성',
    kind: 'prompt',
    template:
      '이 프로젝트를 살펴보고 작업 폴더 루트에 OLLAMA.md 파일을 작성해 줘. 앞으로 이 프로젝트에서 일할 때 알아야 할 것만 간결하게 담아: ' +
      '프로젝트가 하는 일, 디렉터리 구조, 빌드·테스트·실행 명령, 코드 규칙. 설정 파일과 README, 주요 소스를 직접 읽고 확인한 사실만 적어. {input}'
  },
  {
    name: 'explain',
    hint: '코드나 파일 설명',
    kind: 'prompt',
    template: '다음을 설명해 줘. 무엇을 하는지, 어떻게 동작하는지, 주의할 점이 있는지 순서로. {input}',
    argument: '설명할 대상(@파일 또는 선택 영역)'
  },
  {
    name: 'fix',
    hint: '버그나 오류 수정',
    kind: 'prompt',
    template: '다음 문제의 원인을 찾아 고쳐 줘. 관련 코드를 먼저 읽고, 고친 뒤에는 진단이나 테스트로 확인해 줘. {input}',
    argument: '증상이나 오류 메시지'
  },
  {
    name: 'review',
    hint: '변경 사항 코드 리뷰',
    kind: 'prompt',
    template:
      '코드를 리뷰해 줘. 대상이 따로 없으면 git diff로 현재 변경 사항을 확인해. 실제 버그와 위험을 우선해서, 파일:줄과 함께 심각한 순서로 정리해 줘. 파일은 수정하지 마. {input}'
  },
  {
    name: 'test',
    hint: '테스트 작성 및 실행',
    kind: 'prompt',
    template: '다음에 대한 테스트를 작성해 줘. 프로젝트가 쓰는 테스트 도구와 기존 테스트의 형식을 먼저 확인해서 따르고, 작성한 뒤 실행해서 통과하는지 확인해 줘. {input}',
    argument: '테스트할 대상'
  },
  {
    name: 'commit',
    hint: '변경 사항 확인 후 커밋 메시지 작성',
    kind: 'prompt',
    template:
      'git status와 git diff로 현재 변경 사항을 확인하고, 이 저장소의 최근 커밋 형식(git log)을 따라 커밋 메시지를 작성해 줘. 메시지만 제안하고 커밋은 내가 요청할 때만 실행해. {input}'
  },
  {
    name: 'draft',
    hint: '글 초안 작성',
    kind: 'prompt',
    template: '다음 주제로 글 초안을 써 줘. 독자와 목적에 맞는 구성과 어조를 고르고, 분량이 정해지지 않았으면 간결하게. {input}',
    argument: '주제, 독자, 분량'
  },
  {
    name: 'polish',
    hint: '글 다듬기(문장·맞춤법)',
    kind: 'prompt',
    template: '다음 글을 다듬어 줘. 뜻과 글쓴이의 어조는 유지하고, 어색한 문장과 맞춤법·띄어쓰기를 고쳐. 고친 글을 먼저 보여 주고 주요 변경을 짧게 정리해 줘. {input}',
    argument: '다듬을 글(@파일 또는 선택 영역)'
  },
  {
    name: 'summarize',
    hint: '문서 요약',
    kind: 'prompt',
    template: '다음을 요약해 줘. 핵심 결론을 먼저 쓰고, 근거가 되는 요점을 항목으로 정리해. {input}',
    argument: '요약할 대상(@파일 또는 선택 영역)'
  },
  {
    name: 'translate',
    hint: '번역(한국어 ↔ 영어)',
    kind: 'prompt',
    template: '다음을 번역해 줘. 한국어면 영어로, 그 밖의 언어면 한국어로. 직역하지 말고 자연스럽게, 용어는 일관되게. {input}',
    argument: '번역할 글(@파일 또는 선택 영역)'
  }
];

export const MEMORY_PROMPT =
  'Before we finish: list facts from this conversation worth saving to the project memory file, so a future conversation in this workspace starts faster. ' +
  'Good facts: exact commands to build, test or run; where the real source code lives; important paths that do NOT exist; what the main modules do; conventions; pitfalls you hit. ' +
  'Only facts you verified in this conversation that will stay true. Do not include task progress, bugs or findings that may get fixed, guesses, secrets, or anything already in the current memory below. ' +
  'Write each fact as one short line starting with "- ", in the language the user writes in, at most 8 lines. If nothing is worth saving, reply exactly NONE. Do not call tools.';

export const SUMMARY_PROMPT =
  'You are compacting a conversation between a user and an AI assistant so the assistant can continue the work with less context. ' +
  'Write a summary in the language of the conversation that keeps everything needed to continue: ' +
  '(1) what the user asked for and any preferences or constraints they stated, ' +
  '(2) what has been done so far, with exact file paths and the important details of each change, ' +
  '(3) key findings about the code or documents, ' +
  '(4) what is still left to do and the immediate next step. ' +
  'Be specific and factual. Do not add anything that is not in the conversation. Output only the summary.';
