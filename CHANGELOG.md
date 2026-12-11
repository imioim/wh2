# 변경 기록

버전 번호는 `주.부.수` 형식입니다.
- 주: 데이터 구조가 바뀌는 큰 변경
- 부: 기능 추가·화면 변경
- 수: 오류 수정

현재 버전은 `public/js/version.js`에 있고, 사이드 메뉴 맨 아래에 표시됩니다.

## v1.2.0 — 2026-12-04
- 상단 메뉴를 왼쪽 사이드 메뉴로 변경 (화면 폭이 좁으면 위쪽 가로 메뉴로 표시)
- 지금 보고 있는 화면의 메뉴 강조 표시
- 사이드 메뉴에 프로그램 버전 표시
- 변경 파일: public/js/app.js, public/css/style.css, public/js/version.js(신규), CHANGELOG.md(신규)

## v1.1.0 — 2026-12-04
- 입출고 내역에 일자별 품목별·거래처별 입고/출고 금액 집계 추가 (일계, 기간 합계)
- 입출고 내역 표에 금액(수량 × 단가) 칸 추가
- 변경 파일: public/js/app.js, public/css/style.css

## v1.0.0 — 2026-12-04
- 첫 배포: 재고 현황, 입고·출고·재고조정, 입출고 내역(엑셀 내려받기), 월별 집계, 거래처·품목·사용자 관리
- Firebase Hosting + Firestore + Authentication, GitHub Actions 자동 배포
