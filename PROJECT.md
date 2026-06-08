# jagong-api — Project Reference

> **자격증공장 재택근무반** — a remotely managed online study room (원격관리형 독서실)
> for adult Korean exam candidates. NestJS + PostgreSQL + Prisma backend.
> Company: 수험생연구소 · First branch: 망미점 (Busan) · Expanding nationwide.

This is the single source of truth for how the project is structured, the conventions
every file follows, what each module does, and how to fix the things that commonly break.
Keep it open while working in the terminal.

---

## Table of Contents

1. [What the product is](#1-what-the-product-is)
2. [Tech stack](#2-tech-stack)
3. [Folder structure](#3-folder-structure)
4. [How a module is built (the pattern)](#4-how-a-module-is-built-the-pattern)
5. [Conventions (read before writing any code)](#5-conventions-read-before-writing-any-code)
6. [Auth & roles — how it actually works](#6-auth--roles--how-it-actually-works)
7. [The two-step registration flow](#7-the-two-step-registration-flow)
8. [Database schema](#8-database-schema)
9. [Modules & endpoints](#9-modules--endpoints)
10. [Confirmed business rules](#10-confirmed-business-rules)
11. [Setup & commands](#11-setup--commands)
12. [Troubleshooting / common gotchas](#12-troubleshooting--common-gotchas)
13. [Roadmap](#13-roadmap)

---

## 1. What the product is

Students study from home on a fixed daily schedule (시간표) while on webcam. A manager
monitors everyone in a live camera grid. The day is split into periods (교시) separated by
breaks. The core loop:

```
상담 신청 → 결제 → 관리자 회원 등록 → 본인 가입(PIN) → 로그인
→ 대기창(시간표·진행률·다음 종까지) → (종) 작업장 입장 → 캠 공부 + 관리자 모니터링
→ AI 자리비움 감지 시 관리자 알림(출석은 유지) → 휴게 → 다음 교시 반복
```

Supporting features: 휴가 신청 (월차/오전반차/오후반차), 1:1 상담 (전화/화상/문의),
실시간 채팅, 전국 근무현황.

---

## 2. Tech stack

| Layer               | Technology                             | Notes                                       |
| ------------------- | -------------------------------------- | ------------------------------------------- |
| Framework           | NestJS v11 + TypeScript                | `@nestjs/config@^4.0.0`                     |
| Database            | PostgreSQL                             |                                             |
| ORM                 | **Prisma v5.22.0**                     | NOT v7 — some features differ (see gotchas) |
| Auth                | JWT in `Authorization: Bearer <token>` | no cookies                                  |
| Passwords           | 4-digit PIN, bcrypt-hashed             | admin never knows it                        |
| Real-time           | Socket.IO                              | **planned**                                 |
| Video (study room)  | LiveKit or Agora                       | **planned** — decision deferred             |
| Video (1:1 consult) | 3rd-party link (Google Meet/Zoom)      | manager pastes link                         |
| AI seat-detection   | MediaPipe.js (browser)                 | **planned**                                 |
| Deploy              | VPS                                    | later                                       |

Other config facts: `reflect-metadata` imported at top of `main.ts`; tsconfig
`"module": "nodenext"`; Prettier `semi: true, singleQuote: true`; strict ESLint rules off;
use `npm install --legacy-peer-deps` if peer-dep conflicts appear.

---

## 3. Folder structure

```
jagong-api/
├── prisma/
│   ├── schema.prisma          # single source of truth for the DB
│   ├── seed.ts                # 망미점 branch + Admin user + 14-slot timetable
│   └── migrations/
├── src/
│   ├── main.ts                # bootstrap: global prefix 'api' + ValidationPipe
│   ├── app.module.ts          # imports DatabaseModule + ComponentsModule
│   ├── database/
│   │   ├── prisma.service.ts   # extends PrismaClient (onModuleInit connect)
│   │   └── database.module.ts  # global module, exports PrismaService
│   ├── libs/
│   │   ├── dto/               # ALL request/response DTOs live here
│   │   │   ├── auth/   user/   attendance/   branch/
│   │   │   ├── leave/   timetable/   consultation/
│   │   │   ├── chat/        (pending)
│   │   │   └── cam-session/  (pending)
│   │   └── enums/
│   │       └── user.enum.ts   # UserType enum
│   └── components/            # one folder per feature = one Nest module
│       ├── components.module.ts   # registers EVERY feature module
│       ├── auth/
│       │   ├── auth.module.ts  auth.service.ts
│       │   ├── guards/        auth.guard.ts  roles.guard.ts  without.guard.ts
│       │   └── decorators/    auth-user.decorator.ts  roles.decorator.ts
│       ├── users/   attendance/   branch/   leave/
│       ├── timetable/   consultation/
│       ├── chat/         (pending)
│       └── cam-sessions/ (pending)
├── .env                       # gitignored — never commit
├── package.json   tsconfig.json   nest-cli.json   eslint.config.mjs
```

**Two halves to remember:**

- `libs/dto/<feature>/` → the DTOs (`*.input.ts` = request shapes, bare `*.ts` = response shape).
- `components/<feature>/` → the `*.module.ts`, `*.service.ts`, `*.controller.ts`.

Every new feature module must be added to **`components/components.module.ts`** `imports`,
or its routes won't exist.

---

## 4. How a module is built (the pattern)

Every feature follows the same four-file shape. Using `branch` as the template:

**`libs/dto/branch/branch.input.ts`** — request DTOs with `class-validator`:

```typescript
import { IsNotEmpty, IsString, IsOptional } from 'class-validator';

export class CreateBranchInput {
  @IsNotEmpty() @IsString() name: string;
  @IsOptional() @IsString() location?: string;
}
```

**`libs/dto/branch/branch.ts`** — response shape (nullable fields use `?: T | null`):

```typescript
export class BranchDto {
  id: string;
  name: string;
  location?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}
```

**`components/branch/branch.service.ts`** — DB logic, throws Korean errors:

```typescript
@Injectable()
export class BranchService {
  constructor(private readonly prisma: PrismaService) {}
  public async getBranches(): Promise<BranchDto[]> {
    return this.prisma.branch.findMany({ where: { isActive: true } });
  }
}
```

**`components/branch/branch.controller.ts`** — routes, guards, `console.log`:

```typescript
@Controller('branches') // → /api/branches
export class BranchController {
  constructor(private readonly branchService: BranchService) {}

  @Get() // PUBLIC
  public async getBranches() {
    console.log('GET: getBranches');
    return await this.branchService.getBranches();
  }
}
```

**`components/branch/branch.module.ts`** — wires it together:

```typescript
@Module({
  imports: [AuthModule], // needed for the guards
  controllers: [BranchController],
  providers: [BranchService],
})
export class BranchModule {}
```

Then register it in `components.module.ts`.

---

## 5. Conventions (read before writing any code)

**Controllers**

- Only `GET` and `POST`. No `PUT`, no `DELETE`.
- Delete = `POST /delete/:id` → sets `isActive: false` (soft delete).
- Update = `POST /update/:id` (or `POST /update-me`).
- Always `await` service calls.
- Always `console.log('METHOD: methodName')` as the first line.
- Order sections top-to-bottom: **PUBLIC → USER → ADMIN**.

**Services**

- Never return the password — strip it (see `excludePassword` helper in users.service).
- Never hard delete user-owned data — set `isActive: false`. (Config data like
  `Timetable` may be hard-deleted.)
- Hash the PIN with bcrypt on both create and update.
- Count distinct _users_, not raw sessions, for "online" counts.

**DTOs**

- Live in `src/libs/dto/`. Files: `xxx.input.ts`, response `xxx.ts`.
- `class-validator` decorators only. **No `@Field()`** (this is REST, not GraphQL).
- Nullable response fields are `?: string | null` — Prisma returns `null`, and with
  `strictNullChecks` on, `?: string` alone will not compile.

**Code language**

- Code / variables / functions / routes / console logs → **English**.
- Error messages and user-facing text → **Korean** (e.g. `사용자를 찾을 수 없습니다`).
- API routes are English and prefixed `/api` (global prefix set in `main.ts`).

**Enums**

- App-level enums in `src/libs/enums/` (e.g. `UserType`).
- DB enums come from Prisma (`import { Role, LeaveType } from '@prisma/client'`).

---

## 6. Auth & roles — how it actually works

**JWT**

- Header: `Authorization: Bearer <token>`. No cookies.
- Payload: `{ userId, name, role, branchId }`.
- `autoLogin = true` → 30-day expiry; `false` → 7-day.

**The injected `authUser` pattern**
The guards verify the token and attach the decoded payload onto the request as `authUser`.
The `@AuthUser()` decorator reads it back out in the controller:

```typescript
@UseGuards(AuthGuard)
@Get('me')
public async getMe(@AuthUser('userId') userId: string) { ... }
//                  ^ pulls payload.userId off request.authUser
```

> ⚠️ This is why `main.ts` uses `whitelist: true` (see gotchas). Without it, the injected
> `authUser` either leaks into request bodies or gets rejected, breaking everything.

**Three guards**

```typescript
@UseGuards(AuthGuard)                       // must be logged in
@Roles(Role.ADMIN) @UseGuards(RolesGuard)   // must have role(s)
@UseGuards(WithoutGuard)                     // logged in OR not (e.g. login-screen cam count)
```

`RolesGuard` already implies authentication, so you don't stack `AuthGuard` with it.

**Roles:** `ADMIN` (대표/관리자) · `STAFF` (직원) · `MEMBER` (학생, default).

---

## 7. The two-step registration flow

There is **no open sign-up** — it's a payment gate by design:

1. **Admin pre-registers** the student after payment via the 회원등록 form:
   `name + branchId` plus optional `age` (나이), `phone` (전화번호), `examType` (준비자격증),
   `notes` (기타 참고사항). Saved with `password = ''`, `isActive = false`.
2. **Student self-registers**: looks up their pre-created record, sets their 4-digit PIN,
   which activates the account (`isActive = true`).

So `register` matches an existing inactive record and sets the PIN; it does not create a
brand-new user from nothing.

**Duplicate names:** `User` has `@@unique([name, branchId])`, so the same name in different
branches is fine (login carries `branchId`). Same name _within_ one branch is handled
manually by the manager (e.g. `John`, `John1`).

**Login dropdown:** show a 지점 (branch) selector only when more than one branch exists;
auto-select when there's just one.

---

## 8. Database schema

Full schema is in `prisma/schema.prisma`. Summary of models and the constraints that matter:

**Enums:** `Role(MEMBER/STAFF/ADMIN)`, `LeaveType(FULL/MORNING/AFTERNOON)`,
`LeaveStatus(PENDING/APPROVED/REJECTED)`, `DayOfWeek(MON..SUN)`,
`ChatStatus(NEW/NEEDS_CHECK/ANSWERED)`,
`ConsultationStatus(PENDING/CONFIRMED/COMPLETED/CANCELLED)`,
`ConsultationType(PHONE/VIDEO/QUESTION/IMMEDIATE)`.

| Model            | Purpose                           | Key fields / constraints                                                                                                                |
| ---------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Branch**       | Study-room locations              | `name @unique`, `location?`, `isActive`                                                                                                 |
| **User**         | Everyone (students, staff, admin) | `role`, `branchId?`, `age?`, `phone?`, `examType?` (준비자격증), `notes?` (기타 참고사항), `isActive`, **`@@unique([name, branchId])`** |
| **Attendance**   | Per-period presence               | `date @db.Date`, `slot`, `status` (`PRESENT`/`ABSENT`), `markedBy?`, **`@@unique([userId,date,slot])`**                                 |
| **LeaveRequest** | 월차/반차 requests                | `date`, `leaveType`, `reason?`, `status`                                                                                                |
| **FixedLeave**   | Recurring weekly leave            | `dayOfWeek`, `slots Int[]` _(not built yet)_                                                                                            |
| **SpecialLeave** | One-off / recurring special leave | `date`, `slots Int[]` _(not built yet)_                                                                                                 |
| **CamSession**   | One webcam session per period     | `joinedAt`, `leftAt?`, `alertCount`, **`@@unique([userId,date,slot])`**                                                                 |
| **CamAlert**     | A single 자리비움 alert           | `camSessionId`, `alertType`, `detectedAt`, `duration`                                                                                   |
| **ChatMessage**  | Student↔manager messages          | `content`, `status`, `replyId?`, `replyText?`                                                                                           |
| **Consultation** | Booking form submissions          | `name`, `phone`, `consultType`, `status`, `agoraRoomId?` _(reused as meeting link)_                                                     |
| **Timetable**    | The one global schedule           | `slot @unique`, `label`, `startTime`, `endTime`, `duration`, `isBreak`, `messages String[]` — **no branchId, shared by all branches**   |
| **Notification** | Per-user notifications            | `title`, `body`, `type`, `isRead` _(not built yet)_                                                                                     |

> `slot` is the glue: `Attendance`, `CamSession`, and `Timetable` all key off the same
> period number. "출석 4교시" only means something because `Timetable` defines what slot 4 is.

---

## 9. Modules & endpoints

All routes are prefixed `/api`. Legend: 🟢 public · 🔵 user (AuthGuard) · 🔴 admin/staff (RolesGuard).

### Auth + Users — `/api/users` ✅

```
🟢 POST /api/users/login            { name, branchId, password, autoLogin? }
🟢 POST /api/users/register         set PIN on a pre-created record → activate
🟢 GET  /api/users/online-count     distinct online users (login screen)
🔵 GET  /api/users/me
🔵 POST /api/users/update-me
🔴 POST /api/users/pre-register     { name, branchId, age?, phone?, examType?, notes? } → inactive student record
🔴 POST /api/users/staff            create a STAFF user
🔴 GET  /api/users                  list (passwords stripped)
🔴 POST /api/users/update/:id
🔴 POST /api/users/delete/:id       soft delete
```

### Attendance — `/api/attendance` ✅

```
🔵 GET  /api/attendance/me
🔴 POST /api/attendance/mark        upsert on (userId,date,slot) + markedBy
🔴 GET  /api/attendance             filter by date/branch
```

Status is `PRESENT`/`ABSENT` only — **no 지각** (entry is blocked once a period starts).

### Branch — `/api/branches` ✅

```
🟢 GET  /api/branches               active branches (login/register dropdown)
🔴 POST /api/branches               { name, location? }
🔴 POST /api/branches/update/:id
🔴 POST /api/branches/delete/:id    soft delete
```

### Leave — `/api/leaves` ✅

```
🔵 POST /api/leaves                 { date, leaveType: FULL|MORNING|AFTERNOON, reason? }
🔵 GET  /api/leaves/me
🔴 GET  /api/leaves                 filter by status/branch/date
🔴 POST /api/leaves/approve/:id
🔴 POST /api/leaves/reject/:id
```

> Weekly rule (대표님 확정): **3 half-day units per Mon–Sun week** — 월차(FULL)=2 units,
> 반차=1 unit. So 월차1+반차1 or 반차3 (anything ≤ 3). Enforced in `leave.service.ts`.
> not yet enforced.

### Timetable — `/api/timetable` ✅

```
🟢 GET  /api/timetable              the global schedule (frontend needs this)
🔴 POST /api/timetable              { slot, label, startTime, endTime, duration, isBreak?, messages? }
🔴 POST /api/timetable/update/:id
🔴 POST /api/timetable/delete/:id   hard delete OK (config data)
```

### Consultation — `/api/consultations` ✅

```
🟢 POST /api/consultations          { name, phone, examType?, ..., consultType: PHONE|VIDEO|QUESTION|IMMEDIATE }
🔴 GET  /api/consultations          filter by status/type
🔴 POST /api/consultations/update/:id   set status, adminNotes, meetingLink (→ stored in agoraRoomId)
```

> `meetingLink` is the Google Meet/Zoom URL for 1:1 화상상담 — reusing the `agoraRoomId`
> column for now.

### Chat — `/api/chat` ✅ (Q&A; real-time push via Socket.IO later)

```
🔵 POST /api/chat                   { content, category? }
🔵 GET  /api/chat/me
🔵 POST /api/chat/update/:id        { content?, category? }  — student edits own, only while NEW
🔴 GET  /api/chat                   filter by status
🔴 POST /api/chat/reply/:id         { replyText }
🔴 POST /api/chat/status/:id        { status }
```

### CamSession — `/api/cam` ✅ (data layer; live counts via Socket.IO later)

```
🔵 POST /api/cam/join               { slot } → create session, also write Attendance PRESENT
🔵 POST /api/cam/leave              { slot } → set leftAt
🔵 POST /api/cam/alert              { slot, alertType, duration } → CamAlert + alertCount++
🔴 GET  /api/cam/sessions           filter by date/branch
```

---

## 10. Confirmed business rules

These were decided by the 대표님 — build to these, don't re-litigate them:

- **Attendance is auto-recorded**; the manager edits it when needed.
- **No 지각.** Once a period starts, entry is blocked. Students wait on the 대기창 and can
  only enter the 작업장 at the start of a break. So per-period it's just PRESENT/ABSENT.
- **Seat-leaving (AI 자리비움) is an alert to the manager only** — attendance stays PRESENT.
  It lives on `CamSession.alertCount` / `CamAlert`, independent of attendance.
- **Leave displays as 월차 / 오전반차 / 오후반차** (`LeaveType` FULL/MORNING/AFTERNOON),
  shown as an overlay on the attendance view.
- **One global timetable** shared by every branch (no per-branch schedule).
- **Students see each other** in the study room (intentional).
- **Phone is collected at consultation**, then carried into the pre-registered `User`.
- **1:1 video consultation = third-party link** (Google Meet/Zoom) the manager pastes —
  no in-app video for consultations. (The live study-room grid is the only piece that needs
  real video infrastructure.)

---

## 11. Setup & commands

**Environment (`.env`, gitignored):**

```env
DATABASE_URL="postgresql://<user>:<password>@localhost:5432/<dbname>"
JWT_SECRET="<long-random-string>"     # generate your own; never reuse this placeholder
JWT_EXPIRES_IN="7d"
PORT=3000
NODE_ENV=development
```

> ⚠️ **These are placeholders.** Real values live **only** in `.env`, which is gitignored.
> Never commit real secrets — not in `.env`, and not in docs like this one. If a real
> `JWT_SECRET` ever lands in a committed file, rotate it (anyone with it can forge tokens).

**First-time / after schema changes:**

```bash
npm install --legacy-peer-deps       # if peer-dep conflicts
npx prisma generate                  # regenerate the client after editing schema.prisma
npx prisma migrate dev --name <desc> # create + apply a migration
npx prisma db seed                   # 망미점 + Admin(PIN 1234) + 14-slot timetable
```

**Run / verify:**

```bash
npm run start:dev                    # watch mode — check it boots with no DI errors
```

A clean boot (no "Nest can't resolve dependencies" errors) is the smoke test to run before
every commit.

**Seed facts:** the seed creates branch 망미점, one `ADMIN` user, and the 14-slot timetable.
The admin PIN is a **local dev default set in `seed.ts`** — change it via `update-me` after
first login, and use a different admin setup for production.

**Git (working branch = `john`):**

```bash
npm run start:dev          # confirm boot
git status                 # confirm .env is NOT listed
git add .
git commit -m "feat: ..."
git push origin john
```

Branches: `master` = production (never push directly), `dev` = integration, `john` = working.
Repo: https://github.com/studyfactory2/jagong-api

---

## 12. Troubleshooting / common gotchas

Real issues hit on this project and how to fix them:

**App won't boot / "Nest can't resolve dependencies of XService"**
The feature module is missing wiring. Every feature module needs:

```typescript
@Module({
  imports: [AuthModule],          // for the guards
  controllers: [XController],
  providers: [XService],          // ← most common omission
})
```

And the module must be in `components.module.ts` `imports`.

**Prisma error: "Unknown argument `authUser`"**
Caused by a missing `whitelist: true` in the `main.ts` ValidationPipe. The guard injects
`authUser` onto the request; without whitelisting, it ends up in the data passed to Prisma.
Fix `main.ts`:

```typescript
app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true, // strips unknown props (incl. injected authUser) + blocks privilege escalation
    transform: true, // turns query/body into DTO class instances
  }),
);
// Do NOT add forbidNonWhitelisted: true — it rejects the injected authUser and breaks the guard pattern.
```

**TS error: "Type 'string | null' is not assignable to type 'string'"**
Prisma returns `null` for optional columns, and `strictNullChecks` is on. Response DTO fields
must be `?: string | null`, not `?: string`:

```typescript
location?: string | null;   // ✅
```

**500 instead of 401 on a bad/expired token**
Wrap `jwt.verify` in the guards in try/catch and throw `UnauthorizedException`:

```typescript
try {
  request.authUser = this.jwt.verify(token);
} catch {
  throw new UnauthorizedException('인증이 필요합니다');
}
```

**Password leaking in responses**
There is **no global `omit`** in Prisma 5.22 (per-query `omit` exists since 5.16, but not a
global config). Use the private helper in `users.service.ts`:

```typescript
private excludePassword<T extends { password?: string }>(user: T) {
  const { password: _p, ...rest } = user;
  return rest;
}
```

Map every returned user/list through it.

**Login returns nothing / "user not found" for a real user**
`login` filters `isActive: true`. A pre-registered student who hasn't set their PIN yet is
`isActive: false` and won't log in until they self-register. That's intended.

**Migrations out of sync after editing schema**
Run `npx prisma generate` (client types) **and** `npx prisma migrate dev` (DB). Editing
`schema.prisma` alone changes nothing until you migrate.

---

## 13. Roadmap

**Done (backend CRUD — COMPLETE):** Auth · Users · Attendance · Branch · Leave (3-unit
weekly budget) · Timetable · Consultation · Chat · CamSession, plus seed + guards + DTOs.
All nine modules built and wired.

**In progress:**

- Real-time layer — Socket.IO (live 근무현황 counts, 종 alerts, live chat/alert push).

**Then (the big rocks — the actual product):**

1. Wire the leave overlay (월차/반차) into the attendance views.
2. Live study-room video — LiveKit or Agora (self-host likely, for all-day cost + PIPA privacy).
3. AI 자리비움 — MediaPipe (basic rule first, tune thresholds post-launch).
4. Frontend — React + Vite, implementing the 대표님's 10-screen designs against this API.
5. Deploy to VPS.

> The CRUD backend is **done**. Real-time + video + AI + the full frontend are the heavy
> lifts ahead.
