# 메트릭 확장 설계

날짜: 2026-12-24

## 목표

Express.js-Kusto 프로젝트에 활성화 파일 하나를 추가하면 Prometheus가 읽을 수 있는 `/metrics`가 생긴다.
라우트별 요청 수, 지연 시간, 에러율과 처리 중인 요청 수를 볼 수 있다.

지켜야 할 것:

- 레이블 값의 가짓수에 상한이 있다. 실제 URL 값은 어떤 경로로도 레이블에 들어가지 않는다.
- 기록이 실패해도 응답은 그대로 나간다.
- 엔드포인트는 실수로 공개되지 않는다.
- 코어를 import하거나 수정하지 않는다.

하지 않는 것: 대시보드, 알림 규칙, Pushgateway, 클러스터 워커 합산, WebSocket 트래픽 측정.

## 라이브러리: `@prometheus-io/client`

처음에는 `prom-client`를 쓰려고 했지만 npm에서 지원이 중단됐다("prom-client has been replaced by
@prometheus-io/client"). 같은 라이브러리가 2026-08-24에 Prometheus 하위 프로젝트로 옮겨 가며 이름이 바뀐 것이고,
저장소는 `prometheus/client_js`다. API는 같다.

이 선택으로 **Node 22 이상**이 필요하다(라이브러리의 `engines`). 코어는 Node 20.19 이상을 허용하지만 Node 20은
2026년 4월에 지원이 끝났다. 지원이 끝난 라이브러리를 새 패키지에 넣는 것보다 낫다고 판단했다.

## 라우트 패턴을 어떻게 알아내는가

### 문제

코어는 `rooms/[id]/route.ts`를 `app.use('/rooms/:id', ...middlewares, router)`로 붙인다. 요청 중의
`req.baseUrl`은 `/rooms/42`이고, 마운트 패턴 `/rooms/:id`는 요청 객체 어디에도 없다.

Express 4.22, 5.0, 5.3에서 응답이 끝난 시점의 값을 실측했다.

| 요청 | 상태 | `baseUrl` | `route.path` |
|---|---|---|---|
| `/rooms/42` | 200 | `/rooms/42` | `/` |
| `/rooms/42/boom` (핸들러가 throw) | 500 | `""` | `/boom` |
| `/rooms/42` (폴더 미들웨어가 `next(err)`) | 500 | `""` | 없음 |
| `/RoOmS/42` | 200 | `/RoOmS/42` | `/` |

에러가 나면 Express가 `baseUrl`을 되돌린다. 응답이 끝난 뒤에 `baseUrl + route.path`를 읽으면 정작 가장 중요한
**에러가 다른 라우트에 기록된다.** 대소문자만 바꿔도 `baseUrl`이 달라지므로 고정 경로도 그대로 쓸 수 없다.

### 선택한 방법

`onInit`은 라우트가 붙기 전에 실행된다. 이때 두 가지를 설치한다.

1. **마운트 표식.** 이 앱의 `app.use`를 감싸서, 경로가 있는 마운트마다 앞뒤에 표식 미들웨어를 하나씩 추가한다.
   앞 표식은 "지금 `/rooms/:id` 안"이라고 적고, 뒤 표식은 "빠져나왔다"고 적는다. 원래 인자는 손대지 않는다.
   에러가 나면 Express가 뒤 표식을 건너뛰므로, 폴더 미들웨어에서 난 에러도 그 폴더에 남는다.
2. **매칭 순간 기록.** Express는 라우트가 매칭되면 `req.route = route`를 대입한다. `app.request`에 `route`
   접근자를 정의해 그 순간의 마운트와 라우트를 적어 둔다. `app.request` 확장은 Express 문서가 안내하는 방법이다.

요청이 지나가는 동안에는 본 것을 저장만 한다. 레이블 문자열은 기록하거나 수집할 때 만든다. 그래서 레이블 계산에서 난
예외가 요청으로 번지지 않는다.

레이블 규칙:

| 상황 | `route` 레이블 |
|---|---|
| 라우트가 매칭됨 | 마운트 패턴 + 라우트 경로 (`/rooms/:id/messages`) |
| 폴더 미들웨어가 라우트 전에 응답하거나 실패함 | 마운트 패턴 (`/rooms/:id`), 더 깊은 URL이면 `/rooms/:id/*` |
| 매칭 없음, 또는 코어의 `NOTFOUND` 핸들러 | `unmatched` |
| 라우터 안에 직접 붙인 하위 라우터 | 모르는 구간을 `*`로 표시 (`/rooms/:id/*/detail`) |

`NOTFOUND`는 코어가 `router.all('/{*notFound}')`(0.2.8 이하는 `'*'`)로 등록한다. 기본 템플릿의 루트 라우트에
들어 있어서, 이것을 일반 라우트로 세면 404가 폴더마다 다른 레이블로 흩어진다.

### 쓰지 않은 방법

- **`router` 2.3의 추적 채널(`express.router.request`).** 매칭된 패턴을 공식으로 알려 주고 몽키패치가 없다. 하지만
  Express 4와 `router` 2.2 이하에는 없다. 코어는 0.2.8까지 Express 4였으므로 두 벌을 구현해야 한다. 또 프로세스
  전체의 모든 핸들러 호출에 비용이 붙는다. Express 4 지원을 버릴 때 다시 볼 만하다.
- **응답 시점에 라우터 스택을 다시 매칭.** 매칭을 두 번 하고, Express 5.0의 레이어에는 원래 패턴이 없다.
- **URL에서 숫자나 UUID를 `:id`로 치환.** 추측이다. 이름이나 슬러그가 들어가는 경로에서 상한이 깨진다.

표식의 비용은 개당 약 0.05~0.1µs다. 라우트 폴더 150개에서 가장 마지막에 매칭되는 요청이 약 20µs 늘었다.

## 메트릭

| 이름 | 종류 | 레이블 |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status` |
| `http_requests_in_flight` | gauge | `method`, `route` |

- in-flight에는 `status`가 없다. 처리 중인 요청에는 아직 상태 코드가 없기 때문이다. `route`는 수집하는 순간 요청이
  있는 위치이고, 매칭 전이면 `unmatched`다.
- `method`는 GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS와 `OTHER`뿐이다.
- `status`는 실제로 보낸 코드다. 응답 헤더를 보내기 전에 연결이 끊기면 `499`(nginx 관례)다. Node의 기본값
  200으로 세면 보내지 않은 응답이 성공으로 기록된다. 헤더를 보낸 뒤 끊긴 스트리밍은 보낸 코드를 쓴다.
- 시간은 이 확장의 미들웨어에 들어온 때부터 응답이 끝날 때까지다.

### 응답을 정확히 한 번 세기

`finish`와 `close` 중 먼저 온 것에서 한 번만 센다. 이것만으로는 부족하다. HTTP 파이프라인으로 줄 서 있던 응답은
연결이 끊겨도 **둘 다 오지 않는다**(Node 24에서 실측). 그러면 in-flight가 영구히 어긋나고, 요청 목록도 계속 쌓인다.
그래서 소켓마다 `close` 리스너를 하나 두고 남은 요청을 정리한다. 이 확장에 오기 전에 이미 응답이 끝났거나 연결이 끊긴
요청에도 이벤트가 오지 않으므로 바로 정리한다. 앱이 요청을 `app.handle`로 다시 자기에게 넘기면 같은 요청으로 본다.

in-flight는 증감하지 않고 처리 중인 요청 목록을 수집 시점에 센다. 증감이 어긋날 여지가 없다.

## 엔드포인트 보호

| 설정 | 개발 | 그 밖 |
|---|---|---|
| `token`이나 `allow`가 있음 | 검사를 모두 통과해야 200 | 같음 |
| 둘 다 없음 | 로컬 접속만 200, 나머지 403 | 항상 404, 부팅 경고 |

- **개발은 "`NODE_ENV=development`이고 TypeScript 소스로 직접 실행된 서버"뿐이다**(`process.argv[1]`이 `.ts`).
  `NODE_ENV`만 보면 운영 서버가 열린다. 빌드된 번들에는 `production`이 박히지만 번들 밖의 이 패키지는 `.env`의 값을
  읽고, 코어의 `.env.template`은 `NODE_ENV=development`다. 코어 사본에서 템플릿을 그대로 쓴 운영 빌드가 실제로 열리는
  것을 확인하고 바꾼 규칙이다. `onInit`에 넘어오는 `config`와 `app.get('env')`에는 빌드 여부를 알 방법이 없다.
  잘못 판정해도 닫히고 경고가 나온다.
- **개발에서도 로컬 접속만 받는다.** 개발 서버는 기본으로 `0.0.0.0`에 열린다. 코어의 `/__kusto/metrics`와 같은
  규칙에, 전달 헤더(`X-Forwarded-For` 등)가 있으면 거부하는 조건을 더했다. 같은 컴퓨터의 프록시나 터널을 거치면 모든
  요청이 로컬 주소로 보이기 때문이다.
- `token`과 `allow`를 함께 주면 **둘 다** 통과해야 한다.
- 빈 `token`은 없는 것으로 본다. 개발이 아닌데 `token` 옵션의 값이 비어 있으면 `allow`가 있어도 닫는다. 환경 변수
  누락으로 보호가 약해지는 것을 막는다.
- 토큰은 `Authorization: Bearer`로만 받는다. URL에 넣으면 로그에 남는다. SHA-256 다이제스트끼리
  `timingSafeEqual`로 비교해 길이도 드러나지 않는다.
- `allow`는 정확히 `true`를 돌려줄 때만 통과다. 예외가 나면 거부한다.

엔드포인트는 측정 미들웨어보다 먼저 등록하므로 거부된 요청까지 포함해 자기 자신은 집계되지 않는다.

## API

```ts
// src/app/extensions/metrics.ts
import { metrics } from '@expressjs-kusto/metrics';
export default metrics({ token: process.env.METRICS_TOKEN });
```

`metrics()`가 돌려주는 확장 객체에 `registry`가 있다. 프로젝트는 여기에 자기 메트릭을 등록한다. `Counter`, `Gauge`,
`Histogram`, `Summary`를 다시 내보내므로 라이브러리를 따로 설치하지 않아도 되고 버전이 어긋나지 않는다.

레지스트리는 `metrics()` 호출마다 새로 만든다. 같은 확장이 여러 앱에서 초기화돼도 이름이 충돌하지 않는다. 같은 앱에
두 번 설치하면 이중 집계가 되므로 두 번째는 경고하고 무시한다. 프로세스 메트릭은 타이머를 켜므로 `onInit`에서만 시작한다.
`kusto` CLI가 빌드 중에 활성화 파일을 읽을 때는 켜지지 않는다.

옵션이 잘못되면 `metrics()`가 바로 던지고, 코어가 부팅을 멈춘다.

## 코어의 `/__kusto/metrics`와의 관계

코어의 것은 `kusto monitor` 화면을 위한 JSON 스냅샷이다. 개발 환경의 로컬 접속 전용이고 최근 표본만 가진다. 이 확장은
운영에서 Prometheus가 수집하는 시계열이다. 경로가 다르므로 함께 켤 수 있고, 이 확장의 `path`로 코어의 경로를 고르면 던진다.

## 모듈

| 파일 | 책임 |
|---|---|
| `extension.ts` | `metrics()`. 부품을 조립하고 `onInit`에서 설치 |
| `options.ts` | 옵션 검증과 기본값 |
| `routeTracker.ts` | 마운트 표식, 매칭 기록, `route` 레이블 |
| `httpMetrics.ts` | 메트릭 3종과 요청의 시작·종료 |
| `endpoint.ts` | 접근 검사와 출력 |

## 검증

- 동작 테스트를 Express 4와 5에서 같은 내용으로 돌린다. 앱은 코어와 같은 순서로 조립한다.
- 출력은 Prometheus 텍스트 형식 명세를 따르는 엄격한 파서로 검사하고, Prometheus 공식 Python 파서로 교차 확인한다.
- 빌드한 패키지를 실제 코어의 사본에 설치해 개발 서버와 webpack 번들에서 확인한다. 번들은 패키지를 밖에 두는 경우(코어의
  기본값)와 안에 넣는 경우(모노레포처럼 상위 `node_modules`에 있을 때)를 모두 본다.
