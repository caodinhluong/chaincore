# 03 — Báo cáo công nghệ ChainCore

> Phân tích tại commit `e5c162f`, ngày 2026-12-26. Đường dẫn tính từ gốc dự án `chaincore/`.
> "Khai báo" là phiên bản ghi trong manifest; "Đã cài" là phiên bản đọc từ `node_modules/<gói>/package.json` trên máy phân tích. Báo cáo không nhận định phiên bản nào là mới nhất.

## 1. Bảng công nghệ theo tầng

### 1.1 Backend (`apps/api/package.json`)

| Công nghệ | Khai báo | Đã cài | Dùng để làm gì | Dùng ở đâu |
| :-- | :-- | :-- | :-- | :-- |
| Node.js | `node:22-alpine` (Dockerfile), `node-version: "22"` (CI) | v22.23.2 (máy phân tích) | Runtime | `apps/api/Dockerfile:1`, `.github/workflows/ci.yml:18` |
| TypeScript | `^5.7.3` | 5.9.3 | Ngôn ngữ; build bằng `tsc` trực tiếp | `apps/api/tsconfig.json` |
| `@nestjs/common` | `^11.0.10` | 11.2.15 | Decorator controller, exception, `Logger`, lifecycle hook | `app.controller.ts`, 3 service |
| `@nestjs/core` | `^11.0.10` | 11.2.15 | `NestFactory` | `main.ts:2`, 2 file test |
| `@nestjs/platform-express` | `^11.0.10` | 11.2.15 | HTTP adapter (Express 5.2.1 đi kèm) | Ngầm định qua `NestFactory.create` |
| `pg` | `^8.13.3` | 8.23.1 | Driver PostgreSQL, 2 `Pool` | `db/rls.service.ts:2`, `:296`, `:314` |
| `kafkajs` | `^2.2.4` | 2.2.4 | Admin (tạo topic), producer, consumer | `kafka/kafka.service.ts:2` |
| `reflect-metadata` | `^0.2.2` | 0.2.2 | Metadata cho DI của Nest | `main.ts:1`, test |
| `rxjs` | `^7.8.1` | 7.8.2 | Peer dependency của Nest; mã dự án không import trực tiếp | — |
| `node:crypto` | built-in | — | PBKDF2, HMAC-SHA256, `timingSafeEqual`, `randomBytes` | `engines/auth.engine.ts:1` |
| `vitest` | `^3.0.5` | 3.2.7 | Unit, integration, stress test | `vitest.config.ts`, `*.spec.ts` |
| `@vitest/coverage-v8` | `^3.0.5` | 3.2.7 | Coverage V8 | `vitest.config.ts:8-17` |
| `@types/express` | `^5.0.0` | 5.0.6 | Kiểu `Response` | `app.controller.ts:21`, `sse.service.ts:2` |
| `@types/node` | `^22.10.5` | 22.20.8 | Kiểu Node | — |
| `@types/pg` | `^8.11.11` | 8.23.1 | Kiểu `Pool`, `PoolClient` | `rls.service.ts`, `app.controller.ts:22` |

### 1.2 Frontend (`apps/web/package.json`)

| Công nghệ | Khai báo | Đã cài | Dùng để làm gì | Dùng ở đâu |
| :-- | :-- | :-- | :-- | :-- |
| `next` | `15.1.7` (ghim cứng) | 15.1.7 | App Router, build `output: "standalone"` | `next.config.ts`, `src/app/*` |
| `react`, `react-dom` | `19.0.0` (ghim cứng) | 19.0.0 | UI | `src/components/*` |
| `lucide-react` | `^0.469.0` | 0.469.0 | Icon | `AuthGate.tsx:4`, `ChainCoreConsole.tsx:4-17` |
| `tailwindcss` | `^4.0.9` | 4.3.5 | CSS utility | `src/app/globals.css:1` (`@import "tailwindcss"`) |
| `@tailwindcss/postcss` | `^4.0.9` | 4.3.5 | Plugin PostCSS của Tailwind 4 | `postcss.config.mjs` |
| `typescript` | `^5.7.3` | 5.9.3 | `tsc --noEmit` | `tsconfig.json` |
| `vitest` | `^3.2.7` | 3.2.7 | Unit test helper | `vitest.config.ts` |
| `@playwright/test` | `^1.52.0` | 1.66.1 | E2E trên Chromium | `playwright.config.ts`, `tests/chaincore.e2e.ts` |
| `@types/node`, `@types/react`, `@types/react-dom` | `^22.10.5`, `^19.0.6`, `^19.0.2` | 22.20.8, 19.3.4, 19.3.0 | Kiểu | — |

### 1.3 Hạ tầng (`docker-compose.yml`)

| Thành phần | Image / tag | Vai trò | Dòng |
| :-- | :-- | :-- | :-: |
| PostgreSQL | `postgres:16-alpine` | CSDL chính, RLS | 3 |
| Redpanda | `docker.redpanda.com/redpandadata/redpanda:v24.2.10` | Broker tương thích Kafka | 20 |
| API, Web | Build từ `node:22-alpine` | Ứng dụng | `apps/api/Dockerfile:1`, `apps/web/Dockerfile:1` |
| GitHub Actions | `actions/checkout@v4`, `actions/setup-node@v4`, `ubuntu-latest` | CI | `.github/workflows/ci.yml` |

Lưu ý về khoảng phiên bản: phần lớn dependency backend dùng `^`, nên phiên bản thực tế phụ thuộc `package-lock.json`. Cả Dockerfile và CI đều có đường lùi `npm install` (`apps/api/Dockerfile:4`, `ci.yml:23`), tức bản build có thể không khớp lockfile.

## 2. Đánh giá cách dùng từng công nghệ cốt lõi

### 2.1 NestJS

- **Dùng**: `@Controller`, decorator route, `@Param` + `ParseIntPipe`, `@Query`, `@Body`, `@Headers`, `@Res`, `@HttpCode`, exception chuẩn (`BadRequestException`, `ConflictException`, ...), `OnModuleInit`/`OnModuleDestroy`, DI với `@Inject`.
- **Không dùng**: Guard, Interceptor, Pipe toàn cục, DTO + `class-validator`, `ConfigModule`, module theo tính năng, exception filter, `@nestjs/swagger`, `@nestjs/testing`, `@Sse()` (SSE tự viết bằng `res.write`), `enableShutdownHooks`.
- **Đánh giá**: Nest đang được dùng như một lớp định tuyến mỏng. Xác thực lặp lại bằng `this.requireAuth(headers)` ở đầu 20 handler (`app.controller.ts:53`) thay vì một `AuthGuard`; kiểm tra vai trò là các câu `if` rải rác. Đây không phải cách dùng idiomatic và là nguyên nhân dễ quên kiểm tra (ví dụ `dispute` và `deliver` không có kiểm tra vai trò).
- Do build bằng `tsc` trần với `emitDecoratorMetadata`, mã phải viết `@Inject(RlsDbService)` tường minh; cách này vẫn đúng và giúp test chạy được dưới Vitest (esbuild không phát metadata kiểu).
- **Thay thế hợp lý**: giữ Nest nhưng bổ sung Guard + decorator `@Roles`, `ValidationPipe`, tách module. Fastify adapter hoặc framework nhẹ hơn không giải quyết vấn đề cốt lõi.

### 2.2 PostgreSQL và `pg`

- **Dùng**: RLS (`ENABLE`/`FORCE`, policy `USING`/`WITH CHECK`), GUC tuỳ biến qua `set_config(..., true)`, unique index một phần, `pg_advisory_xact_lock`, `SELECT ... FOR UPDATE`, `INSERT ... ON CONFLICT DO UPDATE`, sequence, `JSONB`, `TRUNCATE ... RESTART IDENTITY CASCADE`.
- **Đúng cách**: transaction-local GUC nằm sau `BEGIN`; tham số hoá toàn bộ; khoá hàng trước khi kiểm tra trạng thái; sắp thứ tự cập nhật để tránh deadlock.
- **Chưa đúng cách**:
  - DDL nhúng trong chuỗi TypeScript và chạy mỗi lần khởi động bằng tài khoản superuser (`rls.service.ts:13-280`, `:308`).
  - Policy không tách theo lệnh và không gắn `TO chaincore_app`; `GRANT` toàn bộ DML trên mọi bảng, kể cả `users` (`:278`).
  - `DOUBLE PRECISION` cho tỉ lệ phí và số lượng; `NUMERIC` phù hợp hơn cho số liệu tài chính.
  - `pg` trả `BIGINT` dưới dạng chuỗi; mã phải rải `Number(...)` khắp nơi (`app.controller.ts:136-137`, `:671-673`) và kiểu phía web khai báo `string` cho tiền (`apps/web/src/lib/api.ts:174-178`).
  - Không đặt `statement_timeout`/`lock_timeout`; pool `max: 25` và `max: 15` cố định trong mã (`:296`, `:314`).
- **Thay thế**: giữ `pg` thuần là hợp lý cho RLS (ORM dễ làm mất kiểm soát transaction). Nên thêm công cụ migration (ví dụ `node-pg-migrate`, Flyway, Atlas) và một lớp query có kiểu (ví dụ Kysely, pgtyped) nếu muốn an toàn kiểu.

### 2.3 Redpanda / `kafkajs`

- **Dùng**: `admin.createTopics` (5 topic, 1 partition, RF 1), `producer.send`, `consumer.subscribe` (`fromBeginning: false`) + `eachMessage`, retry 6 lần (`kafka.service.ts:45-69`).
- **Chưa idiomatic**: producer không bật idempotence; không có schema/phiên bản thông điệp; consumer nuốt lỗi (`:90-92`); offset tự commit bất kể ghi DB thành công hay không; không DLQ; producer và consumer duy nhất ở cùng một process.
- **Thay thế**: outbox trong PostgreSQL + `LISTEN/NOTIFY` cho SSE nếu không có consumer bên ngoài; hoặc giữ Kafka nhưng đẩy qua outbox relay.

### 2.4 Next.js / React

- **Dùng**: App Router với đúng một trang; `"use client"` cho toàn bộ giao diện; `output: "standalone"`; alias `@/*`.
- **Không dùng**: Server Components có dữ liệu, Route Handlers, Server Actions, middleware, `next/font`, `next/image`, `loading`/`error` boundary. Về thực chất đây là một SPA React được đóng gói bằng Next.
- **Đánh giá**: không sai, nhưng Next không mang lại lợi ích nào ngoài tooling. Vite + React cho kết quả tương đương với ít lớp hơn. Nếu giữ Next, có thể tận dụng Route Handler làm BFF để giữ token trong cookie `httpOnly` thay cho `localStorage`.
- Tailwind 4 dùng đúng cách cấu hình tối giản (`@import "tailwindcss"` + plugin PostCSS, không có `tailwind.config`).

### 2.5 Xác thực tự viết

- PBKDF2-HMAC-SHA256 10.000 vòng, khoá 32 byte, định dạng `pbkdf2_sha256$rounds$salt$hex` (`auth.engine.ts:27-33`). Đo trên máy phân tích: một lần băm khoảng 8 ms. Số vòng thấp so với khuyến nghị hiện hành cho PBKDF2; `node:crypto` có sẵn `scrypt` là lựa chọn mạnh hơn mà không cần thêm thư viện.
- JWT HS256 tự ghép (`:68-134`): so sánh chữ ký hằng thời gian, kiểm `exp`, kiểm `role` thuộc tập hợp lệ. Không kiểm `alg` trong header (không gây hại vì luôn tính HMAC), không `iss`/`aud`/`nbf`/`jti`.
- **Thay thế**: `jose` hoặc `@nestjs/jwt` cho JWT; `argon2` hoặc `scrypt` cho mật khẩu.

## 3. Dependency thừa và tuyên bố không có trong mã

| Loại | Mục | Ghi chú |
| :-- | :-- | :-- |
| Khai báo nhưng mã không import | `rxjs` (API) | Là peer dependency bắt buộc của Nest, không phải thừa thật |
| Dùng nhưng không khai báo | `express` (chỉ `import type`) | Có sẵn qua `@nestjs/platform-express`; chấp nhận được |
| README nêu, mã không có | "BOM editor" của HQ (`README.md:52`) | Chỉ có API `PATCH /v1/catalog/bom`; web không có màn hình và `lib/api.ts` không gọi API này |
| README nêu, mã chỉ có một phần | "zero manual tenant WHERE predicates" (`README.md:13`) | Đúng cho 7 bảng có RLS; `supply_order_items` phải lọc tay theo `supply_order_id` |
| Tài liệu lỗi thời | `docs/architecture.md:24-28` liệt kê 3 topic | Mã có 5 topic (`kafka.service.ts:6-12`) |
| Có trong mã, không có trong tài liệu | Biến `KAFKA_DISABLED`, `KAFKA_GROUP_ID`, `CHROMIUM_EXECUTABLE_PATH`, `E2E_BASE_URL` | Xem mục 7 |
| Không tồn tại | ESLint, Prettier, husky, commitlint | Không có cấu hình lint/format nào trong cả hai app; `package.json` không có script `lint` |

## 4. Chiến lược kiểm thử

### 4.1 Các tầng test

| Tầng | File | Số test đếm được | Cần dịch vụ | Kết quả trong phiên phân tích |
| :-- | :-- | :-: | :-- | :-- |
| 1. Unit engine | `apps/api/src/engines/engines.spec.ts` | 11 | Không | **Đã chạy: 11/11 đạt** |
| 2. Unit web | `apps/web/src/lib/__tests__/chaincore.test.ts` | 3 | Không | **Đã chạy: 3/3 đạt** |
| 2. Typecheck | `tsc --noEmit` (web), `tsc -p tsconfig.json --noEmit` (api) | — | Không | **Đã chạy: 0 lỗi ở cả hai** |
| 2. Build web | `next build` | — | Không | **Đã chạy trên bản sao trong thư mục tạm: thành công**, route `/` 10,5 kB, First Load JS 116 kB |
| 3. Integration | `apps/api/tests/integration.spec.ts` | 4 | PostgreSQL 5442, Redpanda 19092 | **Không chạy được**: không có dịch vụ nào lắng nghe ở các cổng này và không được phép dùng Docker |
| 4. Stress | `apps/api/tests/stress.spec.ts` | 3 | như trên | **Không chạy được**, cùng lý do |
| 5. E2E | `apps/web/tests/chaincore.e2e.ts` | 3 | Toàn bộ stack + Chromium | **Không chạy được**, cùng lý do |

Tổng cộng 24 test case trong mã; 14 đã chạy và đạt, 10 chưa kiểm chứng được.

Lệnh đã chạy thật:

```bash
# apps/api
npx vitest run src/engines/engines.spec.ts --coverage --coverage.reportsDirectory=<thư mục tạm>
npx tsc -p tsconfig.json --noEmit
# apps/web
npx vitest run
npx tsc --noEmit --incremental false
# bản sao apps/web trong thư mục tạm, node_modules là symlink
NEXT_TELEMETRY_DISABLED=1 npx next build
```

Kết quả coverage thực đo (chỉ tính `src/engines/**`):

| File | Stmts | Branch | Funcs | Lines | Dòng chưa phủ |
| :-- | --: | --: | --: | --: | :-- |
| Tổng | 97,87% | 90,32% | 94,44% | 97,87% | |
| `auth.engine.ts` | 93,38% | 79,48% | 90% | 93,38% | 24-25, 49-50, 119-120, 132-133 |
| `bom.engine.ts` | 100% | 100% | 100% | 100% | |
| `csv.engine.ts` | 100% | 100% | 100% | 100% | |
| `royalty.engine.ts` | 100% | 100% | 100% | 100% | |
| `supply.engine.ts` | 100% | 94,73% | 100% | 100% | 104 |

Các con số này khớp với README.

### 4.2 Cái gì được phủ

- Công thức BOM, royalty, định giá đơn cung ứng, bảng chuyển trạng thái đơn, escape CSV, băm mật khẩu, ký/kiểm JWT, helper định dạng phía web.
- (Theo mã test, chưa chạy) đọc phân tầng 3 vai trò, STORE ghi vào cửa hàng khác bị 403, vòng đời settle → dispute → pay, vòng đời đơn cung ứng, SSE không lọt sang partner khác, 10 request đồng thời cho settle/pay/deliver, 15 request trộn tenant.

### 4.3 Cái gì không được phủ

- **Coverage chỉ đo 562/2.426 dòng mã API** (khoảng 23%): `vitest.config.ts:10` giới hạn `include` ở `src/engines/**`. `app.controller.ts` (1.005 dòng), `rls.service.ts`, `kafka.service.ts`, `sse.service.ts` không nằm trong số đo, nên "97,87%" không phản ánh độ phủ của toàn bộ backend.
- Ngưỡng coverage 85% không áp cho nhánh (`vitest.config.ts:12-16` chỉ có `lines`, `functions`, `statements`).
- Không có test cho: `PATCH /v1/catalog/bom`; `void`; PARTNER ghi vào cửa hàng của partner khác; STORE gửi `partnerId` giả; các nhánh 400; lỗi Kafka giữa chừng; nhánh `local_fallback`; token hết hạn trên SSE; nộp kiểm kê sau khi nhận hàng.
- Stress test số 3 gửi 15 request đồng thời trên pool tối đa 25 kết nối (`stress.spec.ts:130-156`), nên phần lớn request có kết nối riêng; test này xác nhận kết quả đúng nhưng chưa ép tình huống tái sử dụng kết nối giữa các tenant.
- Không có test component React.
- `apps/api/tests/*.ts` nằm ngoài `tsconfig.json` (`include: ["src/**/*"]`) nên không được typecheck; Vitest không kiểm tra kiểu.

### 4.4 Chất lượng bộ test

- Các test tích hợp trong một file **phụ thuộc thứ tự và chia sẻ trạng thái** (test 3 dùng hoá đơn do chính nó tạo, stress test 2 dùng hoá đơn của stress test 1 — `stress.spec.ts:100-102`).
- E2E không chạy lại được trên cùng dữ liệu: lần hai sẽ gặp hoá đơn `STR-SGN-01` đã `PAID` và mã `SUP-2026-0002` đã tồn tại.
- `beforeAll` gọi `resetAndReseed()` trên database cấu hình sẵn (mặc định là database dev) — chạy test là xoá dữ liệu dev.
- Helper `apiJson`/`login` bị chép lại ở hai file test.

## 5. Build

| Ứng dụng | Lệnh | Chi tiết |
| :-- | :-- | :-- |
| API | `npm run build` → `tsc -p tsconfig.json` | CommonJS, target ES2022, `strict`, decorators; loại `*.spec.ts`; xuất `dist/` |
| API image | `apps/api/Dockerfile` | 2 stage; stage build chạy `npm run test:cov` rồi `npm run build`; stage chạy chép **toàn bộ** `node_modules` (gồm devDependencies) |
| Web | `npm run build` → `next build` | `output: "standalone"` |
| Web image | `apps/web/Dockerfile` | 3 stage; stage build chạy `npm test && npm run typecheck && npm run build`; stage chạy chỉ chép `.next/standalone` và `.next/static` |

Cả hai image chạy bằng user root (không có chỉ thị `USER`), không có `HEALTHCHECK` trong Dockerfile (healthcheck của API khai báo ở compose).

## 6. CI (`.github/workflows/ci.yml`)

Kích hoạt: push lên `main`, tag `v*`, pull request vào `main`.

**Job `unit-and-build`**

1. Checkout, cài Node 22.
2. `apps/api`: `npm ci || npm install` → `npm run test:cov` → `npm run build`.
3. `apps/web`: `npm ci || npm install` → `npm test` → `npm run typecheck` → `npm run build`.

**Job `fullstack-rls-redpanda-stress-e2e`** (chạy sau job trên)

1. `docker compose up -d postgres redpanda`, vòng lặp chờ tối đa 45 giây cho cả hai healthy (`:57-62`).
2. Cài và build API.
3. `npm run test:integration` rồi `npm run test:stress`.
4. Bước E2E (`:78-113`): reseed bằng `node -e` gọi `RlsDbService` từ `dist/`; chạy API nền; cài web, cài Chromium của Playwright, build web, chạy server standalone; chạy Playwright; tắt tiến trình và `docker compose down -v`.

Nhận xét:

- `npm ci || npm install` che giấu trường hợp lockfile lệch.
- Các vòng lặp chờ không báo lỗi khi hết thời gian; nếu dịch vụ không lên, lỗi sẽ xuất hiện muộn ở bước sau với thông báo khó hiểu.
- Bước E2E là một khối shell chạy với `bash -e` mặc định của GitHub Actions: nếu Playwright thất bại, script dừng ngay tại đó, nên ba dòng `EXIT_CODE=$?`, `kill`, `docker compose down -v` (`:110-113`) không chạy. Job vẫn báo đỏ đúng; chỉ phần dọn dẹp bị bỏ qua.
- Không cache `node_modules`/npm, không upload artifact (báo cáo Playwright, `/tmp/api.log`) khi thất bại.
- Không có bước lint, không quét bảo mật dependency, không build/push image.
- API được build hai lần (mỗi job một lần).
- **Chưa xác minh được** workflow này đã từng chạy xanh trên GitHub hay chưa (không truy cập mạng trong phiên phân tích).

## 7. Cấu hình và biến môi trường

| Biến | Mặc định | Đọc ở | Có trong `.env.example` | Ghi chú |
| :-- | :-- | :-- | :-: | :-- |
| `ADMIN_DATABASE_URL` | `postgresql://chaincore:chaincore_dev@localhost:5442/chaincore` | `rls.service.ts:289-291` | Không (compose tự ghép) | Tài khoản superuser |
| `APP_DATABASE_URL` | `postgresql://chaincore_app:chaincore_rls_pass@localhost:5442/chaincore` | `rls.service.ts:292-294` | Không | Mật khẩu trùng với giá trị hard-code trong DDL (`:17`) |
| `AUTO_SEED` | `true` | `rls.service.ts:309` | Có | Chỉ giá trị `false` mới tắt seed |
| `JWT_SECRET` | `chaincore-v2-dev-jwt-secret-change-in-prod` | `auth.engine.ts:24` | Có | Có giá trị mặc định công khai |
| `KAFKA_BROKERS` | `localhost:19092` | `kafka.service.ts:40` | Không | Danh sách cách nhau bằng dấu phẩy |
| `KAFKA_GROUP_ID` | `chaincore-audit-consumer-v2` | `kafka.service.ts:51` | Không | Test đặt giá trị ngẫu nhiên theo thời gian |
| `KAFKA_DISABLED` | `false` | `kafka.service.ts:34` | Không | `true` → luôn dùng `local_fallback` |
| `KAFKAJS_NO_PARTITIONER_WARNING` | — | thư viện `kafkajs` | Không | Tắt cảnh báo partitioner |
| `API_PORT` | `8087` | `main.ts:8` | Có | Trong compose, cổng trong container cố định 8087 |
| `NEXT_PUBLIC_API_URL` | `http://localhost:8087` | `apps/web/src/lib/api.ts:6` | Có | Nhúng lúc build |
| `POSTGRES_USER/PASSWORD/DB/PORT` | `chaincore` / `chaincore_dev` / `chaincore` / `5442` | `docker-compose.yml` | Có | |
| `REDPANDA_EXTERNAL_PORT`, `WEB_PORT` | `19092`, `3003` | `docker-compose.yml` | Có | |
| `E2E_BASE_URL` | `http://127.0.0.1:3003` | `apps/web/playwright.config.ts:15` | Không | |
| `CHROMIUM_EXECUTABLE_PATH` | `/usr/bin/chromium` | `apps/web/playwright.config.ts:4` | Không | Nếu file tồn tại thì dùng Chromium hệ thống |

Giá trị cấu hình nằm cứng trong mã: kích thước pool (15 và 25), TTL JWT 12 giờ, số vòng PBKDF2, heartbeat SSE 15 giây, hằng số advisory lock 77000, ngưỡng 8%/5%/10%/1,5%, MOQ 100, kỳ mặc định `2026-12`, tiền tố `SUP-2026-`.

## 8. Chạy cục bộ

Theo README và Makefile (chưa chạy trong phiên phân tích vì cần Docker):

```bash
cp .env.example .env
make up                 # docker compose up --build -d
# Web: http://localhost:3003   API: http://localhost:8087/health
make test-unit          # không cần dịch vụ
make test-web           # không cần dịch vụ
make test-integration   # cần postgres + redpanda đang chạy; sẽ TRUNCATE dữ liệu
make test-stress        # như trên
make test-e2e           # cần toàn bộ stack; dữ liệu phải ở trạng thái vừa seed
make down               # CẢNH BÁO: kèm -v, xoá volume dữ liệu
```

Chạy không Docker cho API cần tự cung cấp PostgreSQL có user superuser và đặt `KAFKA_DISABLED=true` nếu không có broker. `package.json` của API không có script chạy dev (không `start:dev`, không watch); phải `npm run build && npm start`.
