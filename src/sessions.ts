/** 대화 기록을 작업 폴더별 저장소(workspaceState)에 보관한다 */
import * as vscode from 'vscode';
import { Session } from './agent';

export interface SessionMeta {
  id: string;
  title: string;
  updated: number;
}

const INDEX = 'ollamaSide.sessions';
const CURRENT = 'ollamaSide.current';
const KEEP = 40;
const key = (id: string) => `ollamaSide.session.${id}`;

export class SessionStore {
  constructor(private readonly memento: vscode.Memento) {}

  list(): SessionMeta[] {
    return [...this.memento.get<SessionMeta[]>(INDEX, [])].sort((a, b) => b.updated - a.updated);
  }

  load(id: string): Session | undefined {
    const session = this.memento.get<Session>(key(id));
    if (!session) return undefined;
    // 창을 닫을 때 진행 중이던 항목은 끝난 것으로 정리한다. 되돌리기 정보는 메모리에만 있으므로 버튼도 없앤다.
    for (const item of session.items) {
      if (item.kind !== 'tool') continue;
      if (item.status === 'pending') item.status = 'denied';
      if (item.status === 'running') item.status = 'error';
      item.always = undefined;
      item.canRevert = false;
    }
    return session;
  }

  current(): Session | undefined {
    const id = this.memento.get<string>(CURRENT);
    return id ? this.load(id) : undefined;
  }

  async save(session: Session): Promise<void> {
    if (!session.items.length) return;
    const index = this.memento.get<SessionMeta[]>(INDEX, []).filter((m) => m.id !== session.id);
    index.push({ id: session.id, title: session.title || '새 대화', updated: session.updated });
    index.sort((a, b) => b.updated - a.updated);
    for (const old of index.splice(KEEP)) await this.memento.update(key(old.id), undefined);
    await this.memento.update(key(session.id), session);
    await this.memento.update(INDEX, index);
    await this.memento.update(CURRENT, session.id);
  }

  async setCurrent(id: string | undefined): Promise<void> {
    await this.memento.update(CURRENT, id);
  }

  async remove(id: string): Promise<void> {
    await this.memento.update(key(id), undefined);
    await this.memento.update(
      INDEX,
      this.memento.get<SessionMeta[]>(INDEX, []).filter((m) => m.id !== id)
    );
    if (this.memento.get<string>(CURRENT) === id) await this.memento.update(CURRENT, undefined);
  }
}
