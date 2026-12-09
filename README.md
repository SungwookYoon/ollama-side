# Ollama Side

VS Code 오른쪽 보조 사이드바에서 동작하는 로컬 코딩·글쓰기 에이전트입니다. 이 컴퓨터의 Ollama 모델(기본 `qwen3.6:35b`)이 작업 폴더의 파일을 읽고, 고치고, 명령을 실행합니다. 파일 편집과 명령 실행은 실행 전에 확인을 받습니다.

## 시작하기

1. VS Code 1.106 이상과 [Ollama](https://ollama.com)를 설치하고 `ollama serve`(또는 Ollama 앱)를 실행합니다.
2. 모델을 받습니다. 도구 호출을 지원하는 모델이어야 파일 편집과 명령 실행을 쓸 수 있습니다.
   ```bash
   ollama pull qwen3.6:35b      # 약 23GB
   ```
   기본 모델이 없으면 패널 위쪽 안내의 **받기** 버튼으로도 받을 수 있고, 그동안은 설치된 다른 모델로 답합니다.
3. `ollama-side-0.2.0.vsix`를 명령 팔레트의 **Extensions: Install from VSIX...** 또는 `code --install-extension ollama-side-0.2.0.vsix`로 설치합니다.
4. 작업할 폴더를 열고 **Ollama Side: 채팅 열기**를 실행합니다.

## 화면 구성

| 위치 | 기능 |
|---|---|
| 패널 제목 줄 | 새 대화 · 이전 대화 · 설정 |
| 대화 영역 | 답변(마크다운), 접을 수 있는 생각 과정, 도구 실행 카드 |
| 입력창 위 | 할 일 목록(모델이 여러 단계 작업을 할 때 표시), 진행 상태 |
| 입력창 | 편집기에서 보고 있는 파일·선택 영역 칩, 권한 모드, 모델 선택, 생각 켜기/끄기, 컨텍스트 사용량, 전송/중지 |

- **Enter** 전송, **Shift+Enter** 줄바꿈, **Esc** 중지, **Shift+Tab** 권한 모드 전환
- **`@`** 를 입력하면 작업 폴더의 파일을 찾아 첨부합니다. `@src/app.ts#L10-40`처럼 줄 범위도 지정할 수 있습니다.
- **`/`** 를 입력하면 명령 목록이 나옵니다.
- 편집기에서 마우스 오른쪽 버튼 → **Ollama Side** 메뉴로 선택 영역을 대화에 추가하거나 바로 설명·수정·다듬기를 요청할 수 있습니다.

## 권한 모드

| 모드 | 파일 편집 | 명령 실행 |
|---|---|---|
| 편집 전 확인 (기본) | 변경 내용을 보여 주고 확인 | 확인 |
| 편집 자동 적용 | 바로 적용 | 확인 |
| 계획 모드 | 불가(읽기만 하고 계획 제시) | 불가 |

- 편집 확인 카드에서 **변경 비교**를 누르면 원본과 수정안을 나란히 봅니다. 적용한 뒤에는 카드의 **되돌리기**로 그 변경만 취소할 수 있습니다(창을 다시 열기 전까지).
- 명령 확인 카드의 **다시 묻지 않기**는 `npm test`, `git status`처럼 단순한 명령에만 나타나고 현재 대화에만 적용됩니다. `rm`, `sudo`, `curl`, 파이프나 리디렉션이 들어간 명령은 매번 확인합니다.
- 파일 편집은 작업 폴더 안에서만 가능합니다. 작업 폴더 밖의 파일을 읽을 때는 모드와 관계없이 확인합니다.
- 신뢰하지 않는 작업 폴더(제한 모드)에서는 읽기 도구만 동작합니다.

## 슬래시 명령

| 명령 | 하는 일 |
|---|---|
| `/new` `/history` `/model` `/settings` | 새 대화, 이전 대화, 모델 선택, 설정 |
| `/compact` | 지금까지의 대화를 요약해 컨텍스트를 확보 |
| `/init` | 프로젝트를 살펴보고 `OLLAMA.md` 지침 파일 작성 |
| `/explain` `/fix` `/review` `/test` `/commit` | 설명, 오류 수정, 코드 리뷰, 테스트 작성·실행, 커밋 메시지 |
| `/draft` `/polish` `/summarize` `/translate` | 글 초안, 다듬기, 요약, 번역 |

작업 폴더 루트의 `OLLAMA.md`(없으면 `AGENTS.md`)는 요청마다 모델에게 프로젝트 지침으로 전달됩니다.

## 모델이 쓰는 도구

`read_file`, `list_dir`, `glob`, `grep`(읽기) · `edit_file`, `write_file`(편집) · `run_command`(명령 실행) · `diagnostics`(VS Code가 보고하는 오류·경고) · `todo_write`(할 일 목록)

도구 호출을 지원하지 않는 모델은 목록에 **대화 전용**으로 표시되며, 첨부한 내용만으로 답합니다.

## 설정

| 설정 | 기본값 | 설명 |
|---|---|---|
| `ollamaSide.apiBase` | `http://127.0.0.1:11434` | Ollama 서버 주소 |
| `ollamaSide.model` | `qwen3.6:35b` | 기본 모델. 패널에서 다른 모델을 고르면 그 선택이 우선합니다. |
| `ollamaSide.contextLength` | `32768` | 요청마다 전달하는 컨텍스트 길이(num_ctx). 크게 잡을수록 메모리를 더 씁니다. |
| `ollamaSide.batchSize` | `512` | 프롬프트 처리 배치 크기(num_batch). 긴 요청에서 `CUDA error`가 나면 256으로 낮춥니다. |
| `ollamaSide.thinking` | `true` | 생각을 지원하는 모델에서 추론 과정 사용 |
| `ollamaSide.permissionMode` | `ask` | 시작할 때의 권한 모드 |
| `ollamaSide.maxTurns` | `40` | 요청 하나에서 도구를 이어서 호출하는 최대 횟수 |
| `ollamaSide.commandTimeout` | `120` | 명령 실행 제한 시간(초) |
| `ollamaSide.keepAlive` | `10m` | 모델을 메모리에 유지하는 시간 |

## 데이터

- 요청은 설정한 Ollama 서버로만 보냅니다. 기본값은 같은 컴퓨터(`127.0.0.1`)입니다. 원격 접속(Remote SSH 등)에서는 확장이 원격 호스트에서 실행되므로 그쪽의 Ollama와 파일을 사용합니다.
- 대화 기록은 작업 폴더별로 VS Code 저장소에 최근 40개까지 보관합니다. **이전 대화**에서 지울 수 있습니다.
- 대화가 컨텍스트 한도에 가까워지면 오래된 도구 출력을 줄이고, 그래도 부족하면 앞부분을 요약으로 바꿉니다.

## 개발

```bash
npm install
npm run compile      # src/*.ts → out/
npm test             # 도구·Ollama 클라이언트 점검 (모델 없이 실행)
npm run package      # ollama-side-<버전>.vsix 생성
```

실제 모델로 에이전트 루프를 돌려 보려면 `node test/live-agent.js <모델> ask <작업 폴더> '<요청>'`을 씁니다. 권한 확인은 자동으로 허용하므로 버려도 되는 폴더에서 실행하세요.

F5로 확장 개발 창을 엽니다.

| 파일 | 역할 |
|---|---|
| `src/extension.ts` | 활성화, 명령 등록 |
| `src/chatView.ts` | 웹뷰 뷰, 모델·모드·대화 기록·편집기 컨텍스트 |
| `src/agent.ts` | 에이전트 루프, 권한 확인, 컨텍스트 요약 |
| `src/tools.ts` | 도구 구현 |
| `src/ollama.ts` | Ollama HTTP 클라이언트 |
| `src/prompt.ts` | 시스템 프롬프트, 슬래시 명령 |
| `src/sessions.ts`, `src/diff.ts` | 대화 저장, 줄 단위 diff |
| `media/chat.{html,css,js}` | 웹뷰 화면 |
