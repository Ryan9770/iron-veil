# OPERATION: IRON VEIL

> **설치 없이 웹 브라우저에서 바로 즐기는 AAA급 택티컬 FPS** — Three.js (WebGL2), Rapier3D 물리 엔진, 커스텀 GLSL 볼류메트릭 VFX, 바디캠 광학 포스트프로세싱, Web Audio 프로시저럴 사운드로 구현했습니다.

### **[▶ 무료 웹게임 바로 플레이하기 (GitHub Pages)](https://ryan9770.github.io/iron-veil/)**

![IRON VEIL Title Screen](docs/screenshots/title.png)

---

## 1. 게임 소개 (Game Overview)

**OPERATION: IRON VEIL**은 빗물에 젖은 적대적 2층 세이프하우스 컴파운드를 단독으로 급습하는 **모던 밀리터리 택티컬 FPS**입니다. *Call of Duty: Modern Warfare* 스타일의 빠르고 묵직한 건플레이(ADS 정조준, 반동 제어, 헤드샷 히트마커, 택티컬 스프린트·슬라이드, 워존 스타일 방탄판 시스템)와 *Bodycam* 스타일의 극사실적 흐린 날씨·광각 바디캠 모드를 브라우저 한 장에 담아냈습니다.

### 3단계 전술 작전 구조 (Macro Loop)
1. **PHASE 1 — COURTYARD BREACH (안마당 돌파)**
   중앙 모래주머니 벙커, 콘크리트 저지 배리어, 장갑차(JLTV), 1층 현관에 배치된 라이플맨과 2층 저격수를 제압하며 교두보를 확보합니다.
2. **PHASE 2 — SAFEHOUSE SWEEP (세이프하우스 소탕)**
   2층 발코니, 비계(Scaffolding) 고지대, 서쪽 컨테이너 측면에서 증원되는 적들과 고방호 **Heavy Breacher(중장갑 브리처)**를 격파합니다.
3. **PHASE 3 — FINAL EXTRACTION DEFENSE (최종 탈출 방어)**
   중앙 헬리패드(`LZ ALPHA`)에 붉은 신호탄이 점화되며, 정예 증원군을 막아내고 탈출 구역을 사수하거나 적을 전멸시키면 작전이 완료됩니다.

### 핵심 전투 & 상호작용 요소
- **시그니처 무장 2종 + 파편 수류탄**
  - **M4A1 TACTICAL** (소음기 장착 자동 카빈, EOTech EXPS3 홀로그래픽 조준경, PEQ-15 레이저)
  - **M19 TACTICAL** (반자동 전술 권총, RMR 도트 사이트, 트리튬 아이언 사이트)
  - **M67 FRAG GRENADE** (Rapier3D 강체 물리 탄도·바운스·연쇄 폭발)
- **전술 리스크 & 리워드**
  - **헤드샷 2.4× 배율**: 황금/크림슨 더블-X 히트마커, 금속 *dink* 사운드, `+150 HEADSHOT` 보너스
  - **파괴 가능한 엄폐물 & 연쇄 폭발 드럼통**: 붉은 위험 드럼통 사격 시 화염 폭발과 파편이 주변 적을 일소하며 인접 드럼통을 연쇄 기폭
  - **전술 보급품**: 파괴된 탄약 상자나 적 처치 시 드롭되는 펠리칸 방탄판 케이스(`+Armor`)와 5.56 NATO 탄약통(`+Ammo & Frag`)
  - **방탄판 & 체력 자동 회복**: 100 HP + 100 아머(아머가 피해의 60% 우선 흡수, 엄폐 후 비전투 4.5초 경과 시 체력 회복)
- **실시간 바디캠 모드 (BODYCAM LENS)**
  - 타이틀 또는 일시정지 메뉴(`ESC`)에서 **TACTICAL ↔ BODYCAM** 모드를 즉시 전환할 수 있습니다. 바디캠 모드에서는 광각 어안 왜곡, CMOS 센서 노이즈·미세 샤프닝, 따뜻한 2700K 실내등 색감 보존 그레이딩, 그리고 모든 아케이드 HUD를 숨긴 순수 `REC ● AXON-TAC 04` 바디캠 오버레이로 전환됩니다.

---

## 2. 스크린샷 갤러리 (Round 5 실렌더 캡처)

| 바디캠 모드 (`BODYCAM LENS`) | ADS 홀로그래픽 정조준 (`M4A1`) |
| :---: | :---: |
| ![Bodycam Mode](docs/screenshots/bodycam.png) | ![ADS View](docs/screenshots/ads.png) |

| 교전 사격 & 헤드샷 히트마커 | 볼류메트릭 폭발 & 화광 지면 반사 |
| :---: | :---: |
| ![Combat Fire](docs/screenshots/combat.png) | ![Explosion VFX](docs/screenshots/explosion.png) |

| 모바일 터치 전용 UI (`390×664` 포트레이트) |
| :---: |
| <img src="docs/screenshots/mobile.png" alt="Mobile Portrait HUD" width="320" /> |

---

## 3. 조작법 (Controls)

| 동작 | PC (키보드 & 마우스) | 모바일 (터치) |
| --- | --- | --- |
| 이동 | `W` `A` `S` `D` | 좌측 하단 가상 조이스틱 |
| 시점 회전 | 마우스 이동 (화면 클릭 시 포인터 락) | 빈 화면 드래그 |
| 사격 | 마우스 좌클릭 (또는 `F`) | 우측 대형 발사 버튼 |
| 정조준 (ADS) | 마우스 우클릭 홀드 (또는 `V`) | 우측 ADS 토글 버튼 |
| 택티컬 스프린트 | `Shift` + 전진 | 조이스틱 최대 전진 |
| 앉기 / 전술 슬라이드 | `C` 또는 `Ctrl` (질주 중 슬라이드) | 우측 앉기 버튼 |
| 점프 | `Space` | — |
| 재장전 | `R` | 우측 재장전 버튼 |
| 무기 전환 | `1` / `2` / 마우스 휠 | 우측 `M4/M19` 전환 버튼 |
| 수류탄 투척 | `G` | 우측 수류탄 버튼 |
| 무기 점검 (Inspect) | `I` | — |
| 일시정지 / 바디캠·화질·음소거 | `ESC` | 상단/메뉴 설정 |

> 💡 URL 끝에 `?debug`를 붙이면 `lil-gui` 실시간 노출·FOV·감도·바디캠 튜닝 패널이 활성화됩니다.

---

## 4. 이 게임은 어떻게 만들었는가 (How It Was Built)

이 프로젝트는 **외부 유료 3D 모델(FBX/GLB)이나 외부 오디오 파일(MP3/WAV)을 일절 사용하지 않고**, 순수 코드 기반 프로시저럴 지오메트리·커스텀 GLSL 셰이더·물리 엔진·Web Audio 합성으로 브라우저 환경에서 AAA 비주얼과 60fps급 렌더 예산을 동시에 달성하는 것을 목표로 제작되었습니다.

### 기술 스택 (Tech Stack)
- **3D 렌더링:** `Three.js r184` (WebGL2, ACESFilmicToneMapping, PMREM IBL, 2048px PCF Soft Shadows, EffectComposer + 선택적 HDR UnrealBloomPass)
- **3D 물리 엔진:** `@dimforge/rapier3d-compat` (WASM 기반 1/60초 고정 타임스텝, 캡슐 캐릭터 컨트롤러, 136개 정적 콜라이더, CCD 수류탄 강체, 동적 파괴 파편)
- **언어 & 번들러:** `TypeScript 6` (strict mode) + `Vite 8`
- **오디오:** `Web Audio API` 실시간 프로시저럴 신디사이저 (`src/systems/TacticalAudio.ts`)
- **검증 & QA:** `Playwright` 하드웨어 GPU 헤드리스 Chromium + 커스텀 캔버스 픽셀/예산 분석기

### 핵심 시스템 아키텍처

| 모듈 | 주요 파일 | 구현 핵심 |
| --- | --- | --- |
| **월드 & 건축** | `src/world/CompoundMap.ts`<br>`src/world/LightingRig.ts` | `GeometryBatcher`로 정적 메쉬를 머티리얼별 단일 드로우콜로 병합, `InstancedMesh`로 접지 AO가 구워진 콘크리트 파편·자갈·겨울 수목을 렌더. 2층 세이프하우스 내부 방·계단·2700K 텅스텐 실내등, 등반 가능한 아연도금 비계, 반투명 `"BRUK"` 그물망 펜스, 겹쳐 쌓은 모래주머니, 장갑차 JLTV 구현. |
| **PBR & 젖은 지면 셰이더** | `src/assets/PBRMaterialLibrary.ts` | AI 생성 텍스처 플레이트에서 런타임에 Sobel 노멀맵과 거칠기를 파생. `MainGround`에 `onBeforeCompile`로 **2단계 3-옥타브 FBM 도메인 워프 빗물 웅덩이·동심원 빗방울 파문·하늘/2700K 실내등 반사**를 삽입. 데스크톱 16개 / 모바일 11개 PBR 텍스처로 자동 경량화. |
| **1인칭 건스미스 뷰모델** | `src/entities/WeaponViewmodel.ts`<br>`src/systems/WeaponSystem.ts` | `M4A1`·`M19`·`M67`과 1인칭 팔·전술장갑을 모두 코드로 조형 후 머티리얼별로 병합(활성 드로우콜 10~12개, 텍스처 4개). 45° 챔퍼 듀얼후드 EOTech, 다이얼·QD 클램프, 립스톱 직물 소매, 512px 스티치 장갑, 수학적 `(0, 0)` ADS 정렬, 2차 감쇠 스프링 반동·호흡·재장전·점검 모션 구현. |
| **볼류메트릭 VFX & 바디캠 포스트** | `src/vfx/CombatVfxSystem.ts`<br>`src/vfx/PostPipeline.ts` | 5비트 군용 폭발(HDR 화이트-골드 코어 → `intensity 54` 화광 바운스 라이트 → 컬 노이즈 침식 화염 → 상단 하늘 조명 + 하부 화염 산란이 적용된 숯검정/암갈색 기름 연기 기둥 → 어스 톤 지면 충격 먼지 & 79개 스파크). 5.56mm 실제 비율 회전 탄피, 소음기 전방 화염, 바디캠 광각 어안·색수차·CMOS 그레인·따뜻한 색감 보존 셰이더(모바일은 블룸 패스 자동 바이패스로 렌더타겟 11개 절감). |
| **적 AI & 텔레그래프** | `src/entities/EnemyUnit.ts`<br>`src/systems/EncounterManager.ts` | 3개 병과(Rifleman, Heavy Breacher, 2F Marksman)를 2개 공유 텍스처·4개 공유 PBR 머티리얼·5개 병합 클러스터로 구성. 엄폐 사격, 측면 우회, 폭발 시 엄폐 움츠림(Blast-Flinch), 2층 저격수 프로시저럴 GLSL 아나모픽 스코프 글린트, 지상 펠리칸 방탄판 케이스·탄약통 보급 구현. |
| **CoD HUD & 모바일 터치** | `src/ui/CodHud.ts`<br>`src/styles.css` | MWIII 스타일 방위 컴퍼스, 실시간 전술 레이더, 워존 블루 3분할 방탄판 바, 헤드샷 더블-X 히트마커, 킬피드, 3D 목표 웨이포인트(조준선 중앙 자동 투명화), 순수 바디캠 오버레이, 안전 영역(Safe-Area) 기반 모바일 6버튼 썸 아크 터치 UI. |
| **프로시저럴 오디오** | `src/systems/TacticalAudio.ts` | 총성(소음기 가스 임펄스 + 볼트 기계음), 탄피 튕김, 다층 폭발음(서브베이스 펀치 + 파편 크랙), 헤드샷 금속 *dink*, 피격·재장전·발소리, 흐린 바람 앰비언스를 Web Audio API 노드로 실시간 합성. |

---

### 멀티 서브에이전트 병렬 개발 + 5라운드 혹독 블라인드 비평가 루프

이 게임은 단일 생성으로 끝내지 않고, **파일 소유권이 완전히 분리된 전문 서브에이전트 4~6명을 병렬 투입**한 뒤, 매 라운드가 끝날 때마다 **독립된 혹독 블라인드 비평가(Harsh Blind Visual Critic) 서브에이전트**가 실제 GPU 렌더링 스크린샷과 연속 모션 스트립을 레퍼런스(`bodycam_game.webp` 및 최신 콜 오브 듀티)와 블라인드 대조 채점하는 반복 루프로 완성했습니다.

| 라운드 | 비평가 종합 점수 | 판정 | 핵심 발견 및 해결 내역 |
| :---: | :---: | :---: | --- |
| **Round 1** | `1.35 / 3.00` | HARD REJECT | 초기 플레이어블 빌드. ADS 미정렬, 박스형 장갑, 비눗방울형 폭발, 네온 바이저 적, 드로우콜 1,021·텍스처 87 예산 초과 지적. |
| **Round 2** | `1.57 / 3.00` | HARD REJECT | ADS 정중앙 정렬, 1층 현관 난간, 비계 창문, 모바일 6버튼 UI 해결. 연속 모션 스트립에서 **바닥 콜라이더 누락(플레이어 추락 P0 버그)**과 **뒤집힌 소매 노멀 클리핑** 발견. |
| **Round 3** | `2.02 / 3.00` | REJECT | 바닥 물리 콜라이더·소매 노멀 해결, **데스크톱·모바일 렌더 예산 전 항목 100% 통과** 달성. 과도한 청색 조명·2700K 실내등 실종·사격 VFX 가시성·유령 배너 지적. |
| **Round 4** | `2.53 / 3.00` | REJECT | 2700K 따뜻한 실내등, 젖은 소금·후추 자갈, 바디캠 장갑, 블랙/FDE 건스미스 M4A1, 폭발 화광 지면 반사 구현(10개 중 6개 항목 AAA 통과). 과대 탄피, 우유빛 연기, 밝은 `BRUK` 텍스트, 방탄판 초기 백색 플래시 등 5개 핀포인트 결함 도출. |
| **Round 5** | **`2.79 / 3.00`** | **PASS (AAA WOW GATE CLEARED)** | **전 10개 항목 `2.60~2.95` 통과, 결함 0건, 데스크톱·모바일 예산 100% 통과.** 이어진 Playwright 자동 봇·입력·모바일 QA에서 포인터 락 경계 버그 2건까지 잡아내 `passed: true` 최종 검증 완료. |

### 최종 실측 성능 & QA 지표 (NVIDIA RTX 5070 Ti WebGL2 기준)
- **데스크톱 (`1280×720`)**: Draw Calls `142 / 300` · Triangles `232,434 / 750,000` · Geometries `92 / 300` · Textures `32 / 60` (`withinBudget: true`)
- **모바일 포트레이트 (`390×664`, DPR 1.5)**: Draw Calls `126 / 150` · Triangles `228,162 / 300,000` · Geometries `87 / 200` · Textures `31 / 40` (`withinBudget: true`)
- **Playwright 자동 QA**: 콘솔/페이지/네트워크 에러 `0건`, 데스크톱 전 조작·물리·교전·재투입 통과, 모바일 6버튼 터치 발사·겹침 `0건` 통과

---

## 5. 프로젝트 구조 & 로컬 실행

```text
├── .github/workflows/deploy-pages.yml  # GitHub Pages 자동 빌드·배포 워크플로
├── public/textures/                    # PBR 텍스처 플레이트 & 오버캐스트 스카이박스
├── docs/screenshots/                   # Round 5 실렌더 쇼케이스 스크린샷
├── src/
│   ├── assets/PBRMaterialLibrary.ts    # Sobel 파생 PBR & 젖은 지면/웅덩이 커스텀 셰이더
│   ├── core/                           # EventBus, FpsInput (PC+모바일), Loop, Renderer
│   ├── entities/                       # PlayerController, WeaponViewmodel, EnemyUnit
│   ├── game/Game.ts                    # 메인 오케스트레이터 & 상태/테스트 훅
│   ├── systems/                        # PhysicsWorld, WeaponSystem, EncounterManager, FeelRig, TacticalAudio
│   ├── ui/CodHud.ts                    # CoD MWIII HUD, 바디캠 오버레이, 모바일 터치 UI
│   ├── vfx/                            # CombatVfxSystem (5비트 폭발/사격), PostPipeline (HDR/바디캠)
│   └── world/                          # CompoundMap (2층 세이프하우스/비계/JLTV), LightingRig
├── index.html
├── vite.config.ts                      # 상대 경로(base: './') 정적 호스팅 호환 설정
└── package.json
```

### 로컬에서 직접 실행하기
```bash
npm install
npm run dev       # 로컬 개발 서버 (http://127.0.0.1:5188)
npm run build     # 프로덕션 번들 빌드 (dist/)
npm run preview   # 프로덕션 빌드 로컬 프리뷰 (http://127.0.0.1:4188)
```

---

## 라이선스
MIT License — 자유롭게 플레이하고 소스코드를 참고하실 수 있습니다.
