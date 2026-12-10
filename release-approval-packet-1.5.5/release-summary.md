# Release Approval Packet — @flotic/minitok@1.5.5

| 메타 | 값 |
|---|---|
| 생성일 | 2026-12-10 |
| 대상 패키지 | `@flotic/minitok` |
| Manifest 기준 버전 | 1.5.3 (v1.5.3 태그) |
| Manifest commit | `a009337f74dcccabab67b5f6601e748b1b778cd7` |
| 현재 HEAD | `9244f17e9eb46e49bcc9401605c436ebb77a51bb` (manifest 이후 추가 커밋 존재) |
| Manifest tag | v1.5.3 |

> ⚠️ **버전 불일치 주의**: `package.json`은 1.5.3이지만, 승인 패킷 디렉토리는 1.5.5로 명명됨. 다음 릴리스 준비용 패킷으로 해석.

## 1. 검증 결과 요약

| # | Check | 명령 | 결과 | 비고 |
|---|---|---|---|---|
| 1 | benchmark:validate | `npm run benchmark:validate` | ❌ REJECTED | baseline/minitok raw-run JSON 미제공 (정상: 실제 데이터 없음) |
| 2 | community:preview (mcp-directory) | `npm run community:preview -- --platforms mcp-directory` | ✅ PASS | publicationState: local_only, benchmark: not_publishable |
| 3 | Claims to avoid 위반 검사 | Select-String grep | ⚠️ FALSE POSITIVE | `reddit.md:21` "not claiming ... guaranteed correctness" — 부정문으로 정책 준수 |
| 4 | release:manifest:generate | `npm run release:manifest:generate` | ❌ BLOCKED | "HEAD is untagged for v1.5.3" — 태그 필요 |
| 5 | release:manifest (validate) | `npm run release:manifest` | ✅ PASS | 기존 release-manifest.json 유효 |
| 6 | release-verify | `node scripts/release-verify.mjs` | ✅ PASS | "release:verify passed for @flotic/minitok@1.5.3" |

## 2. Evidence 파일 상태

| 파일 | 존재 | 내용 요약 |
|---|---|---|
| `DEMO_EVIDENCE.md` | ✅ | 재현 가능한 dry-run 증거 (1.3.10 기준, 서버 도달 불가로 실작업 차단) |
| `BENCHMARK_EVIDENCE.json` | ✅ | `status: not_run` — 실제 paired 데이터 없음 명시 |
| `release-manifest.json` | ✅ | schemaVersion 1, 전체 파일 해시 포함, approvals: NOT_GRANTED |
| `LAUNCH_CHECKLIST.md` | ✅ | 데모 절차, 증거 요건, 제출 순서, 금지 클레임 목록 |

## 3. Promotion Posts 상태

| 파일 | Placeholder | Claims 위반 | 상태 |
|---|---|---|---|
| `promotion-posts/product-hunt.md` | 없음 | 없음 | ✅ READY (링크만 실제 데모로 교체 필요) |
| `promotion-posts/reddit.md` | 없음 | FALSE POSITIVE (부정문) | ✅ READY |
| `promotion-posts/linkedin.md` | 없음 | 없음 | ✅ READY |
| `promotion-posts/mcp-directory.md` | 없음 | 없음 | ✅ READY |

## 4. 차단 항목 (BLOCKED)

### 4.1 벤치마크 증거 부재
- `BENCHMARK_EVIDENCE.json`이 `not_run` 상태
- **해결**: 실제 paired baseline/minitok 반복 실행 후 `scripts/real-benchmark-validate.mjs` 통과 필요
- **영향**: 성능 클레임 없이 워크플로우/증거 모델만 홍보 가능

### 4.2 릴리스 태그 부재
- `release:manifest:generate`가 "HEAD is untagged for v1.5.3"로 거부
- **해결**: `git tag v1.5.3 && git push origin v1.5.3` 후 재실행
- **주의**: package.json 버전과 태그 일치 확인 필요

### 4.3 Manifest Approvals 미승인
```json
"approvals": {
  "legal": "NOT_GRANTED",
  "support": "NOT_GRANTED",
  "operations": "NOT_GRANTED",
  "publication": "NOT_GRANTED"
}
```
- **해결**: 각 담당자 승인 후 `release-manifest.json` 업데이트

## 5. 금지 클레임 준수 확인

LAUNCH_CHECKLIST.md의 "Claims to avoid" 목록 대비 검사 결과:

| 금지 클레임 | product-hunt | reddit | linkedin | mcp-directory |
|---|---|---|---|---|
| guaranteed correctness | ✅ 없음 | ✅ 부정문으로 준수 | ✅ 없음 | ✅ 없음 |
| universal speedups | ✅ 없음 | ✅ 없음 | ✅ 없음 | ✅ 없음 |
| zero risk | ✅ 없음 | ✅ 없음 | ✅ 없음 | ✅ 없음 |
| deployment proof | ✅ 없음 | ✅ 없음 | ✅ 없음 | ✅ 없음 |
| unattended operation | ✅ 없음 | ✅ 없음 | ✅ 없음 | ✅ 없음 |
| minitok is an AI model | ✅ "not an AI model" 명시 | ✅ "workflow tool" 명시 | ✅ "not an AI model" 명시 | ✅ "not an AI model" 명시 |

## 6. 최종 판정

### 🟡 CONDITIONAL READY

**출시 가능 조건**:
1. 벤치마크 클레임 없이 워크플로우/증거 모델만 홍보
2. 실제 데모 영상/링크를 placeholder 자리에 삽입
3. 각 플랫폼 제출 전 operator 최종 승인

**차단 해제 필요**:
- [ ] v1.5.3 태그 생성 및 push
- [ ] 실제 벤치마크 paired run 데이터 수집 (선택: 성능 클레임 포기 시 생략 가능)
- [ ] legal/support/operations/publication 승인

## 7. 제출 순서 (LAUNCH_CHECKLIST.md 준수)

1. ✅ GitHub에 DEMO_EVIDENCE.md + BENCHMARK_EVIDENCE.json 공개
2. ⏳ Show HN 게시 (GitHub 링크 포함)
3. ⏳ 기술 Reddit 게시 (커뮤니티 규칙 확인 후)
4. ⏳ Product Hunt 리스팅 (데모 링크 포함)
5. ⏳ LinkedIn 공지 (웹사이트 + 문서 링크)
6. ⏳ MCP 디렉토리 제출 (transport/auth/entitlement 문서화 완료 후)

---

**생성 스크립트**: 이 파일은 Phase 8 자동 진단 결과 기반 수동 작성됨
**다음 갱신**: v1.5.3 태그 생성 후 `npm run release:manifest:generate` 재실행
