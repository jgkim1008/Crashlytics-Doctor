# Crashlytics-Doctor 명령어 치트시트

> 모든 명령은 **프로젝트 루트**에서 실행합니다.
> `npm run dev -- ...` 의 `--` 뒤부터가 crashlytics-doctor에 전달되는 인자입니다.

기본 backend/model은 `config/projects.yaml`의 설정을 따릅니다
(`backend: claude`면 본인 Claude 사용량을 씁니다).
이슈 리스팅(`list`/`issues`)은 항상 MCP 직결 경로라 에이전트 비용이 없습니다.

아래 예시의 `my-app-ios`는 `projects.yaml`에 등록한 프로젝트 id로 바꿔 쓰세요.

---

## 1. 등록된 프로젝트 확인

```bash
npm run dev -- list
```

---

## 2. 크래시 이슈 리스팅 (무료 · 진단 안 함)

```bash
# 특정 프로젝트 top 15 fatal 크래시
npm run dev -- issues my-app-ios

# 개수 지정
npm run dev -- issues my-app-ios --top 5

# 타입 필터 (fatal | nonfatal | anr, 콤마로 복수)
npm run dev -- issues my-app-ios --type nonfatal
npm run dev -- issues my-app-ios --type fatal,anr

# 기간 (최근 N일, 1~90)
npm run dev -- issues my-app-ios --days 30

# 모든 프로젝트 한 번에
npm run dev -- issues --all --top 5

# JSON 출력 (파이프/스크립트용)
npm run dev -- issues my-app-ios --json
```

---

## 3. 진단 (diagnose) — 리포트 생성

```bash
# 특정 이슈 진단
npm run dev -- diagnose my-app-ios <issueId> --out ./reports

# 이슈 id 없이 top N 크래시 자동 선택 후 각각 진단
npm run dev -- diagnose my-app-ios --top 1 --out ./reports
npm run dev -- diagnose my-app-ios --top 3 --out ./reports

# 모든 프로젝트에서 top N 진단
npm run dev -- diagnose --all --top 1 --out ./reports
```

리포트는 `./reports/<프로젝트>-<날짜>-<오류파일>.md`로 저장됩니다.
예: `my-app-ios-2026-07-07-CheckoutView.md`
(오류 파일을 특정 못 하면 issueId로, 같은 날 같은 파일이 겹치면 issueId 뒷부분을 붙여 구분합니다.)

### 백엔드 / 모델 오버라이드 (이번 실행만)

```bash
# 무료 agy로 진단
npm run dev -- diagnose my-app-ios --top 1 --out ./reports --backend agy

# claude + 다른 모델
npm run dev -- diagnose my-app-ios --top 1 --out ./reports --model opus
npm run dev -- diagnose my-app-ios --top 1 --out ./reports --model claude-sonnet-4-6

# 승인 프롬프트가 헤드리스에서 멈출 때만 (권한 스킵)
npm run dev -- diagnose my-app-ios --top 1 --out ./reports --skip-permissions
```

---

## 4. 인터랙티브 진단용 보조 명령

```bash
# 진단 프롬프트만 출력 (인터랙티브 세션에 붙여넣기용)
npm run dev -- prompt my-app-ios <issueId>

# agy 인터랙티브 세션용 crashlytics MCP 영구 설치 / 제거
npm run dev -- mcp-setup my-app-ios
npm run dev -- mcp-setup my-app-ios --teardown
```

---

## 5. 빌드된 CLI로 실행 (선택)

```bash
npm run build          # dist/ 생성
npm start -- diagnose my-app-ios --top 1 --out ./reports
```
