(() => {
  'use strict';
  const api = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const post = (type, data = {}) => api.postMessage({ type, ...data });
  const saved = api.getState() || {};

  const state = {
    entries: new Map(), // id → { item, node, ... }
    busy: false,
    mode: 'ask',
    modes: [],
    models: [],
    model: '',
    wanted: '',
    missing: false,
    error: '',
    trusted: true,
    hasFolder: true,
    pull: null,
    dismissed: saved.dismissed || '',
    commands: [],
    context: { label: '', on: saved.context !== false },
    popup: null,
    fileToken: 0
  };

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...children.filter((c) => c !== undefined && c !== null && c !== false));
    return el;
  }

  function icon(d) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
    return svg;
  }
  const ICON_SEND = 'M8 13V3M3.5 7.5 8 3l4.5 4.5';
  const ICON_STOP = 'M5 5h6v6H5z';

  // ───────────────────────── 마크다운 ─────────────────────────

  const INLINE = new RegExp(
    [
      '(`+)(.+?)\\1(?!`)', // 1,2 코드
      '\\*\\*(\\S(?:.*?\\S)?)\\*\\*', // 3 굵게
      '~~(\\S(?:.*?\\S)?)~~', // 4 취소선
      '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)', // 5,6 링크
      '(https?:\\/\\/[^\\s<>()\\[\\]]*[^\\s<>()\\[\\].,;:!?\'"])', // 7 주소
      '(?<![*\\w])\\*([^\\s*](?:[^*\\n]*[^\\s*])?)\\*(?![*\\w])', // 8 기울임
      '(?<![_\\w])_([^\\s_](?:[^_\\n]*[^\\s_])?)_(?![_\\w])' // 9 기울임
    ].join('|'),
    'g'
  );
  const PATH_LIKE = /^[\w.@~\-/\\]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/;

  function link(text, href) {
    return h('a', { title: href, tabindex: '0', onclick: (e) => { e.preventDefault(); post('link', { href }); } }, text);
  }

  function inline(parent, text) {
    let last = 0;
    // matchAll은 정규식을 복제하므로 굵게·링크 안에서 재귀 호출해도 바깥 탐색 위치가 흐트러지지 않는다.
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) parent.append(text.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[1]) {
        const code = h('code', { text: m[2].trim() || m[2] });
        if (PATH_LIKE.test(code.textContent)) {
          code.classList.add('path');
          code.addEventListener('click', () => post('link', { href: code.textContent }));
        }
        parent.append(code);
      } else if (m[3] !== undefined) inline(parent.appendChild(h('strong')), m[3]);
      else if (m[4] !== undefined) inline(parent.appendChild(h('del')), m[4]);
      else if (m[5] !== undefined) {
        const a = link('', m[6]);
        inline(a, m[5]);
        parent.append(a);
      } else if (m[7] !== undefined) parent.append(link(m[7], m[7]));
      else inline(parent.appendChild(h('em')), m[8] !== undefined ? m[8] : m[9]);
    }
    if (last < text.length) parent.append(text.slice(last));
  }

  function codeBlock(code, lang) {
    const copy = h('button', { type: 'button', text: '복사', onclick: () => {
      post('copy', { text: code });
      copy.textContent = '복사됨';
      setTimeout(() => { copy.textContent = '복사'; }, 1200);
    } });
    const insert = h('button', { type: 'button', text: '삽입', title: '편집기의 커서 위치에 넣기', onclick: () => post('insertCode', { text: code }) });
    return h('div', { class: 'code' },
      h('div', { class: 'code-head' }, h('span', { text: lang || '' }), copy, insert),
      h('pre', null, h('code', { text: code })));
  }

  const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/;

  function list(lines, start) {
    const first = LIST.exec(lines[start]);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const el = h(ordered ? 'ol' : 'ul');
    if (ordered && parseInt(first[2], 10) !== 1) el.setAttribute('start', String(parseInt(first[2], 10)));
    let i = start;
    while (i < lines.length) {
      const m = LIST.exec(lines[i]);
      if (!m || m[1].length < indent) break;
      if (m[1].length > indent + 1) {
        const sub = list(lines, i);
        (el.lastElementChild || el.appendChild(h('li'))).append(sub.node);
        i = sub.next;
        continue;
      }
      const li = h('li');
      const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
      if (task) {
        li.className = 'task';
        li.append(h('input', { type: 'checkbox', disabled: true, checked: task[1] !== ' ' }));
      }
      inline(li, task ? task[2] : m[3]);
      el.append(li);
      i++;
      while (i < lines.length && lines[i].trim() && /^\s/.test(lines[i]) && !LIST.test(lines[i]) && !FENCE.test(lines[i])) {
        li.append(h('br'));
        inline(li, lines[i].trim());
        i++;
      }
      if (i + 1 < lines.length && !lines[i].trim()) {
        const next = LIST.exec(lines[i + 1]);
        if (next && next[1].length >= indent) i++;
      }
    }
    return { node: el, next: i };
  }

  function cells(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  }

  function md(source) {
    const root = document.createDocumentFragment();
    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    let para = [];
    const flush = () => {
      if (!para.length) return;
      const p = h('p');
      para.forEach((line, k) => {
        if (k) p.append(h('br'));
        inline(p, line.trim());
      });
      root.append(p);
      para = [];
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = FENCE.exec(line);
      if (fence) {
        flush();
        const close = new RegExp('^\\s*' + fence[2][0] + '{' + fence[2].length + ',}\\s*$');
        const body = [];
        i++;
        while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
        i++;
        const pad = fence[1].length;
        root.append(codeBlock(body.map((l) => (pad && l.slice(0, pad).trim() === '' ? l.slice(pad) : l)).join('\n'), fence[3]));
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        flush();
        inline(root.appendChild(h('h' + heading[1].length)), heading[2]);
        i++;
        continue;
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); root.append(h('hr')); i++; continue; }
      if (/^\s{0,3}>/.test(line)) {
        flush();
        const quote = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) quote.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
        root.append(h('blockquote', null, md(quote.join('\n'))));
        continue;
      }
      if (LIST.test(line)) {
        flush();
        const result = list(lines, i);
        root.append(result.node);
        i = result.next;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
        flush();
        const head = h('tr');
        for (const c of cells(line)) inline(head.appendChild(h('th')), c);
        const body = h('tbody');
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const row = body.appendChild(h('tr'));
          for (const c of cells(lines[i])) inline(row.appendChild(h('td')), c);
          i++;
        }
        root.append(h('div', { class: 'table' }, h('table', null, h('thead', null, head), body)));
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return root;
  }

  // ───────────────────────── 대화 ─────────────────────────

  const scroller = $('scroll');
  const thread = $('thread');
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
  function keepBottom(change) {
    const stick = nearBottom();
    change();
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  function addNode(id, entry) {
    $('empty').hidden = true;
    state.entries.set(id, entry);
    thread.append(entry.node);
  }

  function addUser(item) {
    const node = h('div', { class: 'user' }, h('div', { class: 'text', text: item.text }));
    if (item.chips && item.chips.length) node.append(h('div', { class: 'chips' }, ...item.chips.map((c) => h('span', { class: 'chip', text: c }))));
    addNode(item.id, { item, node });
  }

  function addNotice(item) {
    addNode(item.id, { item, node: h('div', { class: 'notice ' + (item.level === 'error' ? 'error' : ''), text: item.text }) });
  }

  function addAssistant(item, streaming) {
    const body = h('div', { class: 'md' });
    const node = h('div', { class: 'assistant' + (streaming ? ' waiting' : '') }, body);
    const entry = { item, node, body, text: item.text || '', thinking: item.thinking || '', streaming, frame: 0 };
    addNode(item.id, entry);
    paintAssistant(entry);
  }

  function paintAssistant(entry) {
    entry.frame = 0;
    if (entry.thinking) {
      if (!entry.think) {
        entry.thinkLabel = h('summary');
        entry.thinkBody = h('div', { class: 'body' });
        entry.think = h('details', { class: 'thinking' }, entry.thinkLabel, entry.thinkBody);
        entry.think.open = entry.streaming;
        entry.node.prepend(entry.think);
      }
      if (entry.streaming && entry.text && !entry.collapsed) {
        entry.collapsed = true;
        entry.think.open = false;
      }
      const seconds = entry.item.thinkingSec;
      entry.thinkLabel.textContent = entry.streaming && !entry.text ? '생각하는 중…' : seconds ? `생각 ${seconds}초` : '생각';
      entry.thinkBody.textContent = entry.thinking;
      if (entry.think.open && entry.streaming) entry.thinkBody.scrollTop = entry.thinkBody.scrollHeight;
    }
    entry.body.replaceChildren(md(entry.text));
  }

  function schedule(entry) {
    if (entry.frame) return;
    entry.frame = requestAnimationFrame(() => keepBottom(() => paintAssistant(entry)));
  }

  // ── 도구 카드 ──

  const QUESTION = { edit_file: '이 변경을 적용할까요?', write_file: '이 파일을 쓸까요?', run_command: '이 명령을 실행할까요?' };
  const STATE = { pending: '?', done: '✓', error: '✕', denied: '⊘' };

  function paintTool(entry) {
    const item = entry.item;
    const node = entry.node;
    const command = item.name === 'run_command';
    const output = item.status === 'running' ? entry.live || '' : item.output || '';
    const hasBody = Boolean((item.diff && item.diff.length) || output || command);
    const open = hasBody && (entry.open !== undefined ? entry.open : item.status === 'pending' || item.status === 'error' || (command && item.status === 'running'));
    node.className = `tool ${item.status}${open ? ' open' : ''}${item.reverted ? ' reverted' : ''}`;

    const target = h('span', { class: 'target' + (item.file ? ' link' : ''), text: item.target, title: item.target });
    if (item.file) target.addEventListener('click', (e) => { e.stopPropagation(); post('open', { file: item.file }); });
    const meta = h('span', { class: 'meta' });
    const stat = /^\+(\d+) −(\d+)$/.exec(item.stat || '');
    if (item.reverted) meta.textContent = '되돌림';
    else if (item.status === 'denied') meta.textContent = '거절함';
    else if (stat) meta.append(h('span', { class: 'add', text: '+' + stat[1] }), ' ', h('span', { class: 'del', text: '−' + stat[2] }));
    else if (item.summary) meta.textContent = item.summary;
    const head = h('button', { type: 'button', class: 'tool-head', 'aria-expanded': hasBody ? String(open) : undefined,
      onclick: () => { if (hasBody) { entry.open = !open; keepBottom(() => paintTool(entry)); } } },
      item.status === 'running' ? h('i', { class: 'spinner state' }) : h('span', { class: 'state', text: STATE[item.status] || '' }),
      h('span', { class: 'verb', text: item.verb }), target, meta, hasBody && h('span', { class: 'chev', text: '▸' }));

    const body = h('div', { class: 'tool-body' });
    if (command) body.append(h('pre', { class: 'command', text: '$ ' + item.target }));
    if (item.diff && item.diff.length) {
      body.append(h('div', { class: 'diff' }, ...item.diff.map((l) =>
        h('div', { class: l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '@' ? 'hunk' : '', 'data-sign': l.t === '@' ? '' : l.t, text: l.s || ' ' }))));
    }
    entry.livePre = null;
    if (output) {
      entry.livePre = h('pre', { text: output });
      body.append(entry.livePre);
    } else if (command && item.status === 'done') body.append(h('div', { class: 'empty', text: '(출력 없음)' }));

    const actions = h('div', { class: 'tool-actions' });
    const diffButton = item.diff && item.diff.length && !item.reverted && h('button', { type: 'button', class: 'quiet', text: '변경 비교', onclick: () => post('diff', { id: item.id }) });
    if (item.status === 'pending') {
      const decide = (decision) => post('permission', { id: item.id, decision });
      const allow = h('button', { type: 'button', class: 'primary', text: '허용', onclick: () => decide('allow') });
      actions.append(...[h('p', { class: 'ask', text: QUESTION[item.name] || '작업 폴더 밖의 경로를 읽어도 될까요?' }), allow,
        item.always && h('button', { type: 'button', text: item.always, onclick: () => decide('always') }),
        h('button', { type: 'button', text: '거절', onclick: () => decide('deny') }), diffButton].filter(Boolean));
      entry.focus = allow;
    } else if (item.status === 'done' && diffButton) {
      actions.append(...[diffButton, item.canRevert && h('button', { type: 'button', class: 'quiet', text: '되돌리기', onclick: () => post('revert', { id: item.id }) })].filter(Boolean));
    }
    node.replaceChildren(head, body, ...(actions.childElementCount ? [actions] : []));
  }

  function upsertTool(item) {
    let entry = state.entries.get(item.id);
    const fresh = !entry;
    if (fresh) {
      entry = { item, node: h('div'), live: '' };
      addNode(item.id, entry);
    }
    const wasPending = !fresh && entry.item.status === 'pending';
    entry.item = item;
    if (item.status === 'done' && entry.open === undefined && item.diff && item.diff.length) entry.open = false;
    paintTool(entry);
    // 입력 중이 아닐 때만 허용 버튼에 초점을 준다(Enter로 승인).
    if (item.status === 'pending' && !wasPending && !prompt.value.trim() && entry.focus) entry.focus.focus({ preventScroll: true });
    if (wasPending && item.status !== 'pending') prompt.focus({ preventScroll: true });
  }

  function addItem(item, streaming) {
    if (item.kind === 'user') addUser(item);
    else if (item.kind === 'assistant') addAssistant(item, streaming);
    else if (item.kind === 'tool') upsertTool(item);
    else if (item.kind === 'notice') addNotice(item);
  }

  // ───────────────────────── 하단 영역 ─────────────────────────

  const prompt = $('prompt');
  const popup = $('popup');

  function saveState() {
    api.setState({ draft: prompt.value, context: state.context.on, dismissed: state.dismissed });
  }

  function autosize() {
    prompt.style.height = 'auto';
    prompt.style.height = Math.min(prompt.scrollHeight, window.innerHeight * 0.4) + 'px';
  }

  function paintControls() {
    const send = $('send');
    send.replaceChildren(icon(state.busy ? ICON_STOP : ICON_SEND));
    send.title = state.busy ? '중지 (Esc)' : '전송 (Enter)';
    send.setAttribute('aria-label', state.busy ? '중지' : '전송');
    send.disabled = !state.busy && !prompt.value.trim();

    const mode = state.modes.find((m) => m.id === state.mode);
    $('mode').textContent = mode ? mode.label : '';
    $('mode').dataset.mode = state.mode;
    $('mode').title = '권한 모드 (Shift+Tab으로 전환)\n· 편집 전 확인: 파일 편집과 명령 실행을 매번 확인\n· 편집 자동 적용: 편집은 바로 적용하고 명령만 확인\n· 계획 모드: 읽기만 하고 계획을 제시';

    const current = state.models.find((m) => m.name === state.model);
    $('think').hidden = !(current && current.thinking);
    $('model').disabled = state.busy;

    const chip = $('context');
    chip.hidden = !state.context.label;
    chip.textContent = state.context.label;
    chip.setAttribute('aria-pressed', String(state.context.on));
    chip.title = state.context.on ? '요청에 함께 보냅니다. 누르면 제외합니다.' : '요청에 포함하지 않습니다. 누르면 포함합니다.';
  }

  function setBusy(busy, label) {
    state.busy = busy;
    $('status').hidden = !busy;
    if (label) $('statusText').textContent = label;
    paintControls();
  }

  function paintUsage(usage) {
    const el = $('usage');
    if (!usage || !usage.used || !usage.limit) { el.hidden = true; return; }
    const percent = Math.min(100, Math.round((usage.used / usage.limit) * 100));
    el.hidden = false;
    el.textContent = percent + '%';
    el.classList.toggle('high', percent >= 75);
    el.title = `컨텍스트 사용량: ${usage.approximate ? '약 ' : ''}${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} 토큰`;
  }

  function paintTodos(todos) {
    const box = $('todos');
    box.hidden = !todos || !todos.length;
    if (box.hidden) return;
    const done = todos.filter((t) => t.status === 'completed').length;
    const current = todos.find((t) => t.status === 'in_progress');
    const head = $('todosHead');
    head.replaceChildren(`할 일 ${done}/${todos.length}`, h('span', { class: 'current', text: current ? current.content : '' }));
    if (done === todos.length && !head.dataset.touched) head.setAttribute('aria-expanded', 'false');
    $('todosList').replaceChildren(...todos.map((t) => h('li', { class: t.status, text: t.content })));
  }

  function paintModels() {
    const select = $('model');
    select.replaceChildren(...state.models.map((m) => {
      const option = new Option(m.tools ? m.name : `${m.name} (대화 전용)`, m.name);
      option.title = [m.detail, m.tools ? '도구 호출 지원' : '파일 편집·명령 실행 불가', m.thinking ? '생각 지원' : ''].filter(Boolean).join(' · ');
      return option;
    }));
    if (!state.models.length) select.append(new Option('모델 없음', ''));
    select.value = state.model;
    paintBanner();
    paintControls();
  }

  function paintBanner() {
    const banner = $('banner');
    const parts = [];
    const actions = h('div', { class: 'actions' });
    banner.className = '';
    if (state.pull) {
      parts.push(`${state.wanted} 모델을 받는 중입니다${state.pull.status ? ' · ' + state.pull.status : ''}${state.pull.percent !== undefined ? ` ${state.pull.percent}%` : ''}`);
      const bar = h('progress', { max: '100' });
      if (state.pull.percent !== undefined) bar.value = state.pull.percent;
      actions.append(bar, h('button', { type: 'button', text: '취소', onclick: () => post('cancelPull') }));
    } else if (state.error) {
      banner.className = 'error';
      parts.push(state.error);
      actions.append(h('button', { type: 'button', text: '다시 시도', onclick: () => post('refresh') }),
        h('button', { type: 'button', text: '설정 열기', onclick: () => post('settings') }));
    } else if (!state.models.length) {
      parts.push('설치된 Ollama 모델이 없습니다.');
      actions.append(h('button', { type: 'button', text: `${state.wanted} 받기`, onclick: () => post('pull') }),
        h('button', { type: 'button', text: '새로고침', onclick: () => post('refresh') }));
    } else if (state.missing && state.dismissed !== state.wanted) {
      parts.push(`기본 모델(${state.wanted})이 설치되어 있지 않습니다. 지금은 ${state.model} 모델로 답합니다.`);
      actions.append(h('button', { type: 'button', text: '받기', onclick: () => post('pull') }),
        h('button', { type: 'button', text: '닫기', onclick: () => { state.dismissed = state.wanted; saveState(); paintBanner(); } }));
    } else if (!state.trusted) {
      parts.push('신뢰하지 않는 작업 폴더입니다. 파일 읽기만 가능하고 편집과 명령 실행은 꺼져 있습니다.');
      actions.append(h('button', { type: 'button', text: '신뢰 설정', onclick: () => post('trust') }));
    } else if (!state.hasFolder) {
      parts.push('열린 폴더가 없습니다. 대화는 할 수 있지만, 파일을 읽고 고치려면 VS Code에서 폴더를 여세요.');
    }
    banner.hidden = !parts.length;
    banner.replaceChildren(...parts.map((text) => h('p', { text })), actions);
  }

  // ── 자동완성(/ 명령, @ 파일) ──

  function closePopup() {
    state.popup = null;
    popup.hidden = true;
  }

  function showPopup(options, emptyText) {
    const previous = state.popup ? state.popup.index : 0;
    state.popup = { options, index: Math.min(previous, Math.max(0, options.length - 1)) };
    popup.hidden = false;
    if (!options.length) return popup.replaceChildren(h('div', { class: 'none', text: emptyText }));
    popup.replaceChildren(...options.map((option, k) =>
      h('div', { class: 'option', role: 'option', 'aria-selected': String(k === state.popup.index),
        onmousedown: (e) => { e.preventDefault(); option.apply(); } },
        h('span', { class: 'label', text: option.label }), h('span', { class: 'detail', text: option.detail || '' }))));
  }

  function movePopup(step) {
    const p = state.popup;
    if (!p || !p.options.length) return;
    popup.children[p.index].setAttribute('aria-selected', 'false');
    p.index = (p.index + step + p.options.length) % p.options.length;
    popup.children[p.index].setAttribute('aria-selected', 'true');
    popup.children[p.index].scrollIntoView({ block: 'nearest' });
  }

  function replaceBefore(start, text) {
    const caret = prompt.selectionStart;
    prompt.value = prompt.value.slice(0, start) + text + prompt.value.slice(caret);
    prompt.selectionStart = prompt.selectionEnd = start + text.length;
    changed();
  }

  function updatePopup() {
    const caret = prompt.selectionStart;
    const before = prompt.value.slice(0, caret);
    let m = /^\/([a-z]*)$/.exec(before);
    if (m) {
      const options = state.commands.filter((c) => c.name.startsWith(m[1])).map((c) => ({
        label: '/' + c.name,
        detail: c.hint,
        apply: () => {
          closePopup();
          if (c.kind === 'action') {
            prompt.value = '';
            changed();
            post('send', { text: '/' + c.name, context: false });
          } else replaceBefore(0, `/${c.name} `);
        }
      }));
      return options.length ? showPopup(options) : closePopup();
    }
    m = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (m) {
      const start = caret - m[1].length - 1;
      state.fileStart = start;
      post('files', { token: ++state.fileToken, query: m[1] });
      return;
    }
    closePopup();
  }

  function changed() {
    autosize();
    saveState();
    paintControls();
    updatePopup();
  }

  function submit() {
    if (state.busy) return post('stop');
    const text = prompt.value.trim();
    if (!text) return;
    post('send', { text, context: state.context.on && Boolean(state.context.label) });
    prompt.value = '';
    closePopup();
    autosize();
    saveState();
    paintControls();
    scroller.scrollTop = scroller.scrollHeight;
  }

  function cycleMode() {
    if (!state.modes.length) return;
    const index = state.modes.findIndex((m) => m.id === state.mode);
    state.mode = state.modes[(index + 1) % state.modes.length].id;
    post('mode', { mode: state.mode });
    paintControls();
  }

  prompt.addEventListener('input', changed);
  prompt.addEventListener('click', updatePopup);
  prompt.addEventListener('blur', () => setTimeout(closePopup, 120));
  prompt.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중
    if (state.popup && state.popup.options.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); return movePopup(e.key === 'ArrowDown' ? 1 : -1); }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return state.popup.options[state.popup.index].apply(); }
    }
    if (e.key === 'Escape') {
      if (state.popup) { e.preventDefault(); return closePopup(); }
      if (state.busy) { e.preventDefault(); return post('stop'); }
    }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); return cycleMode(); }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!state.busy) submit(); }
  });
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  $('mode').addEventListener('click', cycleMode);
  $('model').addEventListener('change', () => { state.model = $('model').value; post('model', { model: state.model }); paintControls(); });
  $('think').addEventListener('click', () => {
    const on = $('think').getAttribute('aria-pressed') !== 'true';
    $('think').setAttribute('aria-pressed', String(on));
    post('thinking', { on });
  });
  $('context').addEventListener('click', () => { state.context.on = !state.context.on; saveState(); paintControls(); });
  $('todosHead').addEventListener('click', () => {
    const head = $('todosHead');
    head.dataset.touched = '1';
    head.setAttribute('aria-expanded', String(head.getAttribute('aria-expanded') !== 'true'));
  });
  document.querySelectorAll('.suggest').forEach((button) => button.addEventListener('click', () => {
    prompt.value = button.dataset.text;
    prompt.focus();
    prompt.selectionStart = prompt.selectionEnd = prompt.value.length;
    autosize();
    saveState();
    paintControls();
  }));
  window.addEventListener('resize', autosize);

  // ───────────────────────── 확장에서 온 메시지 ─────────────────────────

  window.addEventListener('message', ({ data: m }) => {
    switch (m.type) {
      case 'init':
        state.entries.clear();
        thread.replaceChildren();
        $('empty').hidden = false;
        state.mode = m.mode;
        state.modes = m.modes;
        state.commands = m.commands;
        state.trusted = m.trusted;
        state.hasFolder = m.hasFolder;
        $('think').setAttribute('aria-pressed', String(m.thinking));
        delete $('todosHead').dataset.touched;
        $('todosHead').setAttribute('aria-expanded', 'true');
        m.items.forEach((item) => addItem(item, false));
        paintTodos(m.todos);
        paintUsage(m.usage);
        setBusy(m.busy);
        paintBanner();
        scroller.scrollTop = scroller.scrollHeight;
        break;
      case 'models':
        Object.assign(state, { models: m.models, model: m.model, wanted: m.wanted, missing: m.missing, error: m.error });
        paintModels();
        break;
      case 'trusted':
        state.trusted = m.trusted;
        paintBanner();
        break;
      case 'pull':
        state.pull = m.done ? null : { status: m.status, percent: m.percent };
        paintBanner();
        break;
      case 'context':
        state.context.label = m.label || '';
        paintControls();
        break;
      case 'mode':
        state.mode = m.mode;
        paintControls();
        break;
      case 'busy':
        setBusy(m.busy, m.label);
        break;
      case 'usage':
        paintUsage(m);
        break;
      case 'todos':
        keepBottom(() => paintTodos(m.todos));
        break;
      case 'item':
        keepBottom(() => addItem(m.item, Boolean(m.streaming)));
        break;
      case 'tool':
        keepBottom(() => upsertTool(m.item));
        break;
      case 'toolOutput': {
        const entry = state.entries.get(m.id);
        if (!entry) break;
        entry.live = ((entry.live || '') + m.chunk).slice(-6000);
        keepBottom(() => {
          if (entry.livePre && entry.item.status === 'running') {
            entry.livePre.textContent = entry.live;
            entry.livePre.scrollTop = entry.livePre.scrollHeight;
          } else paintTool(entry);
        });
        break;
      }
      case 'delta':
      case 'think': {
        const entry = state.entries.get(m.id);
        if (!entry) break;
        if (m.type === 'delta') entry.text += m.text;
        else entry.thinking += m.text;
        schedule(entry);
        break;
      }
      case 'final': {
        const entry = state.entries.get(m.item.id);
        if (!entry) { keepBottom(() => addItem(m.item, false)); break; }
        cancelAnimationFrame(entry.frame);
        Object.assign(entry, { item: m.item, text: m.item.text || '', thinking: m.item.thinking || '', streaming: false });
        entry.node.classList.remove('waiting');
        keepBottom(() => paintAssistant(entry));
        break;
      }
      case 'remove': {
        const entry = state.entries.get(m.id);
        if (!entry) break;
        cancelAnimationFrame(entry.frame);
        entry.node.remove();
        state.entries.delete(m.id);
        break;
      }
      case 'notice':
        keepBottom(() => addNotice({ id: 'n' + Date.now() + Math.random(), text: m.text, level: m.level }));
        break;
      case 'files': {
        if (m.token !== state.fileToken) break;
        const start = state.fileStart;
        showPopup(m.files.map((file) => {
          const slash = file.lastIndexOf('/');
          return { label: file.slice(slash + 1), detail: slash > 0 ? file.slice(0, slash) : '', apply: () => { closePopup(); replaceBefore(start, `@${file} `); } };
        }), '일치하는 파일이 없습니다');
        break;
      }
      case 'insert': {
        const at = prompt.selectionStart;
        const pad = at > 0 && !/\s$/.test(prompt.value.slice(0, at)) ? ' ' : '';
        prompt.value = prompt.value.slice(0, at) + pad + m.text + prompt.value.slice(prompt.selectionEnd);
        prompt.selectionStart = prompt.selectionEnd = at + pad.length + m.text.length;
        prompt.focus();
        autosize();
        saveState();
        paintControls();
        break;
      }
    }
  });

  if (saved.draft) prompt.value = saved.draft;
  autosize();
  paintControls();
  post('ready');
})();
