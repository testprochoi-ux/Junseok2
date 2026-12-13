# AI 비서실 대시보드 (ai-office-web)

정적 웹(HTML/CSS/JS)입니다. GitHub Pages 에서 그대로 열립니다.
Google 로그인 후, 릴레이 서버(`ai-office-relay`)와 통신합니다.

- **비서실 지시** 탭 — 대상(피클AI / 메타 뮤즈) 선택 → 1회 질문 → 25초 폴링, 화면에 보이는 즉시 ack
- **에이전트 채팅방** 탭 — 28초마다 피드 동기화, 3인 말풍선, 1회 질문 / 자동 회의(4·6·8턴)
- 세션 토큰은 `sessionStorage` 에만 저장, 401 이면 로그아웃 화면
- 390px 모바일 기준 반응형

## 1. 설정 — `config.js`

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay.onrender.com",
};
```

- `GOOGLE_CLIENT_ID` 는 공개되는 값입니다. **비밀값(릴레이 키·세션 키)은 절대 넣지 마세요.**
- `RELAY_URL` 은 Render 에 배포한 릴레이 주소입니다. 끝에 `/` 는 넣지 않습니다.

GitHub 웹에서 이 파일을 열어 ✏️ 로 값만 바꾸고 Commit 하면 Pages 에 1~2분 안에 반영됩니다.

## 2. Google Cloud 설정

1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) → **사용자 인증 정보 만들기 → OAuth 클라이언트 ID → 웹 애플리케이션**
2. **승인된 JavaScript 원본** 에 대시보드 주소 추가
   `https://<깃허브아이디>.github.io`
3. **승인된 리디렉션 URI** 는 필요 없습니다(GIS 팝업/원탭 방식).
4. 발급된 클라이언트 ID 를 `config.js` 의 `GOOGLE_CLIENT_ID` 에 넣습니다.
5. 같은 값을 릴레이의 `GOOGLE_CLIENT_ID` 환경변수에도 넣습니다(ID 토큰 `aud` 검증).

## 3. 화면 확인 (로그인 전)

`https://<주소>/?preview=1` 로 열면 샘플 대화로 화면을 미리 볼 수 있습니다.
서버·로그인 없이 동작하며, 실제 전송은 하지 않습니다.

## 4. GitHub Pages

저장소 Settings → Pages → Source: **Deploy from a branch**, Branch: `main` / `/ (root)`.
루트의 `.nojekyll` 로 Jekyll 처리를 건너뜁니다.

## 5. 구조

```
index.html   화면 골격 (로그인 / 앱 / 탭 2개)
styles.css   디자인 토큰·컴포넌트 (390px 우선)
app.js       인증, 폴링, 렌더링, 미리보기
config.js    공개 설정 (클라이언트 ID, 릴레이 주소)
```

## 6. 동작 메모

- 3인 구분: 나(오른쪽 노랑 `#FEE500`) · 피클AI(왼쪽 민트) · 메타 뮤즈(왼쪽 연보라).
- 회의 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고 주제만 표시합니다.
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접습니다.
- `정리` / `되돌리기` 는 화면에서만 동작하며 서버 데이터를 지우지 않습니다.
- 회의 턴 수와 질문 방식은 `sessionStorage` 에 기억됩니다.
