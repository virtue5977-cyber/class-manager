# Watson (담임업무) — Claude Code 작업 안내

담임교사용 학급 관리 앱. Windows 휴대용 exe(Electron) + 화면(React 18/TS/Vite).
대화·답변은 **한국어**로 한다.

## 명령
- 시험: `npx vitest run` 와 `WATSON_VAULT_TEST=1 npx vitest run` (두 모드 모두 통과해야 함)
- 타입·빌드: `npm run build` (tsc 포함)
- 브라우저 연기 시험: `node scripts/vault-browser-smoke.mjs`, `node scripts/sync-browser-smoke.mjs`
- exe: `npm run dist:win` (Windows에서)

## 구조
- `src/lib/db` Dexie 스키마 + vault 미들웨어(AES-256-GCM, @noble) — 학생 자료는 PC 안에서 암호화
- `src/lib/sync` 구글 드라이브 여러 PC 동기화(1.0.2): tables/hash/merge/wsync/driveStore/state/syncOnce/enable/runner/queue
- `src/lib/ai` AI 지시문(`defaults.ts` 기본값, `prompts.ts` 버전 저장), 이름 가리기(`mask.ts`)
- `electron/` main·preload·googleApi·updateCore. preload는 sandbox라 `electron` 말고 require 금지(`src/lib/desktop/preloadSandbox.test.ts`)
- `docs/superpowers/specs`, `docs/superpowers/plans` 설계·계획 문서

## 꼭 지킬 것
- 학생 자료 보안 동작은 현 상태 유지. 학생 자료는 로컬에만, 공개 저장소에 올리지 않는다. 선생님이 준 양식·명단 파일은 커밋하지 않는다.
- AI로 보내기 전 이름은 가린다(`maskText`). 화면 캡처·시험은 가상 자료만.
- 암호화 안 된 `meta`·`sync_rows`에는 id·시각·HMAC·정해진 오류 코드만.
- 업데이트 서명 개인 키는 저장소에 넣지 않는다. 명령줄 경로로만 쓴다.
- 화면만 바꾸는 업데이트에서는 exe(main) API를 새로 만들 수 없다. 1.0.1 exe(SHELL 7)에 있는 것만 쓴다:
  `google.{status,login,logout,api,uploadResumable,download}`, `vault.{status,unlockDpapi,readBackup,store,reset}`, `file.saveAs`, `bundle.alive`, `app.onBeforeClose`, `device:info`.
  드라이브 허용 주소: `/drive/v3/files`, `/drive/v3/files/<id>`, `upload/drive/v3/files[/<id>]`.

## 배포(화면 업데이트)
1. `package.json` 버전 올리기 → `npm run build`
2. `MIN_SHELL=7 node scripts/publish-update.mjs <개인키.pem> <updates 브랜치 작업 폴더> "설명"`
3. updates 브랜치에 `bundle-<버전>.zip`, `update.json` 커밋(이전 묶음은 지움) → push
4. 작업 브랜치를 main에 합치기. 배포 전 사용자에게 꼭 묻는다.

## 현재 상태 (2026-12-31)
- 다음 순서와 예상 문제(추천안, 사용자 선택 대기): `docs/superpowers/plans/2026-12-31-watson-roadmap.md`
- 새 exe 1.1.0(SHELL 8: 새 학년도·노트로 쓰는 가벼운 문서·예비 키) 설계, 승인 대기: `docs/superpowers/specs/2026-12-31-watson-1-1.md`
- main = 1.0.2(드라이브 동기화) 배포됨. 작업 브랜치 `claude/mask-gaps`(1.0.3, 배포 전: 서명 개인 키가 있는 곳에서 배포해야 함).
- 1.0.3 내용: AI로 보내기 전 가리기 보강(주소·계좌·외국인등록번호·띄어 쓴 이름·안심번호), 동기화 오류 '자세히'와 권한·막힘·60MB·시간 초과 안내.
- **열린 일**
  1. 동기화 오류: 첫 PC에서 "동기화 중 오류가 났습니다. 잠시 뒤 다시 하세요."(코드 `unknown`). 드라이브 API는 켜져 있음. 원인 미확인.
     → 1.0.3에 오류 '자세히'(HTTP 상태·구글 reason 또는 exe 메시지, 메모리에만)를 넣었다. 배포 뒤 첫 PC의 '자세히' 글로 원인을 확인한다.
  2. AI 지시문 개편(반성문·명령문·문자·누가기록·조례종례): 구상안 A(같은 6칸 틀)/B(상황별)/C(A+앱 검사, 추천) 제안, 선택 대기.
     질문도 대기: 반성문 학년, 조례종례·문자 포함 여부. 사용자가 고친 지시문은 기본값이 바뀌어도 유지되므로 "새 기본 지시문으로 바꾸기" 안내를 같이 넣을 것.
  3. 미룬 작은 문제: 첨부 다운로드가 계속 실패하면 상태가 오류로 남음, PinGate 시작 시 fail-closed 시험 없음 등.
