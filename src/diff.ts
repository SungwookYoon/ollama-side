/** 줄 단위 diff: 권한 확인 카드에 보여 줄 변경 미리보기를 만든다 */

export interface DiffLine {
  /** ' ' 유지, '+' 추가, '-' 삭제, '@' 구간 표시 */
  t: ' ' | '+' | '-' | '@';
  s: string;
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
}

type Op = { t: ' ' | '+' | '-'; s: string; a: number; b: number };

const MAX_CELLS = 4_000_000;

export function lineDiff(before: string, after: string, context = 3, maxLines = 300): DiffResult {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ t: ' ', s: a[i], a: i, b: i });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  for (const op of middle(midA, midB)) ops.push({ ...op, a: op.a + start, b: op.b + start });
  for (let i = endA, j = endB; i < a.length; i++, j++) ops.push({ t: ' ', s: a[i], a: i, b: j });

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.t === '+') added++;
    else if (op.t === '-') removed++;
  }

  // 변경 주변 context 줄만 남기고 구간(hunk)으로 묶는다.
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, i) => {
    if (op.t === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  const lines: DiffLine[] = [];
  let previous = -2;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) continue;
    if (i !== previous + 1) lines.push({ t: '@', s: `@@ -${ops[i].a + 1} +${ops[i].b + 1} @@` });
    lines.push({ t: ops[i].t, s: ops[i].s });
    previous = i;
    if (lines.length >= maxLines) {
      lines.push({ t: '@', s: '… 이후 변경은 생략했습니다. "변경 비교"로 전체를 확인하세요.' });
      break;
    }
  }
  return { lines, added, removed };
}

function middle(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const ops: Op[] = [];
  if (!n || !m || n * m > MAX_CELLS) {
    a.forEach((s, i) => ops.push({ t: '-', s, a: i, b: 0 }));
    b.forEach((s, j) => ops.push({ t: '+', s, a: n, b: j }));
    return ops;
  }
  // LCS 길이 표 (뒤에서 앞으로)
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', s: a[i], a: i, b: j });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ t: '-', s: a[i], a: i, b: j });
      i++;
    } else {
      ops.push({ t: '+', s: b[j], a: i, b: j });
      j++;
    }
  }
  for (; i < n; i++) ops.push({ t: '-', s: a[i], a: i, b: j });
  for (; j < m; j++) ops.push({ t: '+', s: b[j], a: i, b: j });
  return ops;
}

/** 새 파일 미리보기: 전부 추가 줄로 표시 */
export function additionPreview(content: string, maxLines = 80): DiffResult {
  const all = content.split('\n');
  const lines: DiffLine[] = all.slice(0, maxLines).map((s) => ({ t: '+' as const, s }));
  if (all.length > maxLines) lines.push({ t: '@', s: `… 외 ${all.length - maxLines}줄` });
  return { lines, added: all.length, removed: 0 };
}
