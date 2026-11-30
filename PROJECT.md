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
5. [Conventions](#5-conventions)
6. [Auth & roles](#6-auth--roles)
7. [The two-step registration flow](#7-the-two-step-registration-flow)
8. [Database schema](#8-database-schema)
9. [Modules & endpoints](#9-modules--endpoints)
10. [Confirmed business rules](#10-confirmed-business-rules)
11. [External integrations (Kakao / PG / Storage)](#11-external-integrations)
12. [Setup & commands](#12-setup--commands)
13. [Troubleshooting / common gotchas](#13-troubleshooting--common-gotchas)
14. [Roadmap](#14-roadmap)

---

## 1. What the product is

Students study from home on a fixed daily schedule (시간표) while on webcam. A manager
monitors everyone in a live camera grid. The day is split into periods (교시) separated by
breaks. The core loop:

```
상담 신청 → 결제 → 관리자 회원 등록 → 본인 가입(PIN) → 로그인
→ 대기창(시간표·진행률·다음 종까지·공지) → (종) 작업장 입장 → 캠 공부 + 관리자 모니터링
→ 필요 시 관리자가 수동 경고 → 휴게 → 다음 교시 반복
```

Supporting features: 휴가 신청 (월차/오전반차/오후반차), 1:1 상담 (전화/화상/문의),
실시간 채팅, 전국 근무현황, 공지/알림, 종 설정(소리·진동·무음), 주간 작업계획,
멤버십/결제/이용내역, 게시판.

**The 11 member screens:** 1 로그인 · 2 가입상담예약 · 3 작업 대기장 · 4 개인작업실 ·
5 단체작업장 · 6 나의 주간작업계획 · 7 주간학습장 · 8 휴가신청 · 9 게시판 ·
10 1:1 화상상담 · 11 결제/이용내역.

---

## 2. Tech stack

| Layer                | Technology                             | Status / Notes                              |
| -------------------- | -------------------------------------- | ------------------------------------------- |
| Framework            | NestJS v11 + TypeScript                | `@nestjs/config@^4.0.0`                     |
| Database             | PostgreSQL                             |                                             |
| ORM                  | **Prisma v5.22.0**                     | NOT v7 — some features differ (see gotchas) |
| Auth                 | JWT in `Authorization: Bearer <token>` | no cookies                                  |
| Passwords            | 4-digit PIN, bcrypt-hashed             | admin never knows it                        |
| Real-time            | **Socket.IO** (`EventsGateway`)        | **built** — counts, 종, 공지/알림 push      |
| Scheduling           | `@nestjs/schedule`                     | **built** — bell cron + membership cron     |
| 알림톡 (예약확정)    | Kakao Alimtalk via **Solapi**          | **built, stub** (keys pending)              |
| 결제 (PG)            | **토스페이먼츠**                       | **built, stub** (keys pending)              |
| Storage (영수증)     | S3-compatible (Cloudflare R2 / NCP)    | **built, stub** (keys pending)              |
| Video (study room)   | LiveKit                                | **built** — webhook-authoritative lifecycle |
| Video (1:1 consult)  | 3rd-party link (Google Meet/Zoom)      | manager pastes link                         |
| Camera face tracking | MediaPipe.js (browser)                 | visual effects only; no attendance alerts   |
| Deploy               | VPS                                    | later                                       |

Other config facts: `reflect-metadata` at top of `main.ts`; tsconfig `"module": "nodenext"`;
Prettier `semi: true, singleQuote: true`; `npm install --legacy-peer-deps` if peer-dep conflicts.

> **Stub pattern (important):** 알림톡 / PG / Storage all run in **stub mode** when their
> `.env` keys are empty — they log instead of calling the real service, so the whole flow is
> testable today. Optional SDKs (`solapi`, `@aws-sdk/*`) are loaded via a **runtime dynamic
> import with a `: string` specifier**, so the project builds even before they're installed.

---

## 3. Folder structure

```
jagong-api/
├── prisma/
│   ├── schema.prisma          # single source of truth for the DB
│   ├── seed.ts                # 망미점 branch + Admin user + timetable
│   └── migrations/
├── src/
│   ├── main.ts                # bootstrap: global prefix 'api' + ValidationPipe(whitelist,transform)
│   ├── app.module.ts          # imports DatabaseModule + ComponentsModule
│   ├── database/              # prisma.service.ts (global), database.module.ts
│   ├── libs/
│   │   ├── dto/
│   │   │   ├── auth/  user/ (+ prefs.input.ts)  attendance/  branch/
│   │   │   ├── leave/  timetable/  consultation/ (expanded)
│   │   │   ├── chat/  cam-session/
│   │   │   ├── notice/        # notice.input.ts (공지/알림)
│   │   │   └── membership/    # membership.input.ts
│   │   └── enums/
│   └── components/            # one folder per feature = one Nest module
│       ├── components.module.ts   # registers EVERY feature module
│       ├── auth/  users/ (+종설정)  attendance/  branch/  leave/
│       ├── timetable/  consultation/  chat/  cam-sessions/
│       ├── realtime/          # events.gateway.ts + bell.service.ts + realtime.module.ts (built)
│       ├── study-room-entry/  # current-period entry policy + LiveKit enforcement
│       ├── notify/            # alimtalk.service.ts + notify.module.ts (알림톡)
│       ├── notice/            # notice.{module,service,controller}.ts (공지/알림)
│       ├── membership/        # membership.{module,service,controller}.ts + payment-gateway.service.ts + plans.ts
│       └── storage/           # storage.{module,service}.ts (영수증 업로드)
├── .env                       # gitignored — never commit
```

**Two halves:** `libs/dto/<feature>/` (DTOs) + `components/<feature>/` (module/service/controller).
Every new feature module must be added to **`components/components.module.ts`** `imports`,
or its routes won't exist.

---

## 4. How a module is built (the pattern)

Every feature follows the same four-file shape (DTO input + response DTO + service + controller),
wired by a `*.module.ts`, then registered in `components.module.ts`. Service holds DB logic and
throws Korean errors; controller has routes/guards and a `console.log('METHOD: name')` first line.
(Branch is the canonical template — unchanged from the original reference.)

Modules that need to **push over sockets** (e.g. `NoticeModule`, `MembershipModule`) `import`
`RealtimeModule` (which `exports EventsGateway`) and inject `EventsGateway`.

---

## 5. Conventions

**Controllers** — only `GET`/`POST`; delete = `POST /delete/:id` (soft, `isActive:false`);
update = `POST /update/:id`; always `await`; `console.log('METHOD: name')` first; order
sections **PUBLIC → USER → ADMIN**.

**Services** — never return password (`excludePassword`); never hard-delete user data; hash PIN
on create+update; count distinct users for "online".

**DTOs** — in `src/libs/dto/`; `class-validator` only (no `@Field()`); nullable response fields
`?: string | null` (Prisma returns `null`, strictNullChecks on).

**Code language** — code/routes/logs **English**; errors/user text **Korean**. Routes English,
prefixed `/api` (global prefix in `main.ts`).

**Enums** — app-level in `src/libs/enums/`; DB enums from `@prisma/client`.

---

## 6. Auth & roles

**JWT** — `Authorization: Bearer <token>`, no cookies. Payload `{ userId, name, role, branchId }`.
`autoLogin=true` → 30-day, else 7-day.

Guards verify the token and attach `authUser` to the request; `@AuthUser('userId')` reads it.
`main.ts` ValidationPipe must use `whitelist: true` (strips injected `authUser` before it reaches
Prisma/DTOs) and **must NOT** use `forbidNonWhitelisted: true`.

**Three guards:** `AuthGuard` (logged in) · `@Roles(...) + RolesGuard` (role — implies auth, don't
stack with AuthGuard) · `WithoutGuard` (public, logged-in-or-not).

**The Socket.IO gateway also authenticates** with the same JWT from the handshake
(`handshake.auth.token`), joins each socket to room `user:<userId>` and (for staff/admin) `admins`.

**Roles:** `ADMIN` · `STAFF` · `MEMBER` (default).

---

## 7. The two-step registration flow

No open sign-up — payment gate by design:

1. **Admin pre-registers** after payment: `name + branchId` (+ optional `age`, `phone`,
   `examType`, `notes`). Saved with `password=''`, `isActive=false`.
2. **Student self-registers**: matches their inactive record, sets the 4-digit PIN →
   `isActive=true`.

`User` has `@@unique([name, branchId])` (same name OK across branches). Login carries `branchId`;
show a 지점 selector only when >1 branch exists.

The ADMIN pending-registration list uses the same eligibility state as registration. Once the
student sets a PIN and becomes active, that existing user row automatically leaves the list.

---

## 8. Database schema

Full schema in `prisma/schema.prisma`.

**Enums:** `Role(MEMBER/STAFF/ADMIN)`, `LeaveType(FULL/MORNING/AFTERNOON)`,
`LeaveStatus(PENDING/APPROVED/REJECTED)`, `DayOfWeek(MON..SUN)`,
`ChatStatus(NEW/NEEDS_CHECK/ANSWERED)`,
`ConsultationStatus(PENDING/CONFIRMED/COMPLETED/CANCELLED)`,
`ConsultationType(PHONE/VIDEO/QUESTION/IMMEDIATE)`,
**`BellMode(SOUND/VIBRATE/SILENT)`** _(new)_,
**`NoticeLevel(NOTICE/IMPORTANT)`** _(new)_,
**`PaymentStatus(PENDING/PAID/FAILED/CANCELLED/REFUNDED)`** _(new)_.

| Model                         | Purpose                           | Key fields / constraints                                                                                                                        |
| ----------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **Branch**                    | Study-room locations              | `name @unique`, `location?`, `isActive`                                                                                                         |
| **User**                      | Everyone                          | `role`, `branchId?`, `age?`, `phone?`, `examType?`, `notes?`, `isActive`, **`membershipEnd?`** _(new)_, `@@unique([name,branchId])`             |
| **UserPref** _(new)_          | 종 설정 (1:1 to User)             | `userId @unique`, `bellMode`(BellMode), `volume`, `darkMode`, `popup`, `perSlot Json?` (교시별)                                                 |
| **Attendance**                | Per-period presence               | `date @db.Date`, `slot`, `status`, `firstStudyAt?`, `lateSeconds?`, `markedBy?`, `@@unique([userId,date,slot])`                                 |
| **LeaveRequest**              | 월차/반차 requests                | `date`, `leaveType`, `reason?`, `status`                                                                                                        |
| **FixedLeave / SpecialLeave** | recurring / one-off leave (admin) | `slots Int[]` — SpecialLeave is the home for admin 외출/모의/스터디 (#5)                                                                        |
| **CamSession**                | All-day work-room camera binding  | `joinedAt`, `leftAt?`, internal `alertCount`, LiveKit binding fields, `@@unique([userId,date,slot])`                                            |
| **CamAlert**                  | Internal LiveKit recovery state   | durable missing-camera observation; not exposed through public/admin alert APIs                                                                 |
| **StudyRoomEntryGrant**       | Legacy late-entry grant           | retained for rollback compatibility; the current entry policy no longer creates grants                                                          |
| **ChatMessage**               | Student↔manager (게시판 1:1 문의) | `content`, `status`, `replyId?`, `replyText?`                                                                                                   |
| **Consultation**              | 입사상담예약 submissions          | `name`,`phone`,`consultType`,`status`,`agoraRoomId?`(meeting link), **+`age?`,`reason?`,`desiredDate?`,`timeSlot?`** _(new)_                    |
| **Timetable**                 | The one global schedule           | `slot @unique`, `label`, `startTime`, `endTime`, `duration`, `isBreak`, `messages String[]`                                                     |
| **Notice** _(new)_            | 공지 (broadcast)                  | `title`, `body`, `level`(NoticeLevel), `authorId?`, `createdAt`                                                                                 |
| **Notification**              | 알림 (per-user, targeted)         | `userId`, `title`, `body`, `type`, `isRead` — **now used** by NoticeModule + membership cron                                                    |
| **Payment** _(new)_           | 결제/이용내역                     | `userId`, `planMonths`, `amount`, `method?`, `status`(PaymentStatus), `receiptUrl?`(비공개 object key), `periodStart?`, `periodEnd?`, `pgTxId?` |

---

## 9. Modules & endpoints

All routes prefixed `/api`. Legend: 🟢 public · 🔵 user (AuthGuard) · 🔴 admin/staff (RolesGuard).

### Auth + Users — `/api/users` ✅ (+ 종설정)

```
🟢 POST /api/users/login            { name, branchId, password, autoLogin? }
🟢 POST /api/users/register         set PIN on a pre-created record → activate
🟢 GET  /api/users/online-count     distinct online users (login screen)
🔵 GET  /api/users/me
🔵 POST /api/users/update-me
🔵 GET  /api/users/prefs            종 설정 조회 (없으면 기본값)            ← NEW
🔵 POST /api/users/prefs            { bellMode?, volume?, darkMode?, popup?, perSlot? }  (perSlot 부분 병합) ← NEW
🔴 POST /api/users/pre-register     { name, branchId, age?, phone?, examType?, notes? }
🔴 GET  /api/users/pre-registrations pending registration list (pagination/branch/search)
🔴 POST /api/users/staff
🔴 POST /api/users/staff/:id/close-access       ADMIN only; close STAFF access, preserve history
🔴 GET  /api/users                  list (passwords stripped)
🔴 POST /api/users/update/:id
🔴 POST /api/users/delete/:id       soft delete
🔴 GET  /api/users/members/:id/deletion-preview  ADMIN only; impact report, no delete
🔴 GET  /api/users/members/:id/deletion-readiness  ADMIN only; read-only safety checks
🔴 POST /api/users/members/:id/permanent-deletion  ADMIN only; independently cleared, closed members only
🔴 POST /api/users/members/:id/close-access      ADMIN only; close access, no delete
```

#### Permanent member deletion — impact preview only (D1)

`GET /api/users/members/:id/deletion-preview` takes one exact UUID v4. The roles
guard requires an authenticated ADMIN; STAFF and MEMBER are forbidden. Unknown
IDs and non-member targets return the same 404. Inactive, blocked, expired and
pre-registered members can still have history and are included. No name/phone
matching. The successful response is private/no-store.

- `mode: PREVIEW_ONLY`, `executable: false`, `generatedAt`, and `member`
  (ID, name, branch ID, active flag, access status) identify the snapshot.
- `proposedErasure` counts account profiles (including credentials and member
  memo), preferences, study sessions/intervals and stored challenge weeks.
  Ordinary daily and weekly totals are derived, not additional records.
- `finance.disposition: SEPARATE_RETENTION_REVIEW` reports candidates, **not**
  approval to archive or destroy every field or photo. Includes payment counts
  by status, pending / cancelled-or-superseded consultation membership orders
  to reconcile, open admin reviews, refund evidence, retry keys and linked
  membership history. Payments belong to the target directly or via a linked
  consultation when payment.userId is null. Conflicting non-null owners are
  counted separately and excluded from attributed totals. Receipt counts
  distinguish external URLs, Jagong-format upload keys, unclassified values
  and missing references; they do not establish availability or provider
  ownership. No URLs, file keys, financial identifiers, or memo text returned.
- `policyReview` counts other explicitly linked record groups (e.g. attendance,
  leave, challenge history, plans, cam history, consultations, consent, chats
  and attachments). These are **not** erasure instructions. Consent ownership
  conflicts are reported separately. Counts describe named categories, not
  every child row or a total that should be summed across categories.
- `camera` reports database evidence: open sessions (leftAt is null), open
  sessions with a recorded track, any sessions with remaining binding SIDs
  (including closed rows), and open study sessions/intervals. A historical
  binding timestamp alone is not a binding. `NO_SESSION_EVIDENCE` means no open
  camera row or remaining binding, **not** confirmed offline. Provider presence,
  preview connections and outstanding tokens are unknown.
- `blockers` lists observed conditions requiring reconciliation or policy review.
  An empty array is never permission to erase. The unconditional `limitations`
  cover external providers, holds/retention policy, non-linked data, stored files
  and backups. This report does not search free text or attribute staff actions
  on other accounts to the target.

All impact queries share one PostgreSQL REPEATABLE READ, READ ONLY transaction.
No deletion job, audit row, camera disconnect, receipt signing, storage request,
or schema change. The existing soft-deactivation POST is unchanged.

#### Close a staff account's access

For **직원 이용 종료**, send `{ "confirmedStaffId": "<same staff UUID>" }` to
`POST /api/users/staff/:id/close-access`. Only a current ADMIN can close a STAFF
account. The user and past attendance/undo records stay intact. The closure removes
the account from directory reads and denies login, authenticated requests, and new
socket/camera sessions. A retry returns the original actor and timestamp and checks
connections again. If LiveKit cannot confirm eviction, `cameraEviction: "PENDING"`
means camera cleanup will retry; the staff account is already closed.

#### Close a member's access (D2A)

`POST /api/users/members/:id/close-access` requires ADMIN and a JSON body
`{ "confirmedMemberId": "<same UUID v4 as the path>" }`. Unknown IDs and
non-member targets return the same 404. This is a separate operation from
ordinary blocking or D1's read-only preview; it does not authorize a purge.

The target's user row serializes access closure, activation, and new admissions.
One transaction marks the account inactive/blocked and creates a
`MemberAccessClosure` with the member ID, authenticated admin ID and closure time.
Retrying returns the original closure (HTTP 200), not a new timestamp or actor.
Existing accounts have no closure row after migration. There is no reopen endpoint.

Closed accounts cannot sign in, claim a pre-registration, resume access with an
existing Jagong JWT, open a new authenticated socket, or obtain a new workroom
or preview token. The normal admin status and reactivation paths cannot reopen them.
Closure preserves membership dates, payment/receipt records and study history.
This is the endpoint used by **사원현황 → 회원 이용 종료**, after a single
confirmation. Closed members are excluded from both paged and full employee/member
directories and their member counts. The payment ledger still uses the retained
payment and user records: an admin can search the former member by name and view
their payments, refunds and linked receipts. This action never calls permanent deletion.
The response still says `memberDeleted: false`. D2B reports the outcome of a
separate media check after the transaction; closure is never rolled back
because a camera provider cannot be reached.

#### Disconnect closed members' cameras (D2B)

After closure, Jagong asks the gateway to disconnect that user's application
sockets and checks LiveKit for their publisher (exact member UUID) and all
their previews (`preview:<member UUID>:<timestamp>`), across rooms. It does
not match on a display name, infer ownership from metadata, or remove a room.
A `CamSession` row or a participant-left webhook is not proof of absence.

- `cameraEviction: ABSENT_AS_OF` with `cameraVerifiedAt` means a fresh,
  complete provider check found no matching participant. It is an observation,
  not an assertion that an already-issued token can never reconnect.
- `cameraEviction: PENDING` with a null timestamp means absence could not be
  confirmed. Repeating the ADMIN request uses the original closure receipt
  but makes a new camera observation. Missing provider configuration is not
  treated as an empty roster.
- The scheduled sweep uses the permanent closure records to catch missed
  disconnects and late joins after restart. Joined/published webhook events for
  a closed identity go to eviction before the normal camera/study binding path.
  Token lifetime and provider-side revocation behavior are unchanged; an old
  token can briefly rejoin before Jagong observes and removes it.

No member, receipt, payment or past study record is erased by this operation.
The camera roster drops the closed member even when media eviction is pending.
The existing blocked-member study reconciliation still ends open study sessions.

#### Manager camera roster (D2C1)

`GET /api/cam/roster` is the authoritative member list for the manager camera
wall. ADMIN may request all branches or pass `?branchId=<UUID>`. STAFF can
read only their assigned branch; a different requested branch or no assigned
branch is forbidden. Responses are private and not cached.

It returns member ID, name, role, branch ID, display order, creation time,
phone, qualification, region, age and membership end, for the existing card
layout, search and paging. Numbered members come first; ties use creation
time and then ID. The only member exclusion is a permanent access closure:
offline, inactive, expired, and ordinarily blocked members remain. The shared
member directory also excludes permanently closed members; payment and study
history remain intact.

사원현황 opts into this same member order with
`GET /api/users?role=MEMBER&order=directory`. Filtering and sorting happen
before pagination: saved numbers ascending, unnumbered last, then creation time
and ID ascending. The directory appends the `role=STAFF&order=directory` rows
after the members (newest staff first, then ID ascending for ties). Omitting
`order` preserves the existing list behavior. These reads never assign or change 순번.

After the **first committed** closure, all admins and only staff in the
affected branch receive `cam:roster-removed` with `{ userId }`. A member
with no branch notifies admins only. This notification does not wait for or
prove LiveKit eviction. Normal `cam:leave` still only means a change of
presence. A closure retry does not replay roster removal; clients should
refetch the roster on initial load and reconnect to recover missed events.

#### Permanent member deletion — readiness (D3A)

`GET /api/users/members/:id/deletion-readiness` checks one exact member UUID
for ADMIN only. It does not accept a previous preview, a camera result or
an override from the caller. It does not close access, evict, archive or delete.
The separate D1 impact preview remains database-only, with its original contract.

- The response is private/no-store. A read-only repeatable-read snapshot reuses
  D1's blockers (including unsettled payments, conflicting ownership and
  financial/policy review). D3A also requires a permanent closure with consistent
  access flags and checks for actor-side or conflicting study ownership links.
  Ordinary blocking or expiry is not permanent closure.
- If database checks block, the camera is `NOT_CHECKED`. Otherwise, outside
  the transaction, check LiveKit for the publisher and previews without
  disconnecting anyone. A matching participant (`PRESENT`) or inconclusive
  observation (`UNKNOWN`) blocks; only a complete observation can say
  `ABSENT_AS_OF`. A missing configuration or unavailable provider is not absence.
- Both `BLOCKED` and `READY_FOR_FINAL_RECHECK` are non-executable. The latter
  means the implemented checks found no current blocker, not clearance to erase.
  External holds, retention policy, outstanding tokens, files, backups and
  changes after the observations are not ruled out. A future deletion operation
  must re-check ownership, blockers and provider state, independently resolve
  retention, and preserve the durable access-closure protection.

#### Permanent member deletion — guarded transaction (D3B)

This is separate from both ordinary access restriction and permanent access
closure. The endpoint never closes an account implicitly. It requires an ADMIN,
the exact member UUID v4, and
`{ "confirmedMemberId": "<same UUID>", "confirmation": "DELETE_PERMANENTLY" }`.
The confirmation is not a retention waiver. No client-supplied clearance,
preview or provider timestamp can unlock the operation.

- **Default: no erasure.** There is no trusted external-hold/retention reviewer
  connected. The server-side clearance provider returns no approval, so an
  otherwise eligible new request gets 409 `EXTERNAL_RETENTION_CLEARANCE_REQUIRED`.
  The successful path is exercised only with independent, expiring clearance
  bound to the exact member and closure in disposable tests. No payment,
  refund, receipt file, external storage or backup purge is implemented.
- Every new attempt reads D3A afresh and requires observed provider absence.
  The final serializable transaction locks the member, rechecks the admin,
  closure, ownership, and all database blockers and enforces observation and
  clearance freshness. Existing payments, grants, policy-review records, open
  study/camera activity, incomplete provider results, and competing ownership
  cannot be overridden. Only the exact member's eligible completed study
  intervals/sessions, preferences, closure and profile are removed.
- In that same transaction, a minimal `MemberDeletionReceipt` survives the
  profile: opaque member ID, acting admin ID and completion timestamp, with
  no name, contact, financial data or profile FK. Errors roll back *all*
  changes. The original result is recoverable by exact member ID after a lost
  response. HTTP 200 returns only `memberId`, `deletedAt` and status
  (`DELETED` or `ALREADY_DELETED`); a blocked request never creates a receipt.
- After successful erasure, refreshing the existing directory/search/count no
  longer returns the old user. That UUID remains denied by the camera webhook
  and reconciliation sweep for late joins, including preview identities. The
  provider can still briefly accept an old token before it is removed.
  The new migration is required before starting this backend version.

#### One editable memo per member (R4C1)

The admin's member-name / memo / payment-history view reuses `User.notes` as one
current memo per member. It is not `Payment.adminMemo`, a grant memo, a refund memo,
or an adjustment reason. No memo-change history, schema migration, bulk rewrite,
or new table is introduced. Existing notes are returned exactly as stored.

ADMIN-only `GET /api/users/members/:id/memo` returns
`{ userId, notes: string | null, updatedAt }` for one UUID-v4 MEMBER. ADMINs may
manage inactive, blocked, expired, or pre-registered members across branches;
unknown IDs and STAFF/ADMIN targets return Korean 404 errors. The route is not
available to STAFF/MEMBER roles. Malformed IDs return Korean 400 errors.

ADMIN-only `POST /api/users/members/:id/memo` takes
`{ notes: string, expectedUpdatedAt: string }`. Both fields are required; null,
nonstring JSON values, unknown fields, and memos longer than 500 characters are
rejected. Send `updatedAt` from GET unchanged (UTC ISO with milliseconds). Memo
outer whitespace is trimmed on save; empty/whitespace-only text clears to null.
Internal newlines remain. The response adds `changed: boolean` to the GET shape.

A SERIALIZABLE transaction checks the exact MEMBER and compare-and-sets only
`notes` and `updatedAt`. Changing a memo with a stale version returns Korean 409;
even an unrelated profile/membership update can require a fresh read. New memo
versions advance at least one millisecond, including same-millisecond saves. If
the requested normalized memo already equals the stored value, the request is a
successful no-op (`changed: false`), with the current timestamp and no write.
This makes a repeated save safe but is not a stored request receipt or proof of
which admin saved it. A retry after a newer different memo fails stale validation
instead of restoring the old value. Do not replace the version automatically and
retry a stale draft; show the latest memo and let the admin review it first.

Login/registration and own-account read/update responses omit `notes`. Existing
authorized manager lists and admin profile/status responses retain their current
memo fields and branch scopes. The older ADMIN `POST /users/update/:id` remains
compatible, including its unguarded `notes` field; stale-write protection applies
to the dedicated memo route, not legacy profile forms. The frontend follow-up must
use this route for the new editor and coordinate the older form before claiming
all memo edits are guarded. There are no frontend changes in this slice.

No payment rows, financial facts, receipts, refunds, grants, membership dates/access
caches, study records, or existing period-adjustment audits are modified. Manual
payment retries keep their original memo comparison untouched. There are no
socket notifications, access reconciliation, or provider calls on memo save.
Existing period-preview receipts conservatively become stale when `User.updatedAt`
changes; obtain a new preview after a memo save. Memo bodies are not logged by
these routes; ordinary HTTP route/status logging remains.

#### Shared member display number (backend foundation)

ADMIN-only `POST /api/users/update/:id` accepts `displayOrder` for an exact
MEMBER account. Send a JSON integer from `1` through `2147483647` to assign it,
`null` to clear it, or omit the field to preserve it. Numeric strings, booleans,
fractions, and out-of-range values are rejected with Korean validation messages.
Including this field for an ADMIN/STAFF target is rejected; their existing profile
updates without the field still work. Self-profile, registration, and staff-create
inputs do not accept the field.

`User.displayOrder` is nullable and globally unique across branches, not an
auto-incrementing rank. The database unique index arbitrates concurrent writes;
an occupied number returns a Korean 400 error without changing either member.
Keeping the same number is allowed. Clearing releases it for another member.
No other members are shifted or renumbered. Inactive/blocked accounts retain and
reserve their numbers until an admin explicitly clears or changes them.

The separate ADMIN-only `POST /api/users/members/:id/swap-order` action exchanges
two existing numbers. Send `{ direction: "UP" | "DOWN", neighborId, expectedOrder,
expectedNeighborOrder }` using the two displayed member IDs and their saved numbers.
Adjacency is checked against the entire unfiltered open-member roster, not just
one branch or visible page. Staff, closed accounts and unnumbered members cannot
be moved by this action. Both numbers change in one transaction or neither does.
A stale position or neighbor returns 409; refresh before considering a new move
and do not automatically submit another swap after a lost response.

Existing password-stripped user responses (including `/users`,
`/users/members/all`, the update result, and own-account responses) expose the
nullable field; it is admin-writable, not a secret admin-only read field. JWTs,
branch authorization, list ordering/pagination, membership/access rules, camera
presence, and socket behavior are unchanged. This backend-only slice does not
yet render numbers or reorder camera/attendance screens; frontend consumption
is a separate slice.

The Prisma-generated additive migration adds only the nullable column and unique
index. Existing accounts start unassigned (`null`); no backfill or timestamp/data
rewrite is performed. Apply the migration before deploying the matching backend
and generate the Prisma Client locally. Deploy the backend before a frontend
that sends `displayOrder`; the older API rejects this unknown input field. Do not
drop the column/index when rolling back application code.

### Attendance — `/api/attendance` ✅ · Branch — `/api/branches` ✅ · Timetable — `/api/timetable` ✅

`GET /api/attendance/me` accepts either one `date=YYYY-MM-DD` or an inclusive
`from=YYYY-MM-DD&to=YYYY-MM-DD` range of at most 42 calendar days. Attendance
uses PRESENT/LATE/ABSENT/EXCUSED; one global timetable remains authoritative.

For a new manual PRESENT on a member, `POST /api/attendance/mark` returns
`presentUndoId` to the marking ADMIN. Repeating the same mark is not an undo.
The manager attendance list exposes the token only to its owner, including
after reload. To undo, that admin posts `{userId,date,slot,undoId}` to
`/api/attendance/undo-present`. A successful response is `{outcome:"UNDONE",record}`;
`record` is null if the cell is blank. A stale or already consumed token returns
`NOT_CURRENT` without changing attendance. Older and automatic PRESENT rows
are not backfilled. Undo restores a previous manual correction or resolves
automatic attendance from available evidence; it never edits leave or study records.

### Leave — `/api/leaves` ✅ (core; #5 adds cancel/month/admin-events)

```
🔵 POST /api/leaves                 { date, leaveType: FULL|MORNING|AFTERNOON, reason? }
🔵 GET  /api/leaves/me
🔴 GET  /api/leaves                 filter status/branch/date
🔴 POST /api/leaves/approve/:id
🔴 POST /api/leaves/reject/:id
```

> Weekly rule (대표님): **3 half-day units / Mon–Sun** — 월차(FULL)=2, 반차=1 → 월차1+반차1 또는 반차3.
> #5 TODO: `POST /api/leaves/cancel/:id` (미래만), `GET /api/leaves?month=`, admin 외출/모의/스터디 등록.

#### Fixed-leave cancellation: preserved history

`POST /api/leaves/fixed/cancel/:id` keeps its existing ADMIN/STAFF branch
authorization and returns the fixed rule. The first successful cancellation stores
`cancelledFromDate` (first Seoul calendar date no longer covered), `cancelledAt`
(the server timestamp), and `cancelledBy` (authenticated actor), and sets
`isActive=false`. The original start/end dates, periods, reason, and exceptions
are not rewritten. Repeated/concurrent requests keep the first result and do not
reconcile attendance or emit another `leave:updated` event.

The active-rule list excludes cancelled rules. Member calendars, manager date
coverage, and verified-attendance coverage still include a cancelled rule for
dates strictly before its recorded cutoff, honoring its original range and
exceptions. Cancellation only reconciles affected ended automatic periods on the
captured Seoul date when the rule covered that date; earlier dates are not
recomputed. Existing manual attendance decisions and verified study facts keep
their normal authority. Today's automatic leave-based status may change when
coverage is removed, and overlapping leave is reevaluated by the existing engine.
The whole-date exception endpoint uses the same effective rule inside its
transaction: dates before the cutoff remain eligible, dates on/after it do not.

The nullable-column migration does not backfill legacy inactive rules. Rows with
`isActive=false` and no recorded cutoff remain hidden; `updatedAt` is not reliable
cancellation history and must not be used to reconstruct them. Apply the additive
migration before deploying the matching calendar/attendance readers and regenerate
the Prisma Client locally. Older code remains fail-closed for future coverage,
but cannot show this preserved history until the new readers are running.

This slice does not change one-off/special leave, add per-period cancellation,
alter fixed-rule creation, or expose new frontend actions.

#### R5A: audited per-period and selected-date leave cancellation

The new ADMIN-only routes are:

- `POST /api/leaves/members/:userId/cancel-slot` with
  `{ requestId, source: 'LEAVE_REQUEST' | 'FIXED' | 'SPECIAL', sourceId, date, slot }`.
- `POST /api/leaves/members/:userId/cancel-dates` with
  `{ requestId, dates: string[] }` (1–42 distinct calendar dates).

Member/source/request IDs are UUID-v4. Dates are real date-only `YYYY-MM-DD`
values; slots are raw JSON integers referring to actual STUDY timetable IDs,
not displayed ordinal numbers. Unknown fields and implicit string/boolean
coercions are rejected. An active ADMIN is rechecked in the transaction. The
target must be a MEMBER, including inactive/blocked/pre-registered accounts.
Existing STAFF routes and member ownership/today-or-future cancellation rules
are unchanged; these new routes do not grant new STAFF/MEMBER permissions.

`LeaveCancellationOperation` stores a unique request ID, actor/member, kind,
canonical-request fingerprint, requested payload and immutable saved result.
`LeaveRequestSlotCancellation`, `FixedLeaveSlotCancellation` and
`SpecialLeaveSlotCancellation` link concrete source/date/slot exclusions to that
operation. Unique source/date/slot keys prevent duplicate exclusions; restrictive
foreign keys retain linked evidence. They are application-owned append-only
records, not protection against privileged SQL modification. No legacy history
is reconstructed or backfilled.

Partial cancellation preserves original leaveType, reason, slots and rule dates.
It removes only that source's selected occurrence/slot; overlapping leave still
applies. Cancelling the last remaining slot, or all leave on selected dates, uses
the existing whole-occurrence states: normal status CANCELLED, special inactive,
fixed full-date exception. The fixed rule itself continues on other dates. Whole
ordinary cancellations from R5A cannot be resurrected through legacy approval,
even after rejection or timetable changes. Partial normal requests retain their
original FULL=2/half=1 weekly quota and same-day restriction until wholly cancelled.

Selected-date cancellation snapshots only currently applicable concrete sources,
never a permanent member/date blacklist. Empty results are saved too. Identical
saved retries return the original result read-only, before rereading the timetable
or resolving new leave. Changed actor/member/payload reuse returns 409. A new
request fences member activity FIRST in SERIALIZABLE; the receipt, exclusions,
whole-state changes and eligible attendance reconciliation commit together or
roll back together. Bounded uniqueness/serialization retries reread saved results.
Only a new changed commit sends best-effort leave:updated events; notification
failure cannot turn the committed cancellation into an apparent save failure.

Response: `{ operationId, requestId, userId, kind, occurredAt, changed, replayed,
changes: [{ source, sourceId, date, cancelledSlots, wholeOccurrence }] }`.
Preserve the entire original request/ID after an uncertain response. A changed
intent needs a new request ID after the previous outcome has been reconciled.

Calendar/list readers add originalSlots/effectiveSlots/cancelledSlots while keeping
raw source fields. Unified calendar items and attendance coverage use remaining
slots. Ordinary originalSlots is the CURRENT timetable expansion of the original
leaveType, not an invented historical timetable snapshot. MORNING means the first
two chronological STUDY windows; AFTERNOON means the remainder. Break rows do not
count. Fixed occurrences honor both whole-date exceptions and slot exclusions.
Attendance filters exclusions before choosing overlapping coverage, preserving
SPECIAL → ordinary → FIXED precedence and older valid sources.

R5A reconciles only today's affected ended automatic attendance periods, within
the existing finalization checkpoint. Admins may cancel past leave without
recomputing historical attendance. Manual attendance decisions and verified
study remain authoritative; study/session records, payments, challenge history,
grants and membership values are not changed by these actions.

Migration `20261119052645_add_leave_slot_cancellations` was generated with
`npx prisma migrate dev --name add_leave_slot_cancellations --skip-seed --skip-generate`
on a fresh disposable loopback database, followed by explicit Prisma generation.
It adds four empty tables, an enum, indexes and foreign keys only. Apply it before
running the schema-dependent backend in any other environment. The initial R5A
implementation migrated only the disposable database; production is not migrated.

With separate approval on 2026-11-19, the same generated migration was applied to
the verified normal local `localhost:5432/jagong_db` using `prisma migrate deploy`.
The loopback Homebrew PostgreSQL instance, existing migration checksums and exact
pending schema diff were verified first. A private custom-format backup was made
from a consistent snapshot and read back before applying. All 2,150 existing rows
across 38 tables retained matching fingerprints, and the four new tables were
empty. Prisma Client was regenerated; all 57 migrations are applied with zero
schema drift. No reset, seed, production access, commit or deployment occurred.

The backend routes/readers are wired; frontend actions remain R5B. Old clients may
ignore effectiveSlots and still show raw FULL/half-day or special slots, so do not
enable granular actions until compatible calendar/attendance consumers are ready.
R5B maps calendar source LEAVE to LEAVE_REQUEST and coverage source FIXED_LEAVE to
FIXED. Do not roll back to cancellation-unaware readers after recording exclusions.
No frontend changes, new spec files, production access or deployment in this slice.

Local verification: 42 disposable PostgreSQL cases / 209 assertions passed for
partial/whole cancellation, overlapping coverage, immutable original fields,
quota, read-only saved retries, no-op target snapshots, concurrent requests,
rollback after write boundaries and later batch targets, legacy approval guards,
fixed cutoffs, manual/study-backed attendance and historical protection. Migration
fingerprints matched across all 38 pre-existing fixture tables; the four new
tables started empty. All 57 migrations are applied on the disposable target with
zero schema drift. Another 65 isolated HTTP cases / 140 assertions exercised the
real controller, RolesGuard and validation settings with synthetic auth/services.
These are synthetic local checks, not real-provider or production verification.

#### R5C1: ADMIN generic one-off leave applications

`POST /api/leaves/members/:userId/apply` accepts `{ requestId, dates, slots,
reason }`: UUID-v4 request/member IDs, 1–42 unique real YYYY-MM-DD dates,
1–100 unique positive integer STUDY slot IDs from the current timetable, and a
required trimmed reason (raw input at most 500 characters). Unknown fields and
coerced input types are rejected. New applications allow Seoul today/future only;
saved retries remain valid after those dates pass. This is ADMIN-only, including
a live active-ADMIN check on replay, and does not extend STAFF permissions.

Generic admin leave is stored explicitly as SpecialLeaveType.GENERIC, source
SPECIAL, isRecurring=false, with authenticated creator and the member's branch.
It is separate from the ordinary member weekly three-unit quota. Legacy special
creation still accepts only OUTING/MOCK_EXAM/STUDY; legacy whole-source cancel
rejects GENERIC for all roles in favor of R5A's audited date/slot cancellation.
Existing repeating registration/end behavior is unchanged.

LeaveApplicationOperation stores the normalized request/fingerprint, actor and
original response, linked to one new SpecialLeave per selected date. The response
contains operationId/requestId/userId/occurredAt, created source IDs/dates/slots/
reason/type, and replayed. Original retries return that receipt read-only before
checking the current timetable, dates or coverage. Changed intent with the same
ID conflicts; a cancelled source is never re-created or reactivated by retry.

New saves fence the member first in SERIALIZABLE, then atomically validate all
dates, store the receipt and create all sources. Any effective ordinary (including
PENDING), special or fixed overlap rejects the whole batch. Slot exclusions,
fixed cutoffs and whole-date exceptions are respected. Seoul midnight crossings
roll back. Today-only ended automatic attendance reconciliation uses the existing
checkpoint and preserves manual decisions and verified study authority. No
historical attendance, study/session, financial, membership or challenge records
are rewritten. Refresh events are best-effort, only after a new commit.

Attendance coverage now includes SPECIAL before ordinary and FIXED, newest-first
with stable ID tie ordering, retaining original/effective/cancelled metadata.
Only presentation slots lose overlapping precedence. GENERIC attendance uses the
label 휴무. Calendar and R5A cancellation already support its SPECIAL sources.

Migration `20261119065424_add_generic_leave_applications` was generated by
`npx prisma migrate dev --name add_generic_leave_applications --skip-seed --skip-generate`
on a fresh disposable loopback database, followed by explicit `prisma generate`.
It adds one enum value, a nullable source link, an empty receipt table, indexes
and restrictive foreign keys; it contains no history backfill or deletion.
Synthetic pre-existing User/SpecialLeave values retained matching checksums.
The initial R5C1 implementation did not migrate normal local or production
databases. Apply the migration before running this schema-dependent backend
against an unmigrated target.

With separate approval on 2026-11-19, R5C1 was applied to the verified normal
local Homebrew `localhost:5432/jagong_db` using `prisma migrate deploy`. The 57
existing migration checksums and exact pending diff matched before application.
A private, read-verified custom backup was saved at
`/private/tmp/jagong-local-pre-r5c1.fVrEf9/jagong_db.dump` from the same snapshot
as the 42-table / 2,167-row baseline. Prisma Client was regenerated; all 58
migrations are applied with zero drift, and the new receipt table is empty.
All 40 non-attendance tables retained matching checksums, including payments,
membership and study facts. All 1,719 existing Attendance rows matched the backup;
a local API process connected during verification and three new ABSENT rows for
2026-11-19 appeared while the attendance cursor advanced. Those runtime additions
were preserved, not restored away. No reset, seed, production access, commit or
deployment occurred.

R5C2 must add the frontend generic application controls and explicit GENERIC/
SPECIAL types/labels. STAFF attendance click handling must not route SPECIAL IDs
to the legacy fixed-occurrence action; keep generic controls ADMIN-only. Do not
release the new feature before those consumers are compatible. R5C1 changes no
frontend files and creates no spec files, commit or deployment.

R5C1 verification used inline disposable fixtures, not new spec files: 45 HTTP
assertions covered the real controller/roles guard/validation with synthetic auth;
9 independent service cases (32 assertions) covered concurrency, request snapshots,
read-only replay after cancellation/date changes, new-ID reapplication, rollback
and event failures. High contention may return a bounded 409; retrying the exact
original request returns the single saved receipt. Coverage/legacy/attendance
checks included fixed cutoffs/exceptions, ordinary exclusions, unchanged manual/
historical attendance and full User/study-session snapshots. A 42-date batch,
rollback after attendance writes and simulated Seoul midnight also passed.
Build, non-mutating lint, existing Jest, Prisma validation, scoped formatting and
diff checks passed; all 58 migrations were applied with zero drift on the
disposable target. These checks are not production or browser verification.

#### R5D1: durable repeating-leave creation retries

`POST /api/leaves/fixed` keeps its existing ADMIN/STAFF route and branch scopes.
It now optionally accepts a UUID-v4 `requestId`. Omit it for the unchanged legacy
creation/FixedLeave response; a present null, malformed or coerced key is rejected,
never sent down the legacy path. Keyed requests retain raw field types through
validation, normalize UUIDs, trim the reason and sort/deduplicate slots before the
first await. Start/end dates remain the explicitly supplied date-only values
(omitted/null stays null); retries never move them with the clock. Existing
recurrence/range/overlap policies are not redesigned in this slice.

Keyed response: `{ operationId, requestId, userId, occurredAt, replayed,
created: { source: 'FIXED', sourceId, branchId, dayOfWeek, slots, reason,
startDate, endDate } }`. This is immutable evidence of the original creation,
NOT the rule's current active status. Refresh the existing rule/calendar readers
to display its current status. Frontend R5D2 must retain and submit the original
key/payload and understand this response; current no-key frontend calls remain
compatible but do not gain duplicate-retry protection from this backend alone.

`FixedLeaveApplicationOperation` has unique request/rule IDs, restrictive links
to the created rule, target and actor, and the original normalized request,
fingerprint and saved result. No existing rule is backfilled. The application
treats receipts as append-only; this is not protection against privileged SQL.
Saved retries use a read-only transaction, validate the receipt and return the
same creation result. Reusing a key for a different actor, role, target or payload
returns 409. Current actor activity/role and current member branch access are
checked for both save and replay, so a receipt cannot bypass a later transfer
or deactivation. ADMIN retains all-branch access; STAFF retains same-branch access.

New keyed saves first fence the target in SERIALIZABLE, then create the rule,
receipt and existing today-only ended automatic attendance effects atomically.
Unique-key/serialization conflicts use bounded retries; high contention may
return 409, after which the exact original request can be retried. Replays do not
reactivate cancelled rules, move cutoffs, rerun attendance or emit another event.
Seoul-midnight crossings roll back. Best-effort refresh events run only after a
new commit, and notification failure cannot turn it into an apparent failed save.
Repeat cancellation, historical readers, manual attendance authority, study and
membership/payment records are unchanged.

Migration `20261119081402_add_fixed_leave_application_receipts` was generated and
applied with `npx prisma migrate dev --name add_fixed_leave_application_receipts
--skip-seed --skip-generate`, followed by explicit `prisma generate`, exclusively
on disposable loopback PostgreSQL `127.0.0.1:55479/jagong_r5d1`. It adds one empty
table, indexes and restrictive foreign keys only; all 43 pre-existing disposable
tables retained matching before/after data checksums. The initial implementation
did not access or migrate normal local or production databases. Apply the migration to an approved
target before using the keyed backend contract there; generation alone does not
migrate that target.

With separate approval on 2026-11-19, the same generated migration was applied
to normal local `localhost:5432/jagong_db` using `prisma migrate deploy`. The live
Homebrew PostgreSQL 15.18 server/data directory, all 58 existing migration
checksums, sole pending migration and exact schema delta were verified first.
A private, fully read-verified custom backup and matching repeatable-read snapshot
were saved at `/private/tmp/jagong-local-pre-r5d1.Mw1h8W/jagong_db.dump` (238,204
bytes, mode 0600). After migration, all 43 existing tables and 2,170 rows retained
matching data checksums; the new receipt table was empty. Prisma Client was
regenerated, all 59 migration checksums/status matched, and the schema diff was
empty. Existing local app connections were left running. No reset, seed, real
record edits, production access, commit or deployment occurred.

Verification (inline fixtures, no new spec files): 55 service assertions included
eight concurrent same-key attempts, immutable input snapshots, read-only replay,
payload/actor/member conflicts, branch transfer/deactivation, cancelled-source
preservation, atomic rollback, receipt integrity and notification failures. Three
contending attempts returned bounded 409; exact retries found one saved rule and
receipt. Another 16 assertions used the real attendance service: today's eligible
automatic coverage changed, while manual/historical attendance, verified study,
payment and User membership facts remained intact; replay after timetable change
and forced midnight rollback passed. An independent 29-request HTTP check used
the real controller/role guard/validation and Prisma with synthetic authentication,
attendance and events, covering permissions, strict keys and legacy compatibility.
Build, non-mutating lint, existing Jest, Prisma validation, formatting and diff
checks passed; disposable migration status/diff showed 59 applied and zero drift.
These are synthetic local checks, not production or authenticated browser proof.

### Consultation — `/api/consultations` ✅ (expanded)

```
🟢 POST /api/consultations          { name, phone, age?, examType?, studyPeriod?, studyPlace?,
                                       fullTime?, reason?, date?, timeSlot?, type } ← expanded
🟢 GET  /api/consultations/availability?date=YYYY-MM-DD   → { takenSlots }  (예약완료 회색)  ← NEW
🔴 GET  /api/consultations          filter status/consultType
🔴 POST /api/consultations/update/:id   { status?, adminNotes?, scheduledAt?, meetingLink? }
```

> `status=CONFIRMED` (전화/화상) → **알림톡 자동 발송** (`AlimtalkService`). `meetingLink` → `agoraRoomId`.

#### Shared admin application-unread tracking

`Consultation.needsReview` is separate from appointment/payment status. New
applications default to `true`. The additive migration excludes existing rows
with `false`, leaving `reviewedAt` and `reviewedById` null: this means legacy
records were excluded at rollout, not that someone historically read them.
No existing application fields, status, or timestamps are rewritten. The
migration switches the insert default to `true` in the same transaction, so
inserts from the previous backend after migration also enter the unread queue.

ADMIN-only `GET /api/consultations` includes `needsReview`, `reviewedAt`, and
`reviewedById`. Fetching/listing never acknowledges an application. Public create
responses retain their old shape without these internal review fields, and public
create/normal update inputs cannot set them.

ADMIN-only `POST /api/consultations/:id/read` acknowledges that exact UUID-v4
application. It takes no body; actor and time come from the authenticated admin
and server. Response: `{ ok: true, id, needsReview, reviewedAt, reviewedById,
updatedCount }`. Only `needsReview=true` rows change. First acknowledgment wins;
repeated/concurrent acknowledgments and excluded legacy rows are successful
no-ops without replacing audit values. Unknown IDs return 404. This does not
confirm an appointment, send Alimtalk, create payment links, or alter membership.

`GET /api/users/admin-stats` adds `unreadConsultations` only for ADMIN. It counts
all `needsReview=true` applications regardless of status, search, or pagination,
including applicants without linked users/branches. STAFF receives no new field
and performs no global unread-application query. Existing `pendingConsultations`
and chat totals keep their original meanings.

After consent + application creation commits, `consultation:created { id }` is
sent to ADMINs only. A successful first acknowledgment emits
`consultation:read { id }` after commit. Failed writes, retries, and legacy no-ops
emit nothing. Socket delivery is best-effort; it cannot turn a committed write
into an HTTP failure. Frontend consumers must refetch authoritative counts on
these events and on login/reconnect/focus, and acknowledge only a visibly opened
application. Existing frontend consumers are unchanged in this backend slice.

Apply the Prisma-generated migration before deploying this backend, then generate
the Prisma Client. A rolled-back older backend still creates unread rows through
the DB default but cannot acknowledge or emit review events; catch up by refetching
after upgrading again. Do not reset/drop the added columns during rollback.
Payment/design cleanup and badge rendering remain separate frontend work.

### Chat — `/api/chat` ✅ · CamSession — `/api/cam` ✅

(Q&A board reused as 게시판 1:1 문의; cam data layer uses LiveKit lifecycle reconciliation and manual warnings only.)

#### Admin chat unread conversations and acknowledgment

`GET /api/users/admin-stats` adds `unreadChatRooms`: the number of authorized
rooms with at least one unread MEMBER-authored message, independent of list
pagination/search. ADMIN counts all branches; STAFF counts only its own branch.
Existing `unanswered` still counts unread member messages; `pendingConsultations`
still counts PENDING applications, not unseen applications.

`GET /api/chat/rooms/:userId` no longer marks messages read. It retains the
existing authorized get-or-create room behavior. An ADMIN/STAFF explicitly uses
`POST /api/chat/rooms/:userId/read` with `{ messageIds: string[] }`: 1–200 unique
UUID-v4 IDs of MEMBER messages actually displayed from that exact room. All IDs
are validated before any read update; invalid/foreign/manager-message IDs reject
the entire request. Already-read IDs are accepted for safe retries. Only these
IDs become read, so unrelated or newly arriving messages remain unread. Response:
`{ ok: true, updatedCount: number }`. Acknowledgment is shared among managers, not
per-admin; manager replies retain their member-facing read state.

For the current frontend, omitting `messageIds` (including a bodyless request)
temporarily preserves legacy acknowledgment of the unread member-message snapshot
at POST time. Explicit null/empty/invalid arrays never fall back to legacy mode.
This legacy mode cannot prove that messages were displayed; the frontend must
still stop acknowledging hidden threads and adopt explicit IDs in its next slice.

After a successful read change, `chat:room-read { roomId, userId }` is emitted
only to ADMINs and the affected branch's STAFF. No event is emitted on no-op or
failed acknowledgments. This is a count/list invalidation: clients refetch scoped
totals rather than decrementing locally or triggering a read/reload loop. Existing
`chat:room-updated` send events, member read behavior, and legacy ticket APIs stay
unchanged. Reconnect/focus refresh and badge rendering are frontend follow-up work.
No schema migration, consultation read tracking, or payment changes in this slice.

```
🔵 POST /api/study-time/resume      verify the exact unmuted LiveKit camera, then resume study
```

### Study statistics — `/api/study-statistics` ✅

```
🔵 GET /api/study-statistics/me                         today/week/month totals
🔵 GET /api/study-statistics/me/monthly?month=YYYY-MM  Seoul daily calendar, clipped Monday–Sunday weeks, month total
🔵 GET /api/study-statistics/me/weekly?limit=12&before=YYYY-MM-DD  own full-week history
🔴 GET /api/study-statistics/members/:id/weekly?limit=12&before=YYYY-MM-DD  exact member full-week history
🔵 GET /api/study-statistics/leaderboard/weekly         same-branch weekly ranking
🔴 GET /api/study-statistics/camera/weekly              camera roster study totals (ADMIN / same-branch STAFF)
```

> Monthly reports query overlapping `STUDY` intervals once, split them at Seoul midnights,
> include every selected-month date (including zero/future dates), and derive clipped
> Monday–Sunday week totals plus the month total from those daily buckets. Open intervals are
> counted only through `generatedAt`; no timetable or camera-on time is inferred as study.

Camera totals use one read-only roster snapshot. `windows.today`, `windows.currentWeek`
and `windows.previousWeek` describe half-open Seoul calendar windows (Monday–Sunday
weeks); open intervals and the current day/week are counted only through `generatedAt`.
Each roster member has `todayStudySeconds`, `currentWeekStudySeconds` and
`previousWeekStudySeconds`, including zeros. The existing `window` and member
`studySeconds` still mean the current week. No membership or payment data is returned.

#### Read-only Monday–Sunday history

Both weekly-history GETs accept optional `limit` (integer 1–52, default 12) and
`before` (strict Seoul Monday date, exclusive). Omit `before` to include the
current week. It may be no later than next Monday; no future week is returned.
Rows are newest first. Use `nextBefore` unchanged for the next older page;
`hasMore=false` and `nextBefore=null` end navigation. The last page may be shorter.
A cursor before the member's history floor returns an empty page.

The response is `{ userId, generatedAt, timeZone: 'Asia/Seoul', readOnly: true,
historyStartsOn, limit, hasMore, nextBefore, weeks }`. Each week contains
`startsOn`, `endsOnInclusive` (Monday–Sunday display dates), `startsAt`,
`endsAtExclusive` (next Monday midnight), `studySeconds`, `countedThroughAt`, and
`isCurrentWeek`. Current-week time is counted only through `generatedAt` and must
be displayed as in progress, not a finalized result. Calendar weeks remain whole
across month/year boundaries. The history floor is account-creation week or an
earlier stored STUDY interval's week, whichever is earlier; it is not a recording
rollout date or evidence of complete historical coverage. Zero means no recorded
STUDY duration in that week, not proof the member never studied.

The self route retains MembershipGuard and reads only the authenticated MEMBER's
account. The manager route retains ADMIN/all-branch and STAFF/own-branch rules,
targets a UUID-v4 MEMBER, and permits authorized inspection of inactive, blocked,
or expired members. Unknown/non-member targets return 404; invalid dates/limits
return Korean 400 errors. Manager branch authorization occurs before interval reads.

Member lookup, history floor, and bounded interval reads share one PostgreSQL
read-only, repeatable-read transaction. Existing STUDY intervals are clipped to
each week and the reference timestamp, with milliseconds summed before flooring
once per week. BREAK intervals are excluded; verified voluntary study counts when
already stored as STUDY. Attendance/timetable/camera presence never creates hours.
Existing daily/monthly summaries retain their rounding and clipped-week behavior.
Reports are recomputed from stored facts and may reflect legitimate source
corrections; no immutable settlement, weekly reset, or challenge target is created.

No study/session/attendance writes, challenge reconciliation, benefit changes,
membership-date/cache rebuilds, schema/migration, cron, or frontend changes occur.
The endpoints are available once this backend is deployed; existing frontends do
not consume them yet. This local slice does not access or change production data.

### Retired study challenge — `/api/study-challenges`

The weekly 60-hour challenge is retired, including further processing of existing
ACTIVE and SCHEDULED enrollments. This is fixed application policy, not an environment
toggle. No schema change, migration, data backfill, or shutdown settlement runs.

Existing member/admin enrollment and termination POST routes retain their guards
and DTO validation. Once those checks pass, the service rejects with HTTP 410 and
`{ statusCode: 410, code: 'STUDY_CHALLENGE_RETIRED', message: <Korean retirement message> }`.
This includes retries of previously accepted commands: inspect their historical
result through GET instead. Retirement is checked before lookups, transactions,
eligibility checks, grant changes, lifecycle writes, or access refreshes. Termination
is disabled too, because the old action would revoke challenge extension days.

The challenge cron is disabled. Both scheduled and per-member reconciliation entry
points are also no-ops when called directly. No SCHEDULED-to-ACTIVE transition, week
settlement, pass/fail finalization, new reward/extension, extension revocation, cache
rebuild, socket refresh, or camera revocation occurs through challenge processing.
Legacy engines remain behind these guards; changing a constant is not an approved
reactivation or migration plan.

Member status and admin enrollment GETs now use a read-only, repeatable-read
transaction and never reconcile or calculate enrollment eligibility. All challenge
GET responses add `retired: true`, `readOnly: true`, `automationEnabled: false`,
`retirementCode`, and `retirementMessage`. The admin list also includes these on
each item. Stored statuses, dates, finalized weekly totals, accepted rules, source
links, lifecycle history, pagination, and authorization remain available. Pending
or skipped challenge-week totals remain null, not fabricated zeroes; live challenge
progress is no longer overlaid. Admin `currentWeekNumber` and `currentWeekProgress`
are null. `canJoin` is always false with the Korean retirement reason.

For older clients, `joinContractVersion`, `joinRules`, and `nextChallenge` keep their
existing shapes as compatibility fields, not an enrollment offer. `isParticipating`
still reflects a stored confirmed ACTIVE/SCHEDULED enrollment, not active automation.
Readers must honor `retired` rather than relabeling stored challenges as cancelled,
withdrawn, passed, or failed. No retirement timestamp is invented. Older frontends
can still display pending/active labels and termination controls until the separate
UI cleanup, but the backend refuses those commands.

All existing grants (including their dates/cancellation state), member access caches,
payment facts, challenge/week/lifecycle records, and raw study intervals are left
unchanged. Already-issued benefits keep their recorded expiry. Normal study recording
and independent weekly/monthly statistics continue; challenge retirement does not
erase study history or add a new weekly-history endpoint. Challenge-linked payment
and grant protections remain; legacy benefit-date corrections need a separately
approved audited flow rather than generic period editing.

This code takes effect only when deployed and all old API/worker processes are
stopped or replaced. An old process or in-flight old transaction can still process
challenges; simply deploying alongside it is insufficient. Rolling back to the old
backend can resume settlement and change benefits. Do not roll back or reactivate
without reviewing the preserved enrollments. No production cutover is performed by
this local slice.

### Study-room entry — `/api/study-room-entry` ✅

```
🔵 GET  /api/study-room-entry/me                    current-window entry access
```

> Entry is backend-authoritative at LiveKit token, webhook, and reconciliation boundaries.
> Late entry never backdates study time; camera publication remains the study-session authority.

### Notice (공지/알림) — `/api/notices` ✅ NEW

```
🔴 POST /api/notices                { title, body, level? }  → broadcast 'notice' to everyone
🔵 GET  /api/notices                전체 목록 (게시판: 최신 2 + 전체보기)
🔵 GET  /api/notices/latest         대기장 상단 한줄
🔴 POST /api/notices/notify/:userId { title, body, type? }  → emitToUser 'notification'
🔵 GET  /api/notices/notify/me      내 알림 목록
🔵 POST /api/notices/notify/read/:id  읽음 처리
```

### Membership / 결제 / 영수증 — `/api/memberships` ✅ NEW (stub)

```
🔵 GET  /api/memberships/plans      [1개월/15만, 2개월/26만, 3개월/33만] (신규 결제)
🔵 GET  /api/memberships/me         { membershipEnd, daysLeft, active, reEnrollPeriod }
🔵 GET  /api/memberships/me/payments  이용내역 (+ receiptSignedUrl)
🔵 POST /api/memberships/checkout   { planMonths } → PENDING 생성 (프론트가 토스 위젯 호출)
🔵 POST /api/memberships/confirm    { paymentId, pgKey? } → PG 검증 → PAID → 멤버십 연장(누적)
🔴 GET  /api/memberships            filter status/userId
🔴 POST /api/memberships/manual     { requestId, userId, planMonths, paidAt, startDate, depositorName?, expectedAmount?, receiptUrl?, ... }  계좌이체 수동기록
🔴 POST /api/memberships/:id/receipt  (multipart, field `file`) 영수증 사진 업로드(비공개 버킷)
🔴 GET  /api/memberships/:id/refund-preview   종료된 기능: 410 MEMBERSHIP_REFUND_RETIRED
🔴 POST /api/memberships/:id/refund           종료된 기능: 410 MEMBERSHIP_REFUND_RETIRED
```

> 이용기간은 기존 달력 월 계산을 유지한다(플랜 days 메타데이터 30/60/90은 변경 없음). 연장은 선택 시작일(없으면 오늘)과 현재 만료일 중 늦은 날짜부터. 만료 cron: 매일 09:00 D-5/3/1/0 → 회원 알림.

#### Retired refund calculation and new refund recording

The confirmed admin payment scope is payment history, controlled service-period
start/end editing, and a free-text memo. Refund calculation and new refund entry
are retired; no replacement manual-refund workflow is introduced.

The existing ADMIN-only GET `:id/refund-preview` and POST `:id/refund` remain as
compatibility endpoints. Once existing authentication and input validation pass,
both reject with HTTP 410 and `{ statusCode: 410, code:
'MEMBERSHIP_REFUND_RETIRED', message: <Korean retirement message> }`. Missing or
unauthorized credentials and malformed input retain their existing guard/validation
errors. The retired service operations perform no payment lookup, calculation,
transaction, provider call, socket refresh, or camera/access reconciliation.
They do not mark payments REFUNDED, cancel challenge benefits, or change access.
They do not execute or reconcile payment-gateway/bank refunds. An externally
completed refund no longer triggers entitlement revocation through these retired
routes; service-period adjustment is a separate controlled workflow.

All existing financial facts, refund evidence/status, challenge links/lifecycle
history, original/effective periods, and access caches are preserved. Payment
history, signed receipt reads, and the read-only membership timeline still expose
the same historical records. Schema, payment creation/confirmation/webhooks,
pricing snapshots, and challenge eligibility/period-preview safeguards are unchanged.
The old pure calculation helper has no runtime callers; its removal and unrelated
pricing cleanup are not part of this slice. No migration or data rewrite is needed.

Older frontends still display refund controls until their separate cleanup slice;
those controls now show the backend retirement message instead of performing work.
This retirement does not itself enable period Apply or memo editing. Period Apply
is now provided by the separate guarded flow below; member memo editing uses the
separate Users R4C1 routes above, not a per-payment memo editor.
Coordinate frontend cleanup before the simplified UI release.
Rolling back to older backend code restores the old refund routes; do not do so
after enabling effective-period edits without reviewing that refund dependency.

#### Read-only admin membership timeline

ADMIN-only `GET /api/memberships/members/:userId/timeline` accepts one UUID-v4
MEMBER ID. Inactive/blocked members remain inspectable. Unknown/non-member targets
return a Korean 404; malformed IDs return a Korean 400. Existing RolesGuard auth
and ADMIN access across branches remain unchanged. STAFF/MEMBER cannot use it.

The response is `{ userId, generatedAt, timeZone: 'Asia/Seoul', readOnly: true,
member, accessCache, entries }`. It reads all directly linked payments (including
pending/refunded/cancelled history) and all membership grants for that exact member
in one PostgreSQL read-only, repeatable-read transaction. Unlinked consultation
payments are not guessed by phone/name. There is no payment-list pagination or
silent truncation. Entries sort by effective/recorded start (unknown last), then
creation timestamp, source type, and source ID. This is chronological display,
not a paid-first scheduling/reflow operation.

Each entry includes the exact source ID, raw `recordedPeriod`, Seoul-normalized
`effectivePeriod` with `endAtExclusive` and inclusive display dates, and
`periodStatus` (`VALID/MISSING/INVALID`). Payment `originalPeriod` comes only from
its independently stored original dates, with `originalPeriodStatus: CAPTURED`
and `originalPeriodCapturedAt` when the complete snapshot is valid. Its timestamps
retain the exact stored values; display dates use Seoul and an inclusive end.
Legacy payments/grants and incomplete/invalid snapshots return null originals,
`NOT_CAPTURED`, and a null capture timestamp. Never reconstruct originals from
effective dates, plan months, creation time, or grant days. Unknown dates are not
repaired by this GET.

`temporalStatus` (`CURRENT/SCHEDULED/ENDED/UNKNOWN`) only describes the recorded
range at `generatedAt`. `isEntitlement` additionally requires a PAID payment or an
uncancelled grant with a valid period; `coversReferenceTime` requires both that
valid source and CURRENT timing. Neither flag authorizes access: inactive/blocked
account checks and existing room/membership guards remain authoritative. Payment
financial status/snapshots and grant cancellation/type remain separate fields.
The stored `accessCache` is reported as-is, never rebuilt or repaired by this GET.

Payment entries include same-member `eligibilityChallenges`. Grant entries
distinguish generating `sourceChallenge` from consuming `eligibilityChallenge`.
Both challenge grant types have `CHALLENGE_BENEFIT` protection even if legacy
provenance is missing; linked paid records have `CHALLENGE_LINKED_PAYMENT`.
These flags do not grant edit permission or prove unused time. Related challenge
status is read as stored: this endpoint never invokes challenge reconciliation.
It never confirms payments, calculates/applies refunds, updates dates, creates
grants, emits sockets, or signs receipt URLs. Existing payment detail APIs retain
receipt/refund evidence. Reading the timeline never changes scheduling or access.

#### Promotional free-credit foundation (R4F1)

ADMIN-only `POST /memberships/free-trials` accepts optional `purpose` with exactly
`UNCLASSIFIED` or `PROMOTIONAL`. Omission preserves old clients and stores
UNCLASSIFIED; explicit null, other strings, numbers, booleans, arrays and objects
are rejected before writes, without implicit type conversion. The service also
validates this field for direct callers. Existing grant-day/date/memo validation,
authorization, scheduling and access-cache behavior remain unchanged. Clients
cannot supply original snapshots, grant type, challenge links or audit fields.

Purpose describes the administrator's explicit classification, not permission to
move a grant. UNCLASSIFIED does not mean unused or promotional. Never infer purpose
from memo text, date, grantor or lack of study evidence. The additive migration
leaves all existing grants and old-code inserts UNCLASSIFIED, with null original
snapshots. No existing effective dates, days, challenge links, cancellation state,
payment facts, User values or timestamps are rewritten.

For newly created ordinary TRIAL grants only, this service atomically captures
`originalPeriodStart`, `originalPeriodEnd` (exclusive) and server-time
`originalPeriodCapturedAt`, including new UNCLASSIFIED grants. These are the actual
scheduled dates after the existing queue calculation, not merely the requested
start. No existing grant is edited or backfilled. Challenge writers are unchanged
and leave new metadata at its conservative defaults. The read-only admin timeline
adds grant `purpose` and exposes valid captured original periods through the same
existing original-period fields; legacy/incomplete snapshots remain NOT_CAPTURED.
This does not add a frontend control or an eligibility/movability indicator.

`MembershipGrantReflow` and `MembershipGrantReflowItem` are empty storage for a later
paid-first writer. Headers retain member, triggering payment, actor/role (nullable
for system processing), MANUAL_PAYMENT/PAYMENT_CONFIRMATION source, policy version,
reason, occurrence time, unique request UUID and request fingerprint. Items retain
the exact grant and before/after start/exclusive-end dates, unique per operation
and grant. Restrictive foreign keys preserve referenced history. There is no
runtime writer, update/delete endpoint, automatic scheduler or backfill for these
tables in R4F1. They do not weaken the separate paid-period adjustment audit.

Storage constraints alone do not enforce append-only history against privileged
SQL, matching member ownership, valid periods, unused/promotional status or
request-fingerprint semantics. The later transactional writer must enforce those
rules, preserve each credit's days, exclude both challenge types and either source
or eligibility challenge linkage, fence activity before reads, and atomically
save movements/audit/payment/cache changes. Existing period preview/apply still
blocks grant collisions and internal gaps. Current/used and ambiguous historical
credits must not be silently moved. No paid-first scheduling is enabled yet.

Grant creation retains its existing non-idempotent POST behavior: sending it twice
can create two grants. The future reflow audit request ID is not grant-creation
deduplication. Payment request IDs, saved checkout dates, financial/receipt history,
amount-only payments and their retry contracts are unchanged.

Migration `20261118005147_add_promotional_grant_audit_foundation` was generated
using `npx prisma migrate dev --name add_promotional_grant_audit_foundation` against
an isolated disposable local database, followed by explicit `npx prisma generate`.
Apply the additive migration to the intended environment before running this
backend; new grant writes and timeline reads require the new columns. Old clients
may omit purpose, but old backends reject that new input, so deploy backend first.
Do not drop the added columns/tables during an application rollback, or enable
future credit movement with old processes still running. Production migration and
deployment remain outside this local slice.

Local verification: 107 disposable PostgreSQL assertions covered unchanged legacy
row fingerprints, conservative defaults, strict DTO/direct-call validation, queued
and standalone grant creation, snapshot/timeline behavior, read-only timeline
fingerprints, audit uniqueness and restrictive references. Camera reconciliation
was stubbed; no provider or full authenticated HTTP/browser check is claimed.
Lint, build, the existing test, formatting, Prisma validation, migration status and
schema-drift checks passed. The disposable database was stopped after verification.

Authorized local follow-up on 2026-11-18 applied the same generated migration to
the verified `localhost:5432/jagong_db`, explicitly regenerated Prisma Client and
confirmed all 55 migrations applied. Before/after read-only fingerprints matched
for every original User, Payment, MembershipGrant, StudyChallenge, challenge-week
and lifecycle-event field. Existing grants remained UNCLASSIFIED with null original
snapshots; the new audit tables were empty. No reset, seed, production access or
deployment occurred. This is local evidence, not proof of production migration.

#### Read-only paid-first scheduling planner (R4F2)

`planPaidFirstMembership` in `domain/membership-paid-first.ts` is a pure helper.
R4F2 introduced it without a runtime consumer; R4F3 below adds only a read-only
preview consumer, not a payment writer. It takes an explicit
reference timestamp, preferred Seoul start date, plan months, payment periods and
grants. It does not read the clock or database, use cached User dates, calculate
prices, authorize access, call providers, or write any record. No API endpoint,
frontend, migration or payment/confirmation/retry behavior changes in this slice.

The result is PROPOSED or BLOCKED, always readOnly=true, applySupported=false,
requiresRevalidation=true and requiresUsageCheck=true. PROPOSED is not
READY, a signed receipt, a reservation or permission to save. It returns the new
paid period, only changed grant before/after periods, the proposed contiguous
access window and old/new usage-check ranges for each moved credit. A blocker
removes all partial dates/movements/usage ranges from the response. Results use
exclusive backend ends and inclusive Seoul display dates. Inputs are not mutated.

Only PAID MEMBERSHIP payments and uncancelled grants form the entitlement input.
Ended history is untouched. Amount-only and non-paid payments do not extend the
proposed window. Live malformed boundaries, duplicate sources, overlapping
existing coverage and review/refund/challenge-linked payments block. Existing
paid periods always remain fixed. A standalone delayed start is allowed, but a
backdated preferred start is blocked here; this does not alter legacy manual or
late-provider-settlement date rules.

Movement candidates must be explicitly PROMOTIONAL/TRIAL, strictly unstarted
(`periodStart > referenceAt`), unlinked in both challenge directions, and have
complete valid original snapshots with matching positive calendar-day counts.
Already changed effective dates block unless the full server-loaded grant audit
chain passes the R4F4A evidence checks below. Today's already-started periods stay fixed even if no study
seconds were recorded. Unclassified and challenge grants remain fixed; future
protected grants block rather than choosing a new payment-delay policy silently.

The planner appends the new paid plan after the fixed paid/current chain using the
existing calendar-month helper. Eligible trailing credits follow deterministically
by current start, creation timestamp and ID, preserving each credit's exact days.
It never pulls a future scheduled credit earlier. A credit ahead of or between
fixed periods blocks rather than moving an existing paid period. A credit wholly
before the proposed paid start also blocks: it does not delay that purchase and
must not be moved just to erase an existing gap or earlier promised access. Any surviving
internal gap blocks because the current cache cannot promote separate future
windows; a leading wait before a sole future window remains supported.

Before activation, a separately approved writer must read a complete same-member
timeline under the activity fence, verify originals/audit continuity and usage
(including camera/session/BREAK/zero-length and positive attendance evidence),
repeat validation and atomically persist payment/grant/audit/cache changes. It
must define handling for blocked schedules without losing verified received
payments, preserve settled retry outcomes, and separately respect saved consultation
quotes and late payment timestamps. This pure helper enables none of those writes.

Verification uses inline synthetic inputs, not member data or a new spec file:
186 scenarios / 2,865 assertions covered renewals, standalone delays, multiple
credits, protected/unknown sources, snapshot/audit blockers, overlaps, gaps,
pre-start promotions, month ends, leap years, overflow, input immutability and
deterministic input-order permutations. No provider, database, API or browser
integration is claimed for this unwired helper.

#### Read-only paid-first eligibility preview (R4F3)

ADMIN-only `POST /api/memberships/members/:userId/paid-first-preview` accepts a
UUID-v4 MEMBER and exactly `{ planMonths: 1 | 2 | 3, startDate: 'YYYY-MM-DD' }`.
Plan months must be a raw JSON integer and the date must be real and date-only;
null, numeric strings, booleans, timestamps and unknown fields are rejected.
Invalid input returns Korean 400 errors; missing/non-member targets return 404.
Inactive, blocked and pre-registered members remain inspectable across branches.
The existing RolesGuard verifies the administrator's live role. STAFF/MEMBER and
unauthenticated callers cannot access this endpoint.

The service uses one RepeatableRead transaction whose first statement is
`SET TRANSACTION READ ONLY`. It reads all directly linked payments and grants for
that exact member without pagination or status/date truncation. It never matches
unlinked payments by name or phone. Any challenge-source/eligibility linkage is
protected, even an inconsistent cross-member link. The existing pure planner
retains current/ended history, unclassified and challenge-credit protections,
original-snapshot requirements, overlaps/gaps and calendar-month policy. Any
future promotional credit with a reflow audit was conservatively blocked in
R4F3; R4F4A below now verifies its full chain instead. A credit restored to its
original dates cannot bypass validation merely because those dates match.

The response extends the planner with `userId`, `generatedAt`, Seoul timezone,
`requested` and `usageCheck`. Status is PROPOSED or BLOCKED, never READY; every
response remains `readOnly: true`, `applySupported: false`,
`requiresRevalidation: true`, `requiresUsageCheck: true`. There is no signed token,
reservation or apply endpoint. Proposed new paid dates, changed grant before/after
dates and the contiguous access window have inclusive display ends and explicitly
exclusive backend ends. No price or financial quote is calculated.

Both BEFORE and AFTER ranges of moved credits are merged for bounded existence
queries against StudySession, StudyInterval (including BREAK and zero-length
records), CamSession dates/timestamps, and positive attendance. PRESENT/LATE or a
non-null firstStudyAt count; ABSENT/EXCUSED alone do not. An inconsistent attendance
date cannot hide a firstStudyAt inside a moved range. Open past temporal records
count only through the captured reference time, not indefinitely into future
credits. Explicit anomalous future evidence still blocks. Raw usage rows, member
notes, receipt details and financial evidence are not returned.

`usageCheck.status` is NOT_CHECKED for structural/audit blockers, NOT_REQUIRED when
no credit moves, CLEAR when the snapshot has no matching evidence, or FOUND with
source categories when evidence exists. CLEAR does not prove complete historical
recording or authorize saving. `checkedAt` is the captured reference timestamp
only when usage queries ran. FOUND returns SERVICE_ALREADY_USED and clears all
partial proposed periods, movements, access windows and usage ranges.

No payment/grant/audit/User updates, cache rebuild, activity fence, challenge or
attendance reconciliation, socket/provider call, receipt signing, schema/migration
or frontend change occurs. Existing manual/checkout/confirmation/retry behavior
is unchanged; paid-first scheduling is still NOT activated. Any future writer
must re-read and revalidate everything under its own activity fence and atomically
save payment/grant/audit/cache changes. This preview cannot be used as its receipt.

Local verification: 42 disposable PostgreSQL scenarios / 575 assertions passed,
including full before/after fingerprints of member/payment/grant/audit/challenge/
usage rows for every preview, PostgreSQL rejection of a write in a read-only
transaction, and a successful preview with SELECT-only database privileges.
An isolated HTTP check added 23 assertions using the real controller/facade/guard,
global validation settings and that disposable database, with a synthetic auth
verifier rather than real credentials. Independent inline in-memory checks covered
82 cases / 875 assertions. No spec files or real member data were used; these are
local checks, not production or full-application/provider verification.

#### Verified free-credit move history and reusable evaluation (R4F4A)

`domain/membership-grant-reflow-evidence.ts` validates stored evidence only; it
never writes, reconstructs or replaces an original snapshot. The planner accepts
server-loaded `userId` and the full `reflowItems` array and runs this verifier
itself, rather than trusting an `auditVerified` flag. The public DTO remains only
planMonths/startDate and rejects client-supplied audit/reference fields. Existing
internal pure-helper callers without audit evidence retain the unchanged-original
path; moved dates without evidence still block. The database evaluator always
loads ownership and every audit item/header/trigger-payment relation, without
latest-only selection, pagination or filtering away inconsistent ownership.

Only uncancelled, strictly future PROMOTIONAL/TRIAL credits with no challenge link
and complete original snapshots can qualify. Originals and current dates must be
canonical Seoul day boundaries and preserve the same positive `days`. For an
audited credit, the first before-period must equal the captured original, every
next before-period must equal the previous after-period, and the final after-period
must equal the stored current period. Every move must strictly delay the entire
credit without changing its days, and its before-start must be after occurredAt.
Audit timestamps must be valid, no later than the reference time, no earlier than
grant creation/capture, and strictly increasing. Ambiguous ties, missing chain
links, duplicates, no-ops, reverse moves and inconsistent final dates fail closed.
Input order is irrelevant; IDs are never used to resolve timestamp ties.

The supported evidence contract is policyVersion=1, MANUAL_PAYMENT, historical
actorRole=ADMIN. Header/item/grant/trigger member identities must match. Each
trigger must be a PAID MEMBERSHIP payment with a valid plan, captured original
period, and creation/capture no later than the move. The moved credit must start
at or after that trigger's original exclusive end, not its subsequently edited
effective dates. Header requestId must be UUID-v4 and match the saved manualRequestId;
actorUserId must match saved confirmedById. Current actor role/activation is not
used to reinterpret history. Duplicate item/header/request/trigger identities,
blank reasons, malformed fingerprints and any trigger review/refund/challenge
evidence (including zero refund values) block. Unsupported policies and provider
PAYMENT_CONFIRMATION history remain blocked until separately defined.

Fingerprint validation checks stored syntax only, not a cryptographic signature
or a reconstructed canonical request. Stored audit continuity is not proof against
privileged SQL alteration or proof of historical absence of usage. Fresh usage
checks still cover each proposed move's CURRENT before/after ranges, with the
same R4F3 session/interval/camera/attendance safeguards. Do not scan all previous
promised free dates for present-day usage: legitimate paid study may now occupy
them after an earlier valid move. Original dates may be past today when the full
chain proves they were moved before starting. Current/used credits remain fixed;
challenge, unknown-purpose, malformed snapshot, overlap and gap rules are unchanged.

`MembershipPaidFirstPreviewService.evaluateInTransaction(tx, userId, input,
referenceTime)` exposes the shared read-only evaluation to internal callers. It
revalidates and snapshots input primitives/reference time before awaiting, and
uses only the supplied transaction for member/timeline/audit/usage reads. It does
not start a transaction, set its mode, acquire an activity fence or write anything.
The HTTP preview wrapper still owns RepeatableRead + first-statement
SET TRANSACTION READ ONLY and supplies server time. A future save caller must
authenticate, fence FIRST inside its own SERIALIZABLE transaction, supply fresh
server time, evaluate there and enforce freshness/atomic persistence itself.
No writer consumes this method yet. Responses remain advisory PROPOSED/BLOCKED,
applySupported=false, requiresRevalidation=true and requiresUsageCheck=true, with
no new endpoint, public audit details, token or save authorization.

Local verification: 42 disposable PostgreSQL scenarios / 594 assertions covered
one/multiple moves, missing/broken/tied/mismatched audits, protected trigger facts,
unchanged-original compatibility, paid study on old promised dates, usage blockers,
SELECT-only access and read-only enforcement. Full member/payment/grant/audit/
challenge/study fingerprints stayed unchanged for every checked preview/evaluator
call. The evaluator also passed inside a caller-owned SERIALIZABLE read-only
transaction with no nesting. Independent inline checks passed 89 cases / 189
assertions. No new spec files, real member database access or production checks.

No schema/migration, membership-date/cache/audit updates, payment writer/retry,
provider, frontend, commit or deployment change is part of R4F4A. The existing
read-only preview consumes these checks now; actual paid-first payment scheduling
remains disabled and requires its separately approved transactional writer slice.

#### R4F4B: ADMIN manual paid-first scheduling

New MEMBERSHIP manual registrations now consume the shared paid-first evaluator
inside a SERIALIZABLE transaction. Existing ADMIN-only route guards are unchanged;
the service additionally verifies the active ADMIN actor. STAFF permissions,
amount-only payments and provider/checkout writers are unchanged.

Saved request IDs are resolved in a read-only transaction before new-schedule
rules; a racing new transaction fences the member FIRST and checks the ID again.
Replay uses saved amounts and original/audited periods, not today's catalog or
effective dates. Historical service starts on saved requests remain replayable;
new registrations require a date-only start today or later in Seoul. Past payment
dates remain supported. Replays never reset receipts/status, rebuild access or move
credits again. New reflow fingerprints additionally bind the normalized business
request and saved actor; receipt URLs, current prices and effective dates are not
part of that fingerprint. Legacy requests retain their existing replay comparison.

Blocked proposals throw before creating a payment. The member fence and all
subsequent work roll back on failure. A successful write atomically creates the
payment with its original period, compare-and-set moves only eligible unused
PROMOTIONAL/TRIAL credits, writes one MANUAL_PAYMENT/ADMIN policy-v1 audit header
with before/after items, then rebuilds access from the persisted timeline. The
rebuilt window must match the evaluated proposal. Existing paid periods, grant
originals, challenge benefits and used/history records are never rewritten.
Fresh-time checks reject clock rollback, Seoul-midnight crossings, credits no
longer future and audit timestamp ties. Post-commit reconciliation failures are
logged without turning a committed payment into an apparent registration failure.

The shared read-only evaluator also blocks explicitly associated consultation
quotes that can still settle on fixed saved dates: PENDING, SUPERSEDED or CANCELLED,
including expired/replaced links. Association is Payment.userId OR Consultation.userId,
never a name/phone guess. Inconsistently linked PAID consultation quotes also block;
ordinary linked PAID rows stay in the normal timeline. This conservative boundary
does not change provider settlement or guarantee safety for future/unlinked quotes.
The public preview remains advisory (applySupported=false), not a save token.

Local verification: 58 disposable PostgreSQL scenarios passed with synthetic
members only. Coverage included ordinary/delayed/renewal payments, two successive
credit reflows, immutable originals, historical saved retries, catalog and receipt
changes, cross-kind/changed-payload conflicts, concurrent duplicate/different
requests, a concurrent study writer, protected/used/overlapping/gapped schedules,
quote association/status combinations, saved retries after a new unresolved quote,
ADMIN/STAFF guards (including replay), forced failures after
payment/grant/audit/cache writes, compare-and-set failure, audit/clock boundary
rejection and nonfatal post-commit refresh errors. Blocked calls preserved scoped
record fingerprints; settled replay emitted no INSERT/UPDATE/DELETE statements.
Build, non-mutating lint, existing tests, Prisma validation and diff checks passed.
No new test/spec files or normal local/production member database were used.

No schema/migration, frontend, new spec files, production access, commit or deployment.

#### R4F5A: online member paid-first settlement and financial-only review

Ordinary existing-member online confirmation and its paid webhook now use the
same paid-first evaluator as manual registration. This is a runtime-connected
backend slice, not another preview. Only direct MEMBER orders with no consultation
or manual provenance enter it; linked consultation payments route to their separate
quoted-date writer even when they also have a userId. Consultation scheduling and
late-link reconciliation policies themselves are not changed here.

Provider verification remains outside the transaction and uses the saved order
amount, never today's catalog. The direct writer defensively binds verified order
ID, amount, PAID status, KRW currency, supported method and provider transaction
key; a browser fallback key cannot substitute for provider evidence. Pending order
ownership and financial snapshots are rechecked. Existing promised/original dates,
inconsistent partial settlement, refund evidence, or conflicting provider keys are
not silently reinterpreted through the new flow.

The writer resolves a settled payment in a PostgreSQL read-only transaction first.
New settlement fences member activity FIRST in SERIALIZABLE, rereads the payment,
evaluates the full timeline and usage, and saves the paid row, immutable original
period, eligible grant moves, audit and rebuilt access window atomically. Before
commit it checks the rebuilt window and fresh server time. Ordinary unused,
explicit PROMOTIONAL/TRIAL credits can move; used, ambiguous, unclassified and
challenge-linked/protected records retain the existing conservative safeguards.
The service start preference is the verified payment's Seoul date. A previous-day
callback, missing/invalid approval timestamp, unsupported legacy plan, or unsafe
schedule requires review rather than inventing today's payment/service date.

The approved captured-but-unsafe outcome is financial-only: status PAID, verified
provider key/method/receipt and known paidAt retained, reviewRequiredAt set, and
effective/original service dates left null. A missing/invalid provider timestamp
remains an unknown paidAt, not the time the callback happened. Existing User access
values, grants, study/challenge records and prior payment facts stay unchanged.
No access rebuild or grant audit runs in this branch. Null dates exclude the row
from access-window reconstruction and timeline entitlement. Subsequent scheduling
and period-edit planners fail closed on unresolved review; they do not skip it to
extend around captured money.

A schedule/freshness/CAS failure rolls the entire scheduling transaction back
BEFORE a fresh fenced transaction revalidates and records financial-only review.
Provider/ownership/financial-key failures and infrastructure outages are not
converted into a successful review receipt. An infrastructure failure may still
leave the local order PENDING despite provider capture; retry/reconcile the SAME
payment ID. Never create a replacement payment to recover an uncertain outcome.

Online grant movement audits use source PAYMENT_CONFIRMATION, null system actor
fields, policyVersion=1 and requestId equal to the payment UUID. Their fingerprint
binds payment/member/plan/provider-key/original-period/capture-time facts, excluding
mutable effective dates, receipt URLs, retry time and catalog prices. Online chain
validation recomputes that fingerprint and requires exact capture/event time and
no manual/consultation provenance. Existing manual audit identities, validation and
fingerprints remain unchanged. Checkout creation may predate settlement; createdAt
is never rewritten. No movements means no grant-reflow audit.

PAID and PAID-review retries return the first saved result without scheduling,
date/receipt backfill, additional movements or access writes. Public paid-result
shortcuts remain read-only and make no new provider call; direct-writer retries
also validate any audit belonging to that payment. Another payment's request-ID
collision can cause review but is not mistaken for the reviewed payment's audit.
Member confirmation/history add reviewRequiredAt, periodStart, periodEnd,
servicePeriodStatus (ASSIGNED / REVIEW_REQUIRED / NOT_ASSIGNED / NOT_APPLICABLE)
and a Korean review message directing the member not to pay again. Existing fields
and financial PAID semantics are retained. New checkout creation is fenced and
blocked with MEMBERSHIP_PAYMENT_REVIEW_REQUIRED while a direct captured review
is unresolved. Already-issued orders can still settle; their funds must be recorded.

Release gate: this backend-only slice does not provide a review-resolution endpoint
or frontend workflow. The current frontend success screen still assumes extension,
and its admin warning is consultation-specific. Add review-aware member success/
history messaging, appropriate admin review presentation and an approved audited
resolution flow before release. The existing period editor cannot resolve a paid
row with no dates. Do not deploy this change by itself or mix old online writers
with paid-first credit movement. No existing data is backfilled or reclassified.

Local verification used a newly initialized disposable PostgreSQL database and
synthetic members only. Checks covered normal/renewal payments, successive and
mixed manual/online reflows, immutable originals, protected/used/ambiguous grants,
late/missing provider dates, review receipts and checkout blocking, concurrent
confirmations/manual writes, duplicate provider keys, consultation routing, and
rollback after payment/grant/audit/cache writes. PAID/review retries emitted no
mutation SQL. Gateway/storage responses were controlled and webhook signatures
used the existing test stub; this is not a real-provider or authenticated browser
verification. Build, non-mutating lint, the existing unit test, Prisma validation,
formatting and diff checks passed. No new spec or verification script was saved.

No schema/migration, frontend, new spec files, production access, commit or deployment.

#### R4F5C1: ADMIN-only captured-payment resolution preview

This initial preview-only contract is extended by R4F5C2 below with signed preview
receipts and a separate audited apply endpoint. Its eligibility and read boundary
remain; the current outer response advertises apply support only with that backend.

`POST /memberships/:id/review-preview` accepts only `startDate` (a strict Seoul
date) and a required reason up to 500 characters. It is advisory and read-only:
`readOnly=true`, `applySupported=false`, `requiresRevalidation=true`; no save token
or apply endpoint exists in this slice. Duration comes from the saved 1/2/3-month
plan, never today's price catalog, caller money or the member's access cache.

The route is ADMIN-only; the service rechecks the active administrator. Its first
transaction statement is `SET TRANSACTION READ ONLY`, using REPEATABLE READ for
the target, full membership timeline, grant provenance, consultation quotes and
study/attendance usage checks. No activity fence or provider request runs.

Only a directly linked MEMBER online PAID review with no effective/original
period fields, supported captured provider evidence, and no refund/challenge/
adjustment/reflow history is eligible. Partial/legacy/inconsistent records block.
An unknown paidAt remains null and produces a warning, never a fabricated date.
The exact validated target alone is excluded from entitlement planning; all other
held payments remain blockers. Ordinary paid-first preview and writers have no
skip option and retain their existing behavior. Past starts, unsafe gaps,
consultation conflicts and used/protected/ambiguous free credits still block.

The response separates unchanged saved payment/current-access facts from the
proposed paid period, free-credit movements, access window and blockers. A proposal
does not clear review, grant access, change prices, move dates or create history.
The next slice needs explicit resolution audit storage and transactional save;
existing non-null before-date adjustment history must not be fabricated or reused
as if an earlier service period existed. Frontend integration remains separate.

Verification: build, non-mutating lint, the existing Jest unit test, offline Prisma
validation, scoped formatting and diff checks passed. 119 stdin-only synthetic
checks passed across 71 mocked read-only transactions with zero mutation/fence
calls. They cover ADMIN guards, malformed DTO/direct calls, saved-plan duration,
date boundaries, frozen inputs, unknown paidAt, target eligibility/history,
other held payments, consultation conflicts, grants and all four usage sources.
Six ordinary paid-first scenarios retained byte-for-byte identical responses to
the pre-change baseline. This verifies service/guard contracts with controlled
Prisma responses, not a real database, authenticated full-app or provider flow.
No verification script or new test/spec file was saved.

No schema/migration, frontend, production access, new spec files, commit or deployment.

#### R4F5C2: audited first assignment after captured-payment review

`POST /memberships/:id/review-apply` is ADMIN-only and accepts the original
`startDate`, reason, `mrp1` preview receipt and UUID request ID. Preview remains
read-only; a proposed result now includes an actor/member/payment/request/snapshot/
proposal-bound receipt expiring after five minutes or at Seoul midnight. It is
domain-separated from ordinary period-edit receipts. Blocked previews have no
receipt; missing signing configuration fails closed. Apply rereads after the member
activity fence inside SERIALIZABLE, never trusting the browser's proposed dates.

`MembershipReviewResolution` records who/when/why, the previous review timestamp,
explicit null-before dates, assigned exclusive-end period, saved plan, immutable
financial-fact fingerprint, request/receipt identity and grant movement count. It
is unique by payment and request. Payment originals remain uncaptured/null; money,
plan, provider approval date/key/method and receipts are not rewritten. The payment's
effective dates and review flag, resolution audit, permitted unused promotional
credit movements and rebuilt access cache commit together or roll back together.

Grant movements use a distinct `ADMIN_REVIEW_RESOLUTION` source. Full immutable
resolution and movement evidence is validated by future paid-first readers and
saved online-payment retries; later effective period edits do not change the
resolution anchor. Existing MANUAL_PAYMENT and PAYMENT_CONFIRMATION provenance
remain separate. Original dates are never backfilled from this manual assignment.

An already-saved identical request is resolved in a read-only transaction before
fencing or replanning, even after its original receipt expires. Actor, payment,
request payload and receipt identity must match; different reuse conflicts.
Historical replay reads only its payment's audits, so an unrelated later UUID
collision cannot invalidate its receipt. New requests check collisions before
writing. Access reconciliation occurs after commit and its failure cannot make
the committed save look unsuccessful. As with ordinary period edits, those
socket/camera hooks also run on replay and can perform routine access maintenance;
the saved membership-resolution replay transaction itself does not write or replan.
STAFF permissions are unchanged.

Migration `20261119021006_add_membership_review_resolution` was generated with
`prisma migrate dev --name add_membership_review_resolution --skip-seed
--skip-generate` and first applied to an explicitly approved, fresh disposable local
PostgreSQL database. It adds the audit table, indexes/relations and reflow enum value;
it does not rewrite existing payment/member data. Prisma Client was regenerated
locally, and migration status reported all 56 migrations up to date on that target.
The normal local development database was subsequently migrated with separate
approval on 2026-11-19: the loopback PostgreSQL target and all migration checksums
were verified, a private custom-format backup was created and read back, and
`prisma migrate deploy` applied the one pending migration without a reset or seed.
All 2,150 existing rows across 37 tables matched before/after checksums. Prisma Client
was regenerated; all 56 migrations are current and schema comparison found no drift.
Production has not been migrated. Apply this additive migration before running the
schema-dependent backend in any other environment; use compatible readers and
writers together before producing the new audit source.

Verification: build, non-mutating lint, the existing unit test, Prisma validation,
formatting and diff checks passed. Isolated receipt/evidence and mocked transaction
checks passed. Real Prisma/PostgreSQL checks passed 18 cases / 194 assertions for
atomic saves, same/different-request concurrency, saved read-only retries, stale or
expired previews, usage blockers and rollback after each write boundary. A separate
49-assertion compatibility run verified resolution -> manual -> online grant reflows,
subsequent ordinary period edits and read-only provider replay without changing
financial facts, grant originals or uncaptured payment originals. Both database runs
used synthetic fixtures only, with post-commit socket/camera adapters stubbed and
no provider calls; they are not production, real-provider or authenticated full-app
verification. No new spec or verification script was saved. No frontend change,
production access or deployment occurred; existing normal local data was preserved.

#### Paid-period original snapshots and adjustment audit foundation

`Payment.periodStart` / `periodEnd` remain the effective service dates. The nullable
`originalPeriodStart`, `originalPeriodEnd` (exclusive), and
`originalPeriodCapturedAt` are captured atomically on the first successful PAID
creation/transition: manual payment, verified member payment, or verified
consultation payment. Capture time is server time, not the financial `paidAt`.
Consultation confirmation uses that exact checkout link's retained dates, including
late successful payments of replaced/cancelled links. A missing, invalid, or
non-positive Seoul-day range still follows existing financial reconciliation but
does not receive a fabricated snapshot.

Already-PAID retries never fill or replace originals. Pending checkout creation,
replacement, pre-registration linking, receipt updates, refunds, and review-flag
updates do not capture/backfill them. Existing rows remain null without changing
their dates or timestamps. Existing ADMIN payment responses that return Payment
scalars also include these additive fields; member/public response mappers remain
unchanged. Grant originals and challenge benefits are outside this foundation.

`MembershipPeriodAdjustment` and `MembershipPeriodAdjustmentItem` provide
storage for the controlled paid-period adjustment flow. A header records the
exact member, target payment, actor and role, reason, occurrence time, unique request
UUID, and server-generated canonical-request fingerprint. Items record each paid
period's before/after exclusive dates and DIRECT/REFLOW kind, unique per operation
and payment. Restrictive foreign keys preserve referenced history. These tables
are written only by the guarded period-apply flow below, with no audit update/delete
endpoint; they are not database-enforced append-only storage against privileged SQL.
Apply validates member ownership, exactly one matching DIRECT item, valid ranges,
fingerprint-safe replay, stale previews, and challenge/refund restrictions.

Apply Prisma-generated `20261111053457_add_membership_period_audit` before this
backend and regenerate Prisma Client. It only adds three nullable Payment columns,
an enum, and empty audit tables/indexes/foreign keys. There is no legacy backfill or
data rewrite. Payments finalized by old code during rollout legitimately remain
`NOT_CAPTURED`; never infer their originals afterward. Application rollback can
leave the additive storage in place; do not drop it once snapshots/history exist.

This foundation does not add preview/apply endpoints, reflow paid/free periods,
alter pricing/refunds/challenge eligibility, or independently update User access
caches. Existing payment-success cache updates retain their behavior. Before future
effective-date edits, revisit manual/consultation replay comparisons that currently
depend on effective dates. Payment-date anchoring and free-credit priority remain
separate scheduling work.

#### Read-only paid service-period adjustment preview

ADMIN-only `POST /api/memberships/:id/period-preview` previews one exact UUID-v4
payment. Body: `{ startDate: 'YYYY-MM-DD', endDateInclusive?: 'YYYY-MM-DD', reason,
previewToken?: string }`.
Dates are strict date-only strings; reason is required, trimmed, and at most 500
characters. Omitting the end preserves the target's existing calendar-day duration
(not a fresh plan-month calculation). Explicit null is invalid. For example, moving
a stored November 11–December 10 period to November 21 proposes December 20 as its
inclusive end, without creating a free grant or altering the payment date/amount.

The endpoint uses one enforced PostgreSQL read-only, repeatable-read transaction.
Unknown IDs return Korean 404 errors and malformed inputs return Korean 400 errors.
Business restrictions return `status: BLOCKED` with typed Korean `blockers` and no
partial change list. A safe proposal returns `READY`, and an unchanged eligible
request returns `NO_CHANGE`. Every response includes `readOnly: true`,
`applySupported: true`, `requiresRevalidation: true`, `generatedAt`, Seoul timezone,
resolved requested dates/reason, and DIRECT/REFLOW before/after periods with day
counts. Display end dates are inclusive; timestamps explicitly use exclusive ends.
READY is advisory, not authorization or a promise that a later apply will succeed.

READY responses also include a signed `previewToken` and `previewExpiresAt`.
BLOCKED/NO_CHANGE responses return null for both. Receipts last at most five minutes,
capped at the next Seoul midnight. To recheck a proposal, send the same original
request (including whether the end was omitted) plus its token to this same
read-only endpoint. The authenticated admin, member, payment, normalized request,
full linked payment/grant state, source-challenge links, and resulting proposal
must still match. New relevant room/study/positive-attendance evidence is checked
again. Pending/refunded payments and cancelled grants participate in freshness,
but remain excluded from the existing active-period collision planner.

Expired, changed, or wrong-context receipts return Korean 409 errors requiring a
fresh preview; malformed token input returns 400. A valid recheck returns a fresh
receipt, not a reservation or permission to save. Receipts use a purpose-derived
HMAC key from the existing JWT_SECRET and a non-JWT `mpp1` envelope; they cannot be
used as login/access tokens. No token, reason, or raw financial evidence is persisted
or logged by this flow. Missing signing configuration fails closed (503).

Only a linked MEMBER's current/future PAID period is considered. Non-paid/refunded
payments, unresolved payment/refund review markers, any challenge-source linkage,
and missing/invalid/non-midnight active entitlement boundaries block the proposal.
Legacy original snapshots are not required and are never inferred or backfilled.
The existing financial records and original snapshots remain untouched.

Changing a start is limited to periods beginning Seoul today or later, with a
proposed start today/later and no workroom/session/positive-attendance evidence in
either the old or proposed period. Zero study seconds alone does not prove unused:
CamSession, StudySession, and StudyInterval rows (including BREAK or corrected
zero-length rows) count, as do PRESENT/LATE attendance or non-null firstStudyAt.
ABSENT/EXCUSED alone do not count. Waiting-room previews create no workroom rows.
Open temporal records are considered only through the captured reference time;
they do not by themselves imply usage in next month's scheduled period.

A period beginning before today must retain its start even if usage rows are
missing. Its end can change while retaining all elapsed dates, with an exclusive
end at least tomorrow's Seoul midnight. End-only extensions do not erase prior
usage; shortenings also check that removed dates contain no usage evidence. This
does not calculate or revise refund policy. Past-history corrections and any
broader historical late-start exceptions need a separately approved workflow.

Reflow follows the stored timeline's exact adjacency: each next paid period must
start at the previous period's old exclusive end. Only that connected chain moves,
preserving every later period's existing day count. Shortening can pull the unused
chain earlier; gaps stop the chain and separately scheduled periods stay fixed.
Duplicate/overlapping affected paid periods or proposed collisions with unchanged
paid periods block. Overlap with an uncancelled TRIAL or challenge grant in either
the old or proposed affected range also blocks; no grant is moved, consumed, or
cancelled by this preview. Cancelled grants are not active collision obstacles.

The resulting current/future paid-and-grant union must form one continuous access
window. `ACCESS_WINDOW_GAP` blocks any surviving internal gap, including an already
existing gap that the proposed edit would leave in place. Fully ended history is
ignored for this check. A leading wait until a single future window is allowed, so
a standalone unused paid period can start later. Touching/overlapping coverage is
merged for the check only; no grant is moved and no uncovered day becomes access.
This guard is necessary because the access cache has no automatic promotion between
separate future windows. Automatic activation across gaps is a separate slice.

The preview never writes dates, access caches, audit rows, attendance, study data,
or grants; it does not call reconciliation, gateways, sockets, or payment-receipt
URL signing.
No schema migration or frontend control is added here. The transactional apply below
reuses this evaluator inside its own fenced transaction, rather than trusting an
earlier read-only response or starting a second preview transaction.

#### Guarded paid service-period apply

ADMIN-only `POST /api/memberships/:id/period-apply` accepts one UUID-v4 payment ID
and `{ startDate, endDateInclusive?, reason, previewToken, requestId }`. Dates and
reason have the same strict validation as preview. The original signed preview
receipt and a UUID-v4 request ID are required; caller-supplied actor/status fields
are not accepted. Preserve whether the end date was omitted. Preview is still
read-only, while Apply is the only new writer of effective paid dates and audits.

Apply resolves the member ID outside the transaction only as a routing hint, then
uses `fenceMemberActivity` as the first data statement in a SERIALIZABLE transaction.
It checks the globally unique request ID, revalidates ownership and the full signed
preview/snapshot/proposal, gap policy, and actual usage inside that transaction.
Every changed payment must pass original/legacy replay-evidence validation. The
latest audit's after-period must match its current effective period, and the new
server occurrence time must be strictly later than previous affected audits; clock
rollback or ambiguous timestamp ties fail closed rather than inventing history.

Compare-and-set updates change only `Payment.periodStart` and `periodEnd` (plus
Prisma's normal `updatedAt`). One audit header and DIRECT/REFLOW items are inserted,
and User access caches are rebuilt from the persisted paid/grant timeline in the
same transaction. Original snapshots, paidAt, amount, planMonths, pricing/refund
facts, receipts, memos, grants, and study/attendance history are not modified.
The original token's expiry and Seoul date are rechecked just before the callback
returns. Any failure rolls all date/cache/audit writes back. Serialization conflicts
and request-ID uniqueness races retry the complete transaction a bounded number
of times; exhausted conflicts return Korean 409 errors.

The response is `{ status: 'APPLIED', replayed, adjustmentId, requestId, userId,
targetPaymentId, actorUserId, actorRole: 'ADMIN', occurredAt, reason,
timeZone: 'Asia/Seoul', changes }`. Changes use the same DIRECT/REFLOW before/after
inclusive display dates, exclusive timestamps, and day counts as preview, read
from the stored audit rather than today's mutable Payment records.

Retry a lost response with the SAME request ID, original receipt, date inputs, and
reason. A server fingerprint binds actor/member/target, normalized inputs including
omitted-end semantics, and the exact receipt hash. An identical committed retry
returns the stored result with `replayed: true`, even after the receipt expires or
another adjustment changes the timeline. It does not write another audit or rebuild
dates again. Reusing the ID with different inputs/receipt/actor/target returns 409.
A refreshed preview receipt requires a new request ID. Raw receipts are not stored
or logged. A fresh request with stale/blocked/unchanged preview cannot apply.

After commit, both new applies and successful replays refresh authenticated socket
membership and call the existing camera-access reconciliation (including waiting-room
previews). External provider calls are never inside the transaction. Failures are
logged without turning a committed save into an HTTP failure. Existing recurring
reconciliation retries access cleanup; the response does not claim instantaneous
LiveKit eviction or provider success. Protected authorization uses the saved dates.

No schema/migration, frontend control, memo-edit endpoint, refund functionality,
ordinary-free-credit rescheduling, or challenge-benefit editing is added here.

#### Paid retry safeguards before service-period apply

Manual-payment and already-paid replacement-checkout retries compare their date
terms against captured original periods, not mutable effective service dates.
Legacy payments with no original snapshot can use the validated earliest audit
before-period; ambiguous or inconsistent audit evidence fails closed. Without any
audit, the legacy current-period fallback is retained. This never backfills original
snapshots. Manual requests did not persist the originally requested start, so their
existing compatible-start (`requested <= baseline start`) rule remains; exact
original-request reconstruction is not claimed. Catalog-dependent pricing now
applies only to new payments/quotes after the replay checks described below.

Already-paid consultation confirmations still validate ownership and financial
terms, then return the settled payment without rejecting an audited effective-date
change. First reconciliation retains date/financial checks and existing late-payment
and duplicate-gateway-key protections. New replacement links still enforce the
start-date gate; replaying an existing replacement does not create a new link.

The old refund calculation/write routes are retired rather than selecting a new
refund basis. The guarded Apply consumer above now uses these retry safeguards
and the member coordination protocol below.
A read-only preview receipt alone does not close concurrency races,
revoke issued LiveKit tokens, or reserve the membership timeline.

#### Catalog-independent payment retries (R4D2A)

Manual-payment request IDs, pending consultation-link reissues, and replacement
retries are resolved before new-order catalog pricing validation. Discount amount
and trimmed reason still undergo stable input validation, including nonnegative
integer amounts and reason/admin requirements for a positive discount. Existing
records must match the requested member/plan/discount/date and other existing
replay checks; an old discount is not rejected merely because it exceeds a later
catalog price. The manual compatible-start rule and original/audited-period
evidence remain unchanged.

Unchanged consultation-link reissues and replacement retries return the saved
quote's amount, not a price recomputed from the live catalog. Stored amount,
discount evidence, refund basis, and service periods are not rewritten. Reissuing
a pending link retains the existing expiry refresh and sibling-cancellation
behavior; replacement retries return the existing replacement ID. Explicit new
replacements continue to create a new quote and retain the supersession trail.
New manual payments and new checkout quotes still enforce current catalog pricing
and discount limits inside the serializable transaction. Existing date gates,
status checks, bounded transaction retries, payment-confirmation reconciliation,
and receipt/history behavior remain in place.

This slice does not change catalog prices, duration rules, frontend contracts,
schema, or historical records. New-order stale-price acknowledgments, optional
depositor input, and ordinary-free-credit scheduling are separate work; the
acknowledgment contract is now provided by R4D2B below.

#### Optional price confirmation contract (R4D2B)

The following existing POST bodies now accept `expectedAmount?: number`:

- `/api/memberships/checkout` (member purchase/renewal)
- `/api/memberships/manual` (manual payment)
- `/api/memberships/consultations/:id/checkout` (new link or unchanged reissue)
- `/api/memberships/consultations/:id/checkout/replace` (explicit replacement/retry)

This is the final KRW amount the client reviewed **after discount**, not the
standard plan price or a caller-selected price override. It must be a JSON integer
from 1 through 2147483647. Omission preserves the existing client behavior; explicit
null, numeric strings, booleans, arrays/objects, fractional, zero/negative, and
out-of-range values return 400 rather than falling back to legacy mode. The DTO
preserves the raw JSON type despite global implicit conversion. The pricing helper
also validates direct service calls defensively. Existing discount validation is
unchanged; an invalid new-order discount can still return its existing 400 error.

For genuinely new manual payments, member orders, consultation links, and explicit
replacements, the acknowledgment must equal the server-calculated `pricing.amount`.
The check runs before payment creation, membership-window writes, supersession,
expiry refresh, or sibling cancellation. It never supplies a stored amount.
For existing manual request-ID replays, unchanged pending-link reissues, and
PENDING/PAID replacement retries, compare to that exact saved payment's `amount`,
not today's catalog. Existing member/plan/discount/reason/date compatibility checks,
original/audited-period evidence, and lifecycle restrictions still apply. A legacy
request retried with the saved amount is accepted; a supplied different amount is
not. A failed acknowledgment never changes the saved quote or extends link expiry.

A valid but different amount returns HTTP 409 with `{ statusCode: 409,
code: 'PAYMENT_PRICE_CHANGED', message: <Korean review-required message> }`.
Clients must review the current quote/payment and obtain deliberate confirmation;
do not silently replace `expectedAmount`, omit it after failure, or automatically
resubmit at a new price. After an uncertain write outcome, retain the original
request ID/target and payload and reconcile the existing result before starting a
new request. Responses retain their existing shapes and saved financial values.

This is opt-in compatibility support, not proof of human consent, a price lock,
a stored acknowledgment/audit, a catalog-version guarantee, or new idempotency.
Member checkout still creates a fresh PENDING order per call; existing confirmation
and webhook handling stay unchanged and verify the saved amount. Old clients that
omit this field still have no stale-displayed-price protection. Roll out this
backend before frontend adoption; older backends reject the added body field.
Do not switch catalog prices until all relevant frontend paths send the reviewed
amount and handle conflicts. No frontend, catalog price, duration, schema/migration,
payment history, receipt/refund evidence, or production data changes occur here.

#### New-payment catalog prices (R4D3A)

The shared `PLANS` catalog now totals KRW 150,000 / 260,000 / 330,000 for
1 / 2 / 3 months. Only totals change; plan keys, `months`, `days` metadata,
calendar-month period calculation, and exclusive end dates remain unchanged.
New manual payments, member purchase/renewal orders, consultation checkout links,
and explicitly new replacement links use this catalog through the existing
pricing helper. Existing discount validation remains in place until the separate
payment-entry simplification slice.

No existing Payment or grant is migrated, repriced, or backfilled. Manual
request-ID replays, unchanged pending-link reissues, replacement retries, and
confirmation of issued orders retain their saved amount, discount/refund basis,
and original/effective-period evidence under the existing compatibility and
lifecycle checks. Provider verification still uses the saved payment amount,
not today's catalog. A genuinely new replacement gets a new quote; its old
payment and supersession trail remain intact.

`CURRENT_REFUND_MONTHLY_BASE` already derives from the one-month catalog total,
so the existing helper snapshots KRW 150,000 on newly created payments only.
Historical snapshots and the schema default are not rewritten. This does not
reactivate the retired refund endpoints or introduce a refund workflow.

R4D2B's `expectedAmount` guard rejects a stale reviewed amount before new payment
or membership writes. It remains optional for compatibility: old clients that
omit it are not protected against stale displayed prices. Before releasing this
catalog change, deploy and verify the R4D2A/B backend safeguards and R4D2C client
adoption across manual entry, consultation links/replacements, and member
purchase/renewal. Avoid a mixed-version price cutover; verify the live catalog
and client conflict/retry handling before enabling the new prices. Local code
and mocked checks are not deployment or real-provider verification.

This slice does not change frontend layout, depositor requirements, schema,
free-credit scheduling, challenge benefits, or production data. Simplifying
the legacy payment-entry screen is separate work; preserve receipts, payment
history, pagination, and audited service-period editing throughout.

#### Optional manual-payment depositor name (R4D3B)

ADMIN-only `POST /api/memberships/manual` now permits omitting `depositorName`.
For a genuinely new payment, omission stores `null` in the existing nullable
column; it never substitutes the member's name or another invented value.
When supplied, the value must remain a nonblank JSON string of at most 30
characters before trimming. Explicit null, empty/whitespace-only text, nonstrings,
and longer strings return 400. The DTO preserves the raw JSON type despite
implicit conversion, and the service defensively validates before its transaction.
Valid names are trimmed as before. Other required fields remain required.

Manual request-ID retries still compare the normalized name strictly against the
saved Payment value. An omitted name matches only a saved null; an existing named
payment must be retried with its original name. Omission is not a wildcard, a clear
operation, or permission to update a historical row. A different name, adding one
to a saved null, or omitting a saved name returns 409 without another payment or
membership-window write. Existing saved-price, discount, memo, paid-date, and
original/audited-period replay checks remain unchanged, including bounded retries
and the existing post-success socket/access refresh behavior.

Deploy this backend before a frontend that omits the field; older APIs require it.
Frontend recovery must retain the original request ID and payload, including any
depositor name from a pre-upgrade uncertain save. Do not silently drop that name,
generate a replacement request ID, or resubmit as a new payment after a conflict.
The frontend form itself remains unchanged in this backend-only slice.

No schema migration, backfill, payment-history rewrite, price/date policy change,
or receipt/refund evidence change is introduced. Historical depositor searches and
payment-list pagination remain available. Checkout links and member purchase
contracts are unchanged; this only relaxes new manual-payment name omission.

#### Optional reason for manual-plan discounts (R4E1)

ADMIN-only `POST /api/memberships/manual` accepts a positive discount without a
separate `discountReason`. Omitted or blank reasons normalize to null on a new
payment; supplied reasons remain trimmed and stored. The authenticated discount
actor is still required and retained. The existing guarded `User.notes` API stays
the single shared member memo: this flow neither reads/copies that memo into the
discount reason nor writes it. Historical payment memos and reasons are preserved.

The optional-reason policy is explicit only at the manual service's normalization
and new-pricing calls. Shared pricing defaults, consultation checkout/replacement
reason requirements, DTO validation, and member checkout behavior are unchanged.
New payments still use the selected catalog plan, a nonnegative integer discount
strictly below its total, and the existing reviewed-amount check. Zero/negative
payment totals, extra charges, and amount-only payments are not enabled here.
Membership duration and date computation remain independent of the discount.

Manual request-ID retries still compare the normalized reason exactly with the
saved value. Omission matches only a saved null; omitting/changing a legacy reason
or adding a reason to a saved null returns 409 without creating another payment
or rewriting membership dates. Matching retries use the saved price and original
or audited period evidence, not current catalog limits or adjusted effective
dates. Existing post-success socket/access refresh behavior remains unchanged.

No schema/migration, price change, historical backfill, frontend change, or new
spec file is introduced. Deploy this backend before a frontend sends reasonless
discounts; preserve complete original payloads for uncertain pre-upgrade retries.

#### Payment-kind and pricing-snapshot foundation (R4E2)

`Payment.kind` now distinguishes `MEMBERSHIP` from `AMOUNT_ONLY`. The generated
migration defaults existing and legacy-client inserts to `MEMBERSHIP`, makes
`planMonths` nullable, and adds nullable `baseAmount` / `extraAmount` snapshots.
It does not recalculate amounts, dates, refunds, memos, receipts, or timestamps.
Existing pricing snapshots remain null (not captured), never reconstructed from
today's catalog. Newly created membership payments/quotes explicitly use the
membership kind and snapshot the selected base price and zero extra amount.
Reissues, confirmations, and retries retain their original nullable snapshots.

This is a storage and reader-safety foundation, not an amount-only writer. Existing
request DTOs still require a standard plan; none accept a payment kind or extra
charge. There is no new endpoint, amount-only creation, price override, or general
kind/date editor. New membership duration still comes from the selected plan,
independent of discounted money. Extra-charge and amount-only creation remain
separate slices after compatible financial-history frontends are ready.

Financial admin/member histories retain all kinds, including receipts and existing
pagination. Member history exposes kind and nullable plan/pricing values without
inventing plan months. Membership timelines and access-cache rebuilds select only
membership payments. Period previews explicitly block amount-only targets and
exclude amount-only siblings from the planner, even if a malformed record has
service dates; malformed membership periods still reach the existing blockers.
Apply's compare-and-update and original-period evidence checks also require the
membership kind. Preregistration linking and retired challenge eligibility cannot
consume amount-only records. Financial payment counts retain their prior meaning.

Member/public/provider confirmation checks reject or ignore non-membership records
before paid-result shortcuts, gateway verification, and entitlement writes. Public
checkout links retain generic unavailable errors. Transactional rechecks and write
predicates enforce the same purpose, while gateway transaction-key uniqueness
remains global across kinds. Manual membership request-ID replay cannot reinterpret
an amount-only record; saved prices, original periods, and exact legacy payload
comparisons remain authoritative.

New preview snapshots include kind/base/extra fields. Unapplied pre-upgrade preview
tokens therefore need a fresh preview; already-completed period-adjustment retries
keep their existing request fingerprint and stored audit response. No old audit is
rewritten or new history inferred. The single member memo remains independent.

Apply Prisma-generated `20261117051239_add_payment_kind_and_pricing_snapshots`
before this backend, then explicitly run `npx prisma generate`. Keep amount-only
writes disabled until all backend processes/readers and admin/member history UIs
are compatible; older code assumes every payment has a plan. Do not roll back to
that code after introducing amount-only records, or drop the new fields as an app
rollback. This local slice includes no frontend, production, new spec-file, or
challenge-reactivation changes.

#### Extra charges on manual membership plans (R4E3)

ADMIN-only `POST /api/memberships/manual` accepts `extraAmount?: number` for a
selected 1/2/3-month plan. Omission means zero; explicit zero is accepted. The
field must be a JSON integer from 0 through 2147483647. Null, numeric strings,
booleans, arrays/objects, fractions, negative and out-of-range values are rejected
without coercion, including under global implicit transformation. The service
also validates the raw extra amount before its transaction.

For a new payment, the server calculates `baseAmount - discountAmount + extraAmount`
from the selected catalog plan. The confirmed policy permits a positive discount
and extra charge together, superseding the earlier separate-adjustment restriction.
Standard-price, discount-only, extra-only and combined payments are supported.
Existing discount limits and optional manual reasons remain unchanged: a discount
must be strictly below the selected plan's base price even when an extra charge
is present, and zero/negative totals remain unsupported. The final total must fit
a positive PostgreSQL Int (at most 2147483647). These checks precede payment and
membership-window writes.
Extra charges require the authenticated administrator; `confirmedById` retains
the actor. The separate shared member memo is never read, copied, or updated here.

New records retain `kind: MEMBERSHIP`, the selected `planMonths`, the catalog
`baseAmount`, the exact `extraAmount` and the final `amount`. Membership dates
continue through the unchanged plan-month calculation; extra money never adds
service days. Original-period capture, paid date, receipts, existing renewal
queuing, grants and challenge protections retain their prior behavior.

Manual replay resolves the original request ID before new-order pricing/total
rules. It compares the extra amount as well as the existing member/plan/discount/
reason/date/memo/depositor facts. A saved positive extra must be resent exactly;
omitting, zeroing or changing it returns 409. Both saved adjustments must match
individually; changing them by equal amounts to keep the same final total still
returns 409. Legacy null extra snapshots match
only omitted/zero requests for compatibility and remain null in storage and
responses, not backfilled or presented as a captured zero. Replays never compare
the saved base to today's catalog or recalculate the saved total. Saved prices and
original/audited date evidence remain authoritative, even after catalog/date edits.
The existing post-success socket/access refresh still occurs on successful replay.

`expectedAmount` keeps its existing optional compatibility contract. When supplied,
it must equal the new calculated total or exact saved replay amount; mismatch is
409 `PAYMENT_PRICE_CHANGED`, before any write. Future UI confirmation and recovery
must retain the full original payload, including extra amount, and never silently
replace/drop it. Old clients that omit acknowledgment retain their existing lack
of stale-price protection. Deploy this backend before enabling extra-charge input.

This is manual-payment-only: consultation links/replacements, member/public
checkout, gateway verification, existing financial history and refund evidence are
unchanged. No schema/migration, frontend, new spec file, amount-only creation,
production data change, or deployment is part of R4E3.

#### Amount-only manual payment registration (R4E5)

ADMIN-only `POST /memberships/manual-amount` records an already received payment
without a membership plan. Required JSON body: `{ requestId, userId, amount,
paidAt }`. The request ID is UUIDv4, the member ID is a UUID, and both are
canonicalized to lowercase. `amount` must be a raw JSON integer from 1 through
2147483647; null, strings, booleans, fractions and out-of-range values are rejected.
`paidAt` is exactly `YYYY-MM-DD`, validated as a real date no later than today in
Asia/Seoul and stored at Seoul midnight. There is no catalog lookup or separate
`expectedAmount`: the entered amount is the complete reviewed total.

The strict DTO rejects plan, service-date, discount, extra, memo, receipt and other
unknown fields. The authenticated actor is rechecked as an active ADMIN inside a
SERIALIZABLE transaction. New targets must be MEMBER accounts; inactive, blocked,
expired and pre-registered members may still have an actual payment recorded.
This does not change their registration/access state. Existing clients and the
separate selected-plan `/memberships/manual` contract remain unchanged.

New rows are PAID / TRANSFER / AMOUNT_ONLY, with no plan, base/extra price basis,
effective service dates or original-period snapshots (all null). Discount is zero
with no reason/discount actor. `refundMonthlyBase` is explicitly zero so the old
schema default is not mistaken for an amount-only plan price. The original
confirming administrator and paid date are retained. Null base/extra values here
mean not applicable; legacy membership null snapshots still mean not captured.

The existing global unique `manualRequestId` protects both kinds. Resolve it before
checking a new target or creating a row. Matching member/amount/paid-date retries
return the saved payment without updates; changed facts, incompatible saved
structure or cross-kind reuse returns 409. Case-equivalent UUIDs resolve the same
attempt. Bounded P2002/P2034 serialization retries re-read the saved request rather
than making a second payment. An authorized retry never resets status, receipt,
timestamps or the original actor, and never adopts another request ID silently.
This is persistent request-ID idempotency, not deduplication across different IDs.

Receipts use the unchanged ADMIN `POST /memberships/:id/receipt` after a known
successful payment; payment retries do not re-upload or overwrite them. Existing
admin/member history and pagination already include amount-only records. There
are no User writes (including notes, startDate, membershipEnd or updatedAt), access
rebuilds, grants, challenge changes, period audits, gateway/provider calls, or
socket/camera reconciliation in this route.

No schema migration, generated-client change, frontend edit or backfill is needed.
Keep all backend readers and the R4E4 financial-history frontend compatible before
enabling this writer in production; old code assumes every payment has a plan.
This local slice does not deploy, connect to production or create real payments.
The endpoint is wired, but the frontend entry control remains R4E6. Inline mocked
checks are not proof of real database concurrency or production execution.

#### Member activity coordination before service-period apply

`fenceMemberActivity(tx, userId)` must be the first data statement in an outer
SERIALIZABLE writer transaction, before reading member eligibility, dates, or usage.
It performs a parameterized no-value-change User update. This is a physical
row-version write, not a read-only lock; all User values, including `updatedAt`,
remain unchanged. A conflicting transaction retries its entire callback with a
fresh snapshot. Shared retries recognize Prisma P2034 and raw-SQL P2010 with
PostgreSQL 40001/40P01; unrelated errors are not retried. Existing bounded attempt
counts and Korean conflict responses remain in place. No schema or migration is
needed. Normal activity now incurs this extra database write/lock per transaction.

The protocol is used by authorized camera-off participant binding, camera
activation/recovery/switch/resume, camera pause/closure and blocked-member study
closure, standalone study writers, per-member schedule reconciliation, manual
attendance, and standalone per-member verified-attendance reconciliation. Nested
study methods reuse their outer caller's fence. Read-only study status and global
attendance cursor work do not acquire it. Leave-triggered nested attendance remains
unchanged: positive automatic attendance derives from existing STUDY evidence,
not independent admission or first-use creation. Future independent usage writers
must acquire the same fence before their reads, rather than adding a late lock in
a nested helper.

Authorized LiveKit binding rechecks role, activation/block status, expected branch,
and membership access both at the incoming event time and fresh server time under
the fence. Activation applies that same branch/current-access check on every path.
LiveKit generation timestamps and compare-and-set checks are preserved; waiting-room
previews are unchanged. Webhooks distinguish ineligible admission from stale
bindings and recheck current ineligibility before eviction. An old event alone must
not evict a currently eligible newer participant or rewrite their current study.
Access loss observed during activation closes study using fresh server time, capped
by the existing membership-expiry logic, not the delayed publication timestamp.
LiveKit binding-generation timestamps remain separate and retain the event time.

`trackParticipantForEviction` is separately fenced but deliberately permits tracking
an ineligible member. It never activates a camera or starts study. Existing cleanup
behavior is preserved: unauthorized-entry removal requires successful exact binding;
currently ineligible removal is still attempted if tracking fails. LiveKit network
calls and presence notifications stay outside database transactions.

Manual attendance keeps its existing manager branch authorization inside the
transaction and still permits historical corrections, even for inactive/blocked
members. Attendance/timetable/break policies are not changed. Activity that commits
before a future fenced apply must be visible to that apply's fresh usage check;
admission after apply must recheck the newly committed access dates. Manual
corrections remain deliberate manager actions rather than room admission.

The guarded Apply endpoint above now uses this fence first, revalidates the full
timeline/receipt and usage, preserves financial facts, writes audit history, and
rebuilds access caches. Post-commit access reconciliation remains necessary:
previously issued LiveKit tokens are not revoked merely by taking a database fence.

### Realtime — Socket.IO (`EventsGateway`) ✅ NEW (built)

- Handshake JWT auth → rooms `user:<id>` + `admins`. Helpers: `emitToUser`, `emitToAdmins`,
  `broadcast`. Events: `connected`, `onlineCount`, `ping/pong`, **`notice`** (공지),
  **`notification`** (알림), **`bell`** (교시/일과 경계). `RealtimeModule` exports `EventsGateway` and runs
  `ScheduleModule.forRoot()` (so all `@Cron` work). Bell cron lives in `bell.service.ts`.

---

## 10. Confirmed business rules

These are 대표님-decided — build to them:

- **Attendance auto-recorded**; manager edits. Entry remains available throughout a regular
  study period. The first verified study time is kept: clock minute 0 (`<60s`) is PRESENT,
  minutes 1–15 (`60–959s`) are LATE, and minute 16 onward (`>=960s`) is ABSENT while preserving
  `firstStudyAt` and exact `lateSeconds`. A member verified before minute 16 may re-enter during
  the same period without changing that original result. Late entry still records real study
  duration from the verified entry time.
  Re-entry keeps the earliest still-verified STUDY fact; camera reconciliation may correct or
  retract a provisional automatic fact. A manager correction (`markedBy`) remains the official
  status. When a regular period ends, the server finalizes the row: verified STUDY remains
  PRESENT/LATE/late-entry ABSENT, approved leave coverage becomes EXCUSED, and an otherwise
  eligible member is ABSENT. Approved coverage also prevents a voluntary late entry from being
  worsened to ABSENT. FULL leave covers all seven work periods, MORNING covers displayed periods 1–2, and
  AFTERNOON covers periods 3–7; active fixed/special leave covers its explicit timetable slots.
  Monday through Sunday and public holidays all follow the same attendance timetable. A manager
  may explicitly mark an approved rest as EXCUSED (`기타/사유`). Same-day leave changes reconcile
  ended automatic rows, while manager-marked rows always win. On the first successful API startup
  after rollout, the server creates a checkpoint; automatic finalization starts only with full
  periods beginning after that checkpoint. It then resumes after ordinary API restarts without
  backfilling pre-rollout dates. An ended period is finalized
  once after a two-minute camera-reconciliation settling delay, with at most two period-end groups
  processed per scheduler tick. If this release is rolled back after that checkpoint is created,
  remove only the `regular-attendance-v1` cursor row before redeploying the feature; otherwise the
  later deployment intentionally resumes the old cursor.
  No separate admin entry grant is required after the cutoff; regular-period entry remains open
  and attendance follows the arrival policy above. Scheduled breaks and Seoul
  22:00–09:00 (`[22:00, 09:00)`) are free-entry windows; exactly 09:00 resumes normal timetable
  entry rules.
  Camera loss is handled internally by LiveKit reconciliation; there is no automatic
  MediaPipe/admin alert feature. Managers can send manual camera warnings.
- **The timetable provides the default study-recording state.** A unique regular study period
  (`slot > 0`, not a break) records automatically. Scheduled breaks and Seoul 22:00–09:00 pause
  recording by default, but a member can explicitly start voluntary study there after the exact
  active, unmuted LiveKit camera is verified. A member's explicit rest lasts until they resume or
  the next regular study period starts; an unavailable-camera `SYSTEM` break is never overridden
  by the timetable. Slot 0, daytime timetable gaps, and overlaps fail closed. ADMIN can review
  each member's Seoul 22:00–09:00 study blocks and durations without an automatic cheating label.
  Waiting-room LiveKit previews are subscribe-only and bypass study-room entry, but current
  account, role, branch, status, and membership eligibility are revalidated; stale or malformed
  preview participants are revoked without creating camera sessions.
- **Daily workday announcements are realtime bell payloads.** The existing 09:00
  `periodStart` includes one structured `announcement` with a deterministic daily ID. Exactly
  22:00 emits `workdayEnd` after schedule reconciliation with its own deterministic ID. The
  frontend uses those IDs together with a Seoul 06:00 announcement-day boundary: a fresh eligible
  app entry shows the appropriate morning/night action once per browser, the live 09:00 payload
  keeps its schedule sound without stacking another modal, and the live 22:00 payload offers the
  verified continue action. Popup clicks never create study time directly; camera binding and the
  verified study-resume path remain authoritative. Socket payloads are not persisted, and exact
  once-per-user behavior across devices would require a server-side claim contract.
- **Leave** = 월차/오전반차/오후반차; weekly 3-unit budget. Members can apply for Seoul today
  or a future date, but not a past date. Calendar shows past leaves; cancel only future (#5).
  Admin can add **외출/모의/스터디** to a member's calendar (#5).
- **One global timetable**, all branches. Students see each other (intentional).
- **4주 공부 도전 — 종료됨:** 신규 참여, 기존 진행/예정 도전의 자동 처리 및 종료 요청을
  모두 중단한다. 이미 부여된 이용기간과 기록은 변경하지 않는다. 위 retirement 항목이
  현재 운영 정책이며, 아래 내용은 기존 기록을 해석하기 위한 과거 규칙이다.
  **과거 규칙:** 새 규칙(v2)은 매주 60시간을 각각 달성해야 한다. 주차 종료 후
  2분의 기록 정산 시간을 둔 뒤 한 주라도 미달이면 도전은 즉시 FAILED로 종료되고,
  이후 주차는 공부시간 0이 아닌 `SKIPPED(미진행)`으로 기록한다. 이때 해당 도전이
  만든 `CHALLENGE_EXTENSION`만 취소하고 실제 결제/보상 이용권은 유지한다. 기존 v1
  참여자는 동의 당시 규칙대로 4주 전체를 정산한다. 4주를 모두 달성하면 1개월
  `CHALLENGE_REWARD`를 받고, 그 보상 이용권으로 다음 도전에 연속 참여할 수 있다.
  유료 이용권은 1개월분당 1회, 도전 보상 이용권은 1회 참여 기회를 제공한다. 참여
  확정 시 성공·미달성·취소·중도 포기 여부와 관계없이 해당 기회를 사용하며 복구하지
  않는다. 조기 종료나 취소 뒤에도 처음 확정한 4주 기간이 끝나기 전에는 새 도전을
  시작할 수 없다.
  회원·관리자의 자발적 종료 요청은 시작 전 `CANCELLED`, 시작 후 `WITHDRAWN`으로
  구분하며 둘 다 종료 상태다. 결제 환불처럼 별도 운영 사유로 종료되는 도전은 그
  처리 사유와 lifecycle 기록을 기준으로 표시한다. 종료된 도전의 남은 `PENDING`
  주차는 화면에서 진행 중으로 취급하지 않고 미진행으로 표시하며, 회원의 최근 결과와
  관리자 상세의 lifecycle 기록에서 종료 이유를 확인할 수 있어야 한다.
  배포는 `SKIPPED` 호환 DB/리더/화면을 먼저 배포한 뒤, 별도 릴리스에서 신규 참여
  규칙 버전을 v2로 전환한다.
  참여 확정과 취소·중도 포기는 수정 불가능한 lifecycle event로 남긴다. 이벤트에는
  대상 도전, 행위자와 당시 역할, 처리 경로, 실제 처리 시각, 요청 ID를 기록하고,
  참여 확정에는 동의한 규칙·기간·동의 방법을, 종료에는 사유를 함께 기록한다. 기존
  참여 기록에는 확인할 수 없는 동의나 행위자를 추정해 소급 입력하지 않는다. 관리자는
  회원에게 최신 규칙과 정확한 4주 기간을 안내하고 전화·대면·서면으로 받은 동의 시각과
  근거를 기록한 뒤에만 대신 참여를 확정할 수 있다. 상담의 도전 관심 표시는 동의 증거가
  아니며 자동 참여로 전환하지 않는다.
  공통 종료 엔진은 서버 시각과 저장된 도전 기간으로 자발적 시작 전 취소와 시작 후
  중도 포기를 결정하고, 하나의 serializable transaction에서 남은 주차 미진행 처리,
  해당 도전 전용 연장 회수, 이용기간 재계산, 종료 lifecycle 기록을 함께 처리한다.
  저장된 도전 종료 시각 이후에는 자발적 종료로 결과를 바꿀 수 없으며, 먼저 서버의
  성공·실패 정산 결과를 확인해야 한다.
  회원은 `POST /api/study-challenges/:challengeId/terminate`에서 종료 결과를 명시적으로
  확인한 뒤 본인의 도전만 종료할 수 있다. 처리 경로와 사유 코드는 서버가 고정하고,
  브라우저는 상태·행위자·종료 종류를 선택할 수 없다. 관리자는
  `POST /api/study-challenges/admin/:challengeId/terminate`에서 종료 결과를 확인하고
  비어 있지 않은 관리 사유를 남긴 뒤 도전을 종료할 수 있다. 관리자 처리 경로와 사유
  코드도 서버가 고정하며 참여 기회와 기존 4주 제한은 복구하지 않는다. 이 관리자 종료는
  결제 환불이 아니며, 종료된 환불 등록 경로를 다시 활성화하지 않는다.
  관리자는 `GET /api/study-challenges/admin/enrollments/:userId`에서 회원의 최신 참여 가능
  여부·규칙·다음 4주 기간을 먼저 확인하고,
  `POST /api/study-challenges/admin/enrollments/:userId`에 최신 규칙 버전과 동일 기간,
  `confirmedMemberConsent=true`, 실제 동의 시각·방법·근거를 보내 대리 등록한다. POST는
  미리보기 결과를 신뢰하지 않고 회원 상태·이용권 참여 기회·기존 4주 제한·기간 겹침을
  동일한 serializable 참여 transaction에서 다시 확인한다. 행위자와
  `ADMIN_ASSISTED` 처리 경로는 인증된 관리자와 서버가 고정한다.
- **종 설정 = 계정 저장** (UserPref): 소리/진동/무음 + 볼륨 + 다크모드 + 팝업 + 교시별 override.
- **공지 = 전체(broadcast) / 알림 = 개인(targeted)**. 게시판 = 공지 + 1:1 문의(Chat).
- **미리보기:** 로그인=가상, 대기장=실제 랜덤. **"현재 N명" = 가입자 수.**
- **Kakao:** 전화/화상 **예약확정 → 알림톡 자동발송**(Solapi); **질문하기/바로시작 → 카카오 채널 1:1 채팅** 링크. 1:1 화상상담 = 3rd-party 링크(관리자 붙여넣음).
- **결제 (확정):**
  - **카드만** 앱 내. 계좌이체는 앱 밖(계좌번호 전달)→**관리자 수동기록**. 카카오/네이버페이 ❌.
  - **PG = 토스페이먼츠.** 선불 1회, 자동결제 없음.
  - **환불 기능 종료:** 앱 내 환불 계산·신규 환불 등록은 제공하지 않는다. 기존 결제·환불 기록과 증빙은 보존하며, 이용기간 수정은 별도의 감사 기록이 남는 흐름으로 처리한다.
  - **현금영수증** 시스템 미포함(단말기 수동). **신규 결제 플랜:** 1/2/3개월 = 15/26/33만(기존 결제 금액 보존). **연장 누적.**
  - **영수증 사진 = 관리자 첨부.** 만료 **재등록기간 D-5**부터 회원 알림.

---

## 11. External integrations

All three run in **stub mode** until `.env` keys exist (no code change to go live).

| 연동                  | 모듈                                    | 실서비스 전환                                                                                                                           |
| --------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Kakao 알림톡**      | `notify/alimtalk.service.ts`            | 카카오 채널 + Solapi 가입(사업자등록증) + 발신프로필 + **템플릿 승인** + `SOLAPI_*` 키. 템플릿 변수 `#{이름}#{날짜}#{시간}#{상담방식}`. |
| **카카오 채널 채팅**  | (프론트 링크)                           | 채널 URL `pf.kakao.com/_xxxx`                                                                                                           |
| **PG (토스페이먼츠)** | `membership/payment-gateway.service.ts` | 토스 가입(사업자등록증+정산계좌) + `PG_*` 키 + verify/cancel 실제 호출 채우기                                                           |
| **Storage (영수증)**  | `storage/storage.service.ts`            | R2/NCP **비공개** 버킷 + `STORAGE_*` 5개 + `npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner`. 5분 서명 URL로만 노출.             |

`.env` additions (empty = stub):

```env
SOLAPI_API_KEY=  SOLAPI_API_SECRET=  SOLAPI_PF_ID=  SOLAPI_TEMPLATE_CONFIRM=  SOLAPI_SENDER=
PG_SECRET_KEY=  PG_CLIENT_KEY=
STORAGE_ENDPOINT=  STORAGE_REGION=auto  STORAGE_BUCKET=  STORAGE_ACCESS_KEY=  STORAGE_SECRET_KEY=
```

---

## 12. Setup & commands

**Core `.env` (gitignored):**

```env
DATABASE_URL="postgresql://<user>:<password>@localhost:5432/<dbname>"
JWT_SECRET="<long-random-string>"
JWT_EXPIRES_IN="7d"
PORT=3000
NODE_ENV=development
```

> Real secrets live ONLY in `.env` (gitignored). Never commit them — if a real `JWT_SECRET`
> leaks into a committed file, rotate it.

**After schema changes (ALWAYS this order):**

```bash
# 1) edit prisma/schema.prisma
npx prisma migrate dev --name <desc>   # applies migration AND regenerates the client
# (or: npx prisma generate  to refresh types only)
# 2) THEN drop in the TS code that uses the new fields
```

**Run / commit (working branch = `john`):**

```bash
npm run start:dev          # clean boot (no DI errors) = smoke test
git status                 # confirm .env NOT listed
git add . && git commit -m "feat: ..." && git push origin john
```

Branches: `master`(prod) · `dev`(integration) · `john`(working). Repo: github.com/studyfactory2/jagong-api

---

## 13. Troubleshooting / common gotchas

- **"Nest can't resolve dependencies of XService"** → module missing `providers`/`imports`, or not
  added to `components.module.ts`. Socket-pushing modules need `imports: [RealtimeModule]`.
- **"`<field>` does not exist in `XWhereInput`" (e.g. desiredDate)** → Prisma client not
  regenerated. Run `npx prisma migrate dev` (or `generate`), then **restart TS server**. Order is
  always **schema → migrate → code**.
- **Optional SDK build errors (solapi / aws-sdk)** → they're loaded by **dynamic import with a
  `: string` specifier** so the build is green without them; `npm i` only when going live.
- **"Unknown argument `authUser`"** → add `whitelist: true` to `main.ts` ValidationPipe (never
  `forbidNonWhitelisted: true`).
- **`string | null` not assignable** → response DTO fields `?: string | null`.
- **500 instead of 401** → wrap `jwt.verify` in guards in try/catch → `UnauthorizedException`.
- **Password leaking** → no global `omit` in Prisma 5.22; use `excludePassword`.
- **Login "user not found" for a real user** → pre-registered student is `isActive:false` until
  they set their PIN. Intended.

---

## 14. Roadmap

### Done — backend

Auth · Users (+**종설정/UserPref**) · Attendance · Branch · Leave · Timetable ·
**Consultation (expanded + availability + 알림톡)** · Chat · CamSession ·
**Study-room entry policy** ·
**Realtime (Socket.IO gateway + bell cron)** · **알림톡 (NotifyModule, stub)** ·
**공지/알림 (NoticeModule)** · **멤버십/결제/영수증 (MembershipModule + StorageModule, stub)**.

### Remaining — backend

1. **#4 주간작업계획 + 주간학습장** — `MonthlyGoal`(월간목표) + `WeeklyPlan`(주, weekGoal) +
   `PlanItem`(dayOfWeek×slot, content, done). 교시×요일 todo + 완료체크 + 진행률, 지난주
   읽기전용, 지난달 리스트. (주간학습장 = 주간 plan 그리드 자체, 별도 일지 없음.) **Spec confirmed → buildable.**
2. **#5 휴가 확장** — cancel(미래만), 월별 조회, 달력 표시(월차/오전/오후), 관리자 외출/모의/스터디 등록(SpecialLeave).
3. **#7 상담 한줄평** — `ConsultationFeedback`(만족도/한줄평) 저장 + 광고 활용.
4. **#8 Realtime 근무중/대기중 counts** — 현재 교시 캠 ON=근무중, 접속·미참여=대기중 (게이트웨이 로직, migration 없음).

### Then — the big rocks

5. **Frontend** — React+Vite, 화면 3–11 + Layout class-CSS 전환, 소켓 연동(`notice`/`notification`/`onlineCount`).
6. **Live study-room hardening** — LiveKit grid capacity 8→16→25, load/cost review, and PIPA operations.
7. **1:1 화상상담** — WebRTC/LiveKit + AI 자동 상담요약.
8. **Deploy** — VPS.

### Pending on 대표님 / setup

- 카카오 채널 생성 + URL, Solapi 가입 + 알림톡 템플릿 승인.
- 토스페이먼츠 가입(사업자등록증+정산계좌) + PG 키.
- Storage 버킷(R2/NCP, 비공개) + 키.
