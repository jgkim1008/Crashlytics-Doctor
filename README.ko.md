# Crashlytics-Doctor

[English](./README.md) | **한국어**

여러 모바일 프로젝트의 크래시를 **읽기 전용**으로 분석하는 CLI입니다. Firebase MCP
서버로 Crashlytics 이슈를 가져와, **Antigravity CLI (agy)** 로 해당 로컬 레포를
탐색한 뒤, 근본 원인 진단과 수정 제안을 반환합니다. **여러분의 코드는 절대
수정하지 않습니다.**

> 백엔드 변천사: Claude Agent SDK → Gemini CLI → agy (2026-06-18 Google이 개인
> 계정 대상 Gemini CLI를 중단한 이후). 백엔드가 바뀌어도 `src/agent.ts`만
> 교체되며, 나머지는 엔진에 종속되지 않습니다.

## 구조

```
~/repos/
├─ <대상 레포들>            ← 진단 대상 (읽기 전용)
└─ crashlytics-doctor/     ← 이 도구
     ├─ config/projects.yaml   # 레지스트리: Firebase → 레포 → 플랫폼
     ├─ contexts/               # 공용 + 레포별 진단 지식
     └─ src/
```

## 설정

```bash
npm install

# 프로젝트 등록 (projects.yaml은 gitignore 대상 — 실제 Firebase 프로젝트 id와
# 로컬 레포 경로가 들어가므로 커밋되지 않습니다)
cp config/projects.example.yaml config/projects.yaml

# Antigravity CLI (기본 `agy` 백엔드) — 무료 Google 계정 로그인으로 사용 가능
curl -fsSL https://antigravity.google/cli/install.sh | bash   # ~/.local/bin/agy 설치
agy      # 최초 실행: Google로 로그인한 뒤 종료

# (선택) Claude Code — agy 대신 `claude` 백엔드를 쓸 때만 필요
npm install -g @anthropic-ai/claude-code
claude   # 최초 실행: 로그인

# Crashlytics MCP 인증
npm install -g firebase-tools
firebase login
```

## 백엔드: agy vs claude

진단은 **교체 가능한 에이전트 백엔드** 위에서 돌아갑니다. 이슈 조회(`list`,
`issues`, `diagnose --top`)는 이 백엔드를 쓰지 않습니다 — 해당 경로는 Crashlytics
MCP 서버를 직접 호출하며 항상 무료입니다.

| 백엔드 | 런타임 | 비용 | 읽기 전용 보장 |
| --- | --- | --- | --- |
| `agy` *(기본값)* | Antigravity CLI | 무료 Google 계정 쿼터 | 프롬프트로 강제 |
| `claude` | Claude Code (`claude -p`) | 본인 Claude 플랜 | `--allowedTools Read,Grep,Glob,mcp__crashlytics` (Bash/Edit/Write 자동 거부) |

선택 우선순위: CLI `--backend` > `projects.yaml`의 `backend:` > 기본값 (`agy`).

```bash
npm run dev -- diagnose <project> <issue-id> --backend claude   # 이번 실행만
npm run dev -- diagnose <project> <issue-id> --backend agy
```

또는 `projects.yaml`에 기본값을 지정하세요 (`backend: claude`). `--model`은 활성
백엔드에 맞춰 매핑됩니다: agy는 agy 모델명(`"Claude Sonnet 4.6 (Thinking)"`),
claude는 별칭 / 전체 id(`opus`, `claude-opus-4-8`).

## 사용법

```bash
npm run dev -- list                       # 등록된 프로젝트 목록
npm run dev -- issues <project>           # 상위 크래시 (이슈 id 선택용) — agy 쿼터 소모 없음
npm run dev -- issues --all --top 5       # 등록된 모든 프로젝트를 한 번에 조회
npm run dev -- issues <project> --top 20 --type fatal,nonfatal --days 14
npm run dev -- diagnose <project> <issue-id> --out ./reports
npm run dev -- diagnose <project> --top 3 --out ./reports   # 상위 N개 자동 선택 후 진단
npm run dev -- diagnose --all --top 2 --out ./reports       # 모든 프로젝트의 상위 N개 진단
# 도구 승인 대기로 실행이 멈출 때만 사용:
npm run dev -- diagnose <project> <issue-id> --skip-permissions
```

### 인터랙티브 대체 방법 (헤드리스 print 모드가 출력을 누락할 때)

일부 agy 버전은 print 모드(`-p`)에서 stdout을 누락합니다 — 실행은 종료 코드 0으로
끝나지만 아무것도 출력하지 않아, `diagnose`가 "did not produce a valid report"로
실패합니다. 이럴 때는 인터랙티브로 진단하세요:

```bash
npm run dev -- mcp-setup <project>          # agy의 HOME 설정에 crashlytics MCP 설치
cd <repo> && agy                            # 레포에서 agy를 인터랙티브로 실행
# /mcp   → 'crashlytics'가 연결됐는지 확인
npm run dev -- prompt <project> <issue-id>  # 프롬프트 출력 → agy에 붙여넣기
npm run dev -- mcp-setup <project> --teardown   # 끝나면 항목 제거
```

`issues` (및 `diagnose --top`)는 Crashlytics MCP 서버를 stdio로 **직접** 호출합니다
— 결정적(deterministic)이며 agy 무료 쿼터를 쓰지 않습니다. 진단 단계만 agy 쿼터를
소모합니다. 이슈 조회에는 프로젝트의 **Firebase App Id**가 필요하며,
`firebase_list_apps`로 자동 탐색됩니다. 같은 플랫폼의 앱이 2개 이상이면
`projects.yaml`에 `appId:`를 직접 지정하세요.

## MCP 연결 방식 (agy 특이사항)

agy는 전용 `mcp_config.json`에서 MCP 서버를 읽습니다. v1.0.x 기준으로 프로젝트
로컬 설정은 감지되지만 조용히 무시되며, HOME 레벨 파일만 실제로 서버를 띄웁니다.
그래서 Crashlytics-Doctor는 실행하는 동안 `~/.gemini/antigravity-cli/mcp_config.json`
(마이그레이션 이후에는 `~/.gemini/config/mcp_config.json`)에 `crashlytics` 항목을
**병합**했다가, 실행이 끝나면 이전 파일을 그대로 복원합니다. 사용자가 직접 등록한
MCP 서버는 건드리지 않습니다.

## 알려진 agy 주의사항

- print 모드(`-p`)는 모델을 고정합니다 (Gemini 3.5 Flash); 헤드리스에서 모델
  오버라이드가 불가능합니다.
- 일부 agy 버전은 서브프로세스 환경의 print 모드에서 stdout을 누락합니다.
  Crashlytics-Doctor는 이 경우 경고를 띄웁니다 (대안: 레포에서 `agy`를
  인터랙티브로 실행).
- 무료 쿼터는 빡빡하며 여러 Antigravity 표면에서 공유됩니다; `/usage`로 확인하세요.
- 헤드리스 실행은 도구 승인 프롬프트에서 멈출 수 있습니다; `--skip-permissions`로
  우회합니다 (`--dangerously-skip-permissions`에 매핑되므로 되도록 없이 실행하세요).

## 데이터 접근 먼저 확인 (게이트)

```bash
npx firebase-tools@latest mcp --only crashlytics --generate-tool-list
```

그다음 agy 안에서 MCP가 실제로 연결되는지 확인하려면: `cd <repo> && agy` 실행 후
`/mcp` 입력.

## 프로젝트 / 플랫폼 추가

- iOS 프로젝트 추가: `contexts/<project>.md`를 만들고
  (`contexts/_example-project.md`에서 시작) `projects.yaml` 항목을 추가. 코드 수정
  불필요.
- 이후 Android 지원: `src/types.ts`의 `Platform`에 `"android"` 추가,
  `contexts/_android-common.md` 생성, `platform: android`로 등록.
- 레포별 컨텍스트 파일은 gitignore 대상입니다 (비공개 레포를 설명하므로);
  `_` 접두사가 붙은 공용 파일만 커밋됩니다.

## 라이선스

[MIT](./LICENSE)
