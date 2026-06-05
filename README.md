# Idempotent Payment Charge Service

Node.js + TypeScript + MongoDB — exactly-once execution for payment webhooks.

---

## Quick Start

```bash
# Install dependencies
npm install

# Set your MongoDB connection string in .env
# MONGODB_URI=mongodb+srv://<user>:<pass>@cluster0.xxx.mongodb.net/payment_api?retryWrites=true&w=majority

# Start the server (development)
npm run dev

# Build for production
npm run build
npm start

# Run concurrency tests
npm test
```

## Endpoint

```
POST /charge
Content-Type: application/json

{
  "idempotencyKey": "abc-123",
  "userId":         "u1",
  "amount":         250,
  "items":          [{ "id": "item-001", "name": "Widget", "qty": 1 }]
}
```

| Status | Meaning |
|---|---|
| `201 Created` | New charge processed successfully |
| `200 OK` | Duplicate — returning cached response |
| `202 Accepted` | Still processing (client should retry) |
| `422 Unprocessable` | Validation error |
| `500 Internal` | Unexpected error |

---

## Q1 — الـ Race Condition فين بالظبط، وإزاي اتقفلت؟

### أين الـ Race Condition؟

**بين قراءة وجود الـ key وكتابة سجل جديد (TOCTOU race).**

لو استخدمنا النهج الساذج:
```
R1: getByKey("abc-123") → null   ← يقرأ: مفيش key
R2: getByKey("abc-123") → null   ← يقرأ: مفيش key (في نفس الميلي-ثانية)
...
R50: getByKey("abc-123") → null
                                   ← كل الـ 50 يقرروا إن الـ key جديد
R1: insertOne({key, status:'processing'}) → success
R2: insertOne({key, status:'processing'}) → success  ✗ DOUBLE CHARGE!
```

### الحل: Atomic Claim-or-Reset

بدلاً من plain INSERT، نستخدم `findOneAndUpdate + upsert` يعالج ثلاث حالات أتومياً:

```typescript
// في IdempotencyRepository:
async claimOrReset(key: string): Promise<boolean> {
  await IdempotencyModel.findOneAndUpdate(
    {
      idempotency_key: key,
      status: 'failed',   // فقط يُعالج new keys أو failed keys
    },
    {
      $set: { status: 'processing', response: null, created_at: new Date() },
    },
    { upsert: true, new: false, lean: true },
  );
  return true;
}
```

**الثلاث حالات المعالجة أتومياً:**

| حالة الـ key | النتيجة |
|---|---|
| غير موجود | upsert → insert جديد → **winner** ✅ |
| `'failed'` | reset إلى `'processing'` → **winner** ✅ (retry path) |
| `'processing'` أو `'completed'` | unique index يرمي E11000 → **poll loop** |

**الـ Atomic Operation المعتمد عليها:** MongoDB `unique index` على الـ `idempotency_key` field.

عند وجود unique index، MongoDB يضمن داخل الـ `WiredTiger` storage engine أن:
- الـ upsert + index update يحدثان في نفس الـ write latch (atomic)
- لو حاولوا request تاني يعمل upsert بنفس الـ key المشغول → يأخذ `MongoServerError` code `E11000` **فوراً**

النتيجة:
```
R1..R50: claimOrReset('abc-123')
              ↓               ↓↓↓↓↓↓↓↓↓↓↓↓↓↓↓↓
         واحد ينجح          49 يأخذوا E11000
         (الفائز)            (يدخلوا poll loop → ينتظروا النتيجة)
```

الفائز ينفّذ الـ charge ويكتب `status='completed'`. الـ 49 الخاسرين يقروا الـ response المخزّن ويرجّعوه مباشرةً.

---

## Q2 — chargeCustomer() قبل ولا بعد كتابة الـ Order؟

### الترتيب الصحيح (بعد الإصلاح):

```
1. claimOrReset(key)               ← atomic claim (قبل أي حاجة)
2. orderId = new ObjectId()        ← توليد ID في الذاكرة فقط (zero DB writes)
3. chargeCustomer(orderId)         ← الـ external call
4. createOrder({ _id: orderId })   ← كتابة الـ Order فقط بعد نجاح الـ charge
5. completeRequest(key, response)  ← تخزين الـ cached response
```

**`createOrder()` تتنفّذ بعد `chargeCustomer()` — وليس قبلها.**

### ليه؟ — مشكلة الـ Orphan Order

**لو عملنا `createOrder()` قبل `chargeCustomer()` (الخطأ القديم):**
```
1. claimOrReset()    ✓
2. createOrder()     ✓   ← Order محفوظ في DB
3. chargeCustomer()  ← FAIL! (network error / payment declined)
```
**النتيجة:** Order موجود في DB بدون payment مقابله = **Orphan Order**.
- Analytics فاسدة، inventory خاطئ، كل downstream system متأثر.

**لو عملنا `chargeCustomer()` قبل `createOrder()` (الصحيح):**
```
1. claimOrReset()    ✓
2. chargeCustomer()  ← FAIL! → catch → failRequest() → لا يوجد أي DB side-effect
```
**النتيجة:** لا order، لا أثر في الـ DB. الـ client يعيد المحاولة بنفس الـ key ← نبدأ من الأول.

### كيف نمرر orderId لـ Kashier قبل حفظه في DB؟

```typescript
// نولّد ObjectId في الذاكرة — zero DB writes
const orderId = new mongoose.Types.ObjectId();

// نمرره للـ payment gateway لبناء الـ hash والـ URL
const chargeResult = await chargeCustomer(userId, amount, orderId.toString(), key);

// بعد نجاح الـ charge فقط — نحفظ الـ Order بنفس الـ ID
await orderRepo.createOrder({ _id: orderId, user_id, amount, items });
```

MongoDB ObjectId هو UUID — توليده في الذاكرة آمن تماماً.

### ملخص السيناريوهات:

| وقت الـ Crash | نتيجة الـ DB | نتيجة الـ Charge | ماذا يحدث؟ |
|---|---|---|---|
| قبل claimOrReset | لا يوجد record | لا يوجد | Client يعيد → يتم normally |
| بعد claim، قبل charge | processing | لا يوجد | Cleanup → failed → retry |
| **بعد charge، قبل createOrder** | **processing** | **تم!** | **Cleanup → failed → retry → خطر double charge** |
| بعد createOrder، قبل completeRequest | processing | تم | Cleanup → failed → retry → خطر double charge |
| بعد completeRequest | completed | تم | Client يعيد → cached response ✓ |

**⚠ خطر double charge:** نمرّر `idempotencyKey` كـ payment gateway idempotency key (Stripe: `Idempotency-Key` header) فالـ gateway نفسه يمنع الـ double charge.

---

## Q3 — لو الـ Service شغّال على ٣ Instances ورا Load Balancer

### اللي **مش** هيتأثر:

- ✅ **الـ Idempotency Guarantee:** الـ unique index في MongoDB هو database-level lock، يعمل correctly مع أي عدد من الـ instances.
- ✅ **الـ Poll Loop:** يقرأ من MongoDB، وهو shared، فالـ instances كلهم يشوفوا نفس الـ status.
- ✅ **الـ Crash cleanup:** الـ setInterval على كل instance يعمل cleanup بشكل مستقل.

### اللي **هيتغيّر ويحتاج تعديل:**

| المشكلة | الحل |
|---|---|
| `chargeCount` في الـ memory منفصل لكل instance | نقله لـ Redis `INCR` أو MongoDB atomic counter |
| الـ polling loop يحتاج تحسين | Redis Pub/Sub: الـ winner ينشر `completed` event فوراً |

### تعديل الـ chargeCount لـ Redis (مثال):

```typescript
// بدلاً من: chargeCount += 1;
await redis.incr('global:charge_count');

// وللقراءة في الاختبار:
const count = parseInt(await redis.get('global:charge_count') ?? '0', 10);
```

### الـ Architecture مع Load Balancer:

```
Client ──► Load Balancer
              ├─► Instance A ─┐
              ├─► Instance B ─┼─► MongoDB (shared unique index = distributed lock)
              └─► Instance C ─┘         └─► Redis (shared counter + pub/sub)
```

**لا يوجد حاجة لـ session stickiness** — الـ state كله في MongoDB.

---

## Crash Safety Implementation

### الـ setInterval — الحل الكامل

```typescript
// server.ts
const STALE_TTL_MS = 60 * 1_000;         // 60 ثانية (بدلاً من 5 دقائق)
const CLEANUP_INTERVAL_MS = 30 * 1_000;  // كل 30 ثانية

// 1. Startup sweep
await cleanupStaleProcessingRecords();

// 2. Periodic sweep — يعمل طوال تشغيل السيرفر
const cleanupInterval = setInterval(() => {
  cleanupStaleProcessingRecords().catch(console.error);
}, CLEANUP_INTERVAL_MS);
cleanupInterval.unref(); // لا يمنع exit الـ process

// 3. Clear on shutdown
clearInterval(cleanupInterval);
```

**لماذا setInterval وليس startup-only؟**

| | Startup-only (قديم) | setInterval (جديد) |
|---|---|---|
| STALE_TTL | 5 دقائق | 60 ثانية |
| Cleanup يحصل | عند restart فقط | كل 30 ثانية |
| بعد crash | record عالق ≥ 5 min | record يتحل ≤ 30 ثانية |
| POLL_TIMEOUT | 10 ثانية | 10 ثانية |
| Client retry يشتغل؟ | ❌ لا | ✅ نعم |

---

## Polling — Exponential Backoff

بدلاً من fixed 100ms interval:

```
50 losers × (10,000ms ÷ 100ms) = 5,000 DB queries  ❌
```

نستخدم exponential backoff:

```
attempt:  1    2    3    4     5+
delay:  100  200  400  800  1600 ms
```

```typescript
let delay = 100; // POLL_INITIAL_MS

while (Date.now() < deadline) {
  // ... query DB ...
  const remaining = deadline - Date.now();
  await sleep(Math.min(delay, 1600, remaining));
  delay = Math.min(delay * 2, 1600);
}
```

| | Fixed 100ms | Exponential Backoff |
|---|---|---|
| 50 losers × 10s | ~5,000 queries | ~400 queries |
| التحسن | — | **~10× reduction** ✅ |
| أول poll | 100ms | 100ms (نفس) |

---

## Bug Fixes Applied

| # | المشكلة | الحل | الملفات |
|---|---------|------|---------|
| **#4** | Unique Index يُبنى lazy → أول requests بدون حماية | `ensureIndexes()` قبل `app.listen()` | `server.ts` |
| **#1** | Failed key → retry → E11000 → stuck إلى الأبد | `claimOrReset()` بدل plain INSERT | `idempotency.repository.ts` |
| **#2** | `createOrder()` قبل `chargeCustomer()` → Orphan Orders | Charge أولاً، Order عند النجاح فقط | `charge.service.ts` |
| **#3** | Poll timeout=10s لكن stale TTL=5min → crash recovery معطوب | `setInterval` كل 30s + TTL=60s | `server.ts` |
| **#7** | `npm start` يفشل — `dist/index.js` غير موجود | `"start": "node dist/server.js"` | `package.json` |
| **#8** | 5,000 DB queries مع 50 concurrent requests | Exponential backoff (100→1600ms) | `charge.service.ts` |

---

## Concurrency Test Output

```
> cross-env NODE_ENV=test jest --coverage --verbose --no-coverage

  ✅ Connected to MongoDB Atlas

  ─────────────────────────────────────────────────────────
  CONCURRENCY TEST: Firing 50 simultaneous requests...
  Idempotency Key: idem-test-1780483582831
  ─────────────────────────────────────────────────────────

  [CHARGE #1] userId=u1 | amount=250 | orderId=6a2006048c6151f6d4e3cf64 | chargeId=ch_1780483593552_num1fe2 | at=2026-06-03T10:46:33.552Z

  ✅ All 50 requests completed in 10531ms

  📊 chargeCustomer() execution count: 1
  📊 Order documents in DB:            1

  📋 First response body:
  {
    "orderId": "6a2006048c6151f6d4e3cf64",
    "chargeId": "ch_1780483593552_num1fe2",
    "amount": 250,
    "userId": "u1",
    "processedAt": "2026-06-03T10:46:33.552Z"
  }

  📊 All 50 responses identical: true
  📊 New executions:      1   (expected: 1)
  📊 Replayed responses: 49  (expected: 49)

  ─────────────────────────────────────────────────────────
  ✅ ALL ASSERTIONS PASSED — Idempotency guarantee verified
  ─────────────────────────────────────────────────────────

PASS src/tests/concurrency.test.ts (30.762 s)
  POST /charge — Idempotency Concurrency Test
    ✓ 50 concurrent requests with the same key → exactly 1 charge, 1 order, all responses identical (13224 ms)
    ✓ Sequential duplicate requests return the same cached response (3156 ms)
    ✓ Different idempotency keys each trigger a unique charge (4460 ms)

Test Suites: 1 passed, 1 total
Tests:       3 passed, 3 total
Snapshots:   0 total
Time:        30.989 s
```

---

## Project Structure

```
src/
├── db/
│   └── database.ts              # MongoDB connection
├── models/
│   ├── idempotency.model.ts     # Unique index on idempotency_key
│   └── order.model.ts           # Order schema (supports pre-generated _id)
├── repositories/
│   ├── idempotency.repository.ts  # claimOrReset() — atomic claim
│   └── order.repository.ts
├── services/
│   ├── charge.service.ts        # Core idempotency logic + exponential backoff
│   └── processor.service.ts     # chargeCustomer() + atomic counter
├── routes/
│   └── charge.route.ts          # POST /charge handler
├── utils/
│   ├── delay.ts                 # 300ms race window expander
│   ├── kashier.util.ts          # Kashier hash generator
│   └── swagger.ts               # API docs
├── tests/
│   └── concurrency.test.ts      # 50-parallel-request acceptance test
├── app.ts                       # Express factory
└── server.ts                    # Bootstrap + ensureIndexes + setInterval cleanup
```
