# FinVault — Personal Expense Tracker (Advanced Databases Project)

**Course:** Advanced Databases (BSCS-7, Section A)  
**Group Members:**
- Hammad Zaidi (`01-134232-177`)
- Taha Shakil (`01-134232-185`)

FinVault is a full-stack Personal Expense Tracker built with **Node.js, Express, the official MongoDB Node.js Driver, JWT authentication, and Chart.js**. It is purpose-built to demonstrate advanced MongoDB features in production, including `$jsonSchema` validation, compound/unique/text/partial/TTL indexing, multi-document ACID transactions, `bulkWrite`, atomic operators, Change Streams, `$facet`, `$bucket`, `$setWindowFields`, `$merge`, and live `explain("executionStats")` inspection.

---

## Demo Credentials (Auto-Seeded on First Start)
- **Admin:** `admin@expensetracker.com` / `Admin@123`
- **User:** `demo@expensetracker.com` / `Demo@123`

---

## Schema Design: Embedding vs Referencing

| Collection | Design Choice | Rationale |
|---|---|---|
| `users` | Standalone root collection | Stores auth credentials (`passwordHash`), `role`, `isActive` status; referenced by `userId` across all user-scoped collections. |
| `accounts` | Referenced (`userId`) | Accounts (Cash, Bank, Card) are updated frequently via atomic `$inc`; referencing avoids embedding balances inside `users`. |
| `categories` | Referenced (`userId` nullable + `isGlobal`) | Global categories are shared (`userId: null, isGlobal: true`) while custom categories belong to a user. |
| `transactions` | **Hybrid (Ref + Embedded `tags[]`)** | References `userId`, `accountId`, `categoryId` to avoid unbounded growth (16MB BSON limit). Embeds `tags: [String]` because tags are small, bounded per transaction, queried with a text index, and analyzed via `$unwind`. |
| `budgets` | Referenced (`userId`, `categoryId`) | Unique composite index `(userId, categoryId, month)` prevents duplicate monthly limits and supports atomic `upsert`. |
| `goals` | Referenced (`userId`) | Independent lifecycle with progress tracking and atomic `$inc` contributions. |
| `recurring` | Referenced (`userId`, `accountId`, `categoryId`) | Partial index on `{ active: true }` keeps index compact while scheduling due transactions. |
| `audit_logs` | Referenced (`userId`) + **TTL Index** | Write-heavy change log with `expireAfterSeconds: 7776000` (90 days) for automatic storage reclamation. |
| `monthly_summary` | **Materialized View via `$merge`** | Pre-aggregated monthly income, expense, net savings, and transaction count refreshed on demand via `$merge`. |

---

## Advanced MongoDB Features Implemented

1. **Server-Side `$jsonSchema` Validation** ([validators.js](server/db/validators.js)): Strict `createCollection` / `collMod` validators on all 9 collections.
2. **Strategic Indexing** ([indexes.js](server/db/indexes.js)):
   - Unique: `users.email`, `budgets(userId, categoryId, month)`, `monthly_summary(userId, month)`
   - Compound: `transactions(userId, date: -1)`, `transactions(userId, categoryId, date: -1)`, `transactions(userId, accountId, date: -1)`
   - Text index: `transactions(note, tags)`
   - Partial index: `recurring(userId, nextRunDate)` where `{ active: true }`
   - TTL index: `audit_logs(createdAt)` expiring after 90 days
3. **Multi-Document ACID Transactions** ([accountController.js](server/controllers/accountController.js), [transactionController.js](server/controllers/transactionController.js), [goalController.js](server/controllers/goalController.js)):
   - `session.withTransaction()` for account-to-account transfers
   - `session.withTransaction()` for account deletion (reassign transactions & balance OR cascade delete)
   - `session.withTransaction()` for transaction creation/update/delete balance synchronization
4. **Advanced Aggregation Pipelines** ([reportController.js](server/controllers/reportController.js), [budgetController.js](server/controllers/budgetController.js), [adminController.js](server/controllers/adminController.js)):
   - `$facet` single-call Dashboard (KPI totals, `$lookup` category breakdown, 6-month trend, recent transactions)
   - `$bucket` spending tier distribution
   - `$setWindowFields` running net cashflow & 5-transaction moving average
   - `$dateTrunc` & `$dateToString` 12-month and daily time-series
   - `$unwind` tag analytics
   - `$merge` materialized `monthly_summary` collection
   - `$cond` budget warning (80%) and alert (100%+) computation
5. **Atomic Operators & Bulk Operations**:
   - `$inc` for account balances and goal contributions
   - `$push` / `$pull` for inline transaction tag editing
   - `upsert: true` for monthly budgets
   - `bulkWrite()` for recurring transaction generation and CSV import
6. **Change Tracking** ([audit.js](server/db/audit.js)): `audit_logs` collection + Change Stream watcher (`transactions.watch()`).
7. **DB Insights Admin Page** ([adminController.js](server/controllers/adminController.js), [app.js](public/app.js)): Live collection stats, index inventory, `explain("executionStats")` proving `IXSCAN`, and interactive pipeline execution.

---

## Local Setup & Run

```bash
cp .env.example .env
# Edit .env and set MONGODB_URI (MongoDB Atlas M0 URI) and JWT_SECRET
npm install
npm start
```

Open `http://localhost:5000`. Health check endpoint: `GET /api/health`.

---

## Deployment (MongoDB Atlas M0 + Render Free Tier)

1. **MongoDB Atlas (M0 Free Tier):**
   - Create an M0 cluster on MongoDB Atlas.
   - Under **Network Access**, add `0.0.0.0/0` so Render can connect.
   - Under **Database Access**, create a database user with readWrite permissions and copy the `mongodb+srv://...` connection string (include a database name like `/expense_tracker`).
2. **Render (Web Service):**
   - Push this repository to GitHub (or deploy via `render.yaml` Blueprint).
   - Create a new **Web Service** on Render (`Build Command: npm install`, `Start Command: npm start`, `Health Check Path: /api/health`).
   - Add environment variables: `MONGODB_URI`, `JWT_SECRET`, `NODE_ENV=production`.
   - Deploy and verify `/api/health` returns `{ "success": true, "status": "healthy" }`.
