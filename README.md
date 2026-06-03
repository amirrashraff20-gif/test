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

### الحل: Insert-First (Atomic Compare-and-Insert)

بدلاً من قراءة ثم كتابة، نبدأ مباشرةً بمحاولة الـ insert:

```typescript
// في IdempotencyRepository:
async createProcessingRecord(key: string): Promise<void> {
  await IdempotencyModel.create({ idempotency_key: key, status: 'processing' });
}
```

**الـ Atomic Operation المعتمد عليها:** MongoDB `unique index` على الـ `idempotency_key` field.

عند وجود unique index، MongoDB يضمن داخل الـ `WiredTiger` storage engine أن:
- الـ insert + index update يحدثان في نفس الـ write latch (atomic)
- لو حاولوا request تاني يعمل insert بنفس الـ key → يأخذ `MongoServerError` code `E11000` **فوراً** بدون أن يكتمل الـ insert

النتيجة:
```
R1..R50: insertOne({key:'abc-123', status:'processing'})
              ↓               ↓↓↓↓↓↓↓↓↓↓↓↓↓↓↓↓
         واحد ينجح          49 يأخذوا E11000
         (الفائز)            (يدخلوا poll loop → ينتظروا النتيجة)
```

الفائز ينفّذ الـ charge ويكتب `status='completed'`. الـ 49 الخاسرين يقروا الـ response المخزّن ويرجّعوه مباشرةً.

---

## Q2 — chargeCustomer() قبل ولا بعد كتابة الـ idempotency record؟

### الترتيب الصحيح:

```
1. insertProcessingRecord(key)     ← atomic claim (قبل أي حاجة)
2. createOrder()                   ← كتابة الـ order في DB
3. chargeCustomer()                ← الـ external call (فيه 300ms delay)
4. completeRequest(key, response)  ← تخزين الـ cached response
```

**`chargeCustomer()` تتنفّذ قبل `completeRequest()` وبعد `insertProcessingRecord()`.**

### ليه هذا الترتيب؟

**لو عملنا `completeRequest()` قبل `chargeCustomer()`:**
```
1. insertProcessingRecord()  ✓
2. createOrder()             ✓
3. completeRequest()         ✓   ← سجّلنا نجاح
4. chargeCustomer()          ← CRASH هنا!
```
**النتيجة:** الـ key موجود بـ `status='completed'` لكن **لا يوجد charge فعلي**. الـ client يعيد المحاولة، يجد `completed`، يرجع الـ cached response... بدون ما يتخصم. **الـ charge ضايع.**

**لو عملنا `chargeCustomer()` قبل `completeRequest()` (الصحيح):**
```
1. insertProcessingRecord()  ✓
2. createOrder()             ✓
3. chargeCustomer()          ✓   ← تم الـ charge فعلياً
4. completeRequest()         ← CRASH هنا!
```
**النتيجة:** الـ key لسه بـ `status='processing'`. على الـ startup التالي، `cleanupStaleProcessingRecords()` يحوّله لـ `'failed'`. الـ client يعيد المحاولة بنفس الـ key → نعمل charge جديد.

**⚠ خطر double charge:** لو الـ payment gateway استقبل الـ charge الأول قبل الـ crash. **الحل:** نمرّر `idempotencyKey` كـ payment gateway idempotency key (Stripe يدعمه بـ header `Idempotency-Key`)، فالـ gateway نفسه يمنع الـ double charge.

### ملخص السيناريوهات:

| وقت الـ Crash | نتيجة الـ DB | نتيجة الـ Charge | ماذا يحدث؟ |
|---|---|---|---|
| قبل insertProcessingRecord | لا يوجد record | لا يوجد | Client يعيد → يتم normally |
| بعد insert، قبل createOrder | processing | لا يوجد | Startup cleanup → failed → retry |
| بعد createOrder، قبل chargeCustomer | processing | لا يوجد | Startup cleanup → failed → retry |
| **بعد chargeCustomer، قبل completeRequest** | **processing** | **تم!** | **Cleanup → failed → retry → خطر double charge** |
| بعد completeRequest | completed | تم | Client يعيد → cached response ✓ |

---

## Q3 — لو الـ Service شغّال على ٣ Instances ورا Load Balancer

### اللي **مش** هيتأثر:

- ✅ **الـ Idempotency Guarantee:** الـ unique index في MongoDB هو database-level lock، يعمل correctly مع أي عدد من الـ instances. Instance A وInstance B و C كلهم يحاولوا نفس الـ insert، واحد بس ينجح.
- ✅ **الـ Poll Loop:** يقرأ من MongoDB، وهو shared، فالـ instances كلهم يشوفوا نفس الـ status.
- ✅ **الـ Crash cleanup:** كل instance يعمل cleanup على startup لسجلاته الخاصة (بـ timestamp).

### اللي **هيتغيّر ويحتاج تعديل:**

| المشكلة | الحل |
|---|---|
| `chargeCount` في الـ memory منفصل لكل instance | نقله لـ Redis `INCR` أو MongoDB atomic counter |
| الـ polling loop (100ms interval) غير كفء | Redis Pub/Sub: الـ winner ينشر `completed` event فوراً |
| الـ startup cleanup قد يتعارض لو instances بدأت في نفس الوقت | تحويله لـ atomic findOneAndUpdate بشرط `status='processing'` |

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

```typescript
// server.ts — يتنفّذ على كل startup
async function cleanupStaleProcessingRecords(): Promise<void> {
  const cutoff = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
  const result = await IdempotencyModel.updateMany(
    { status: 'processing', created_at: { $lt: cutoff } },
    { $set: { status: 'failed' } },
  );
  if (result.modifiedCount > 0) {
    console.warn(`Marked ${result.modifiedCount} stale records as 'failed'.`);
  }
}
```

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
│   └── order.model.ts           # Order schema
├── repositories/
│   ├── idempotency.repository.ts
│   └── order.repository.ts
├── services/
│   ├── charge.service.ts        # Core idempotency logic (winner/loser split)
│   └── processor.service.ts     # chargeCustomer() + atomic counter
├── routes/
│   └── charge.route.ts          # POST /charge handler
├── utils/
│   └── delay.ts                 # 300ms race window expander
├── tests/
│   └── concurrency.test.ts      # 50-parallel-request acceptance test
├── app.ts                       # Express factory
└── server.ts                    # Bootstrap + crash safety cleanup
```
