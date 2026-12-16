/**
 * Transactions Controller
 * Demonstrates:
 * - Compound indexes ({ userId, date: -1 }, { userId, categoryId, date: -1 })
 * - Text index search ($text) with partial regex fallback
 * - Atomic $inc on account balances inside ACID sessions
 * - Atomic $push / $pull for tags
 * - bulkWrite for batch CSV import
 */
const { ObjectId } = require('mongodb');
const { getDb, getClient } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

const VALID_METHODS = ['Cash', 'Debit Card', 'Credit Card', 'Bank Transfer', 'Digital Wallet', 'Other'];

function buildTxFilter(userId, query, useTextSearch = true) {
  const filter = { userId };

  if (query.type && ['income', 'expense', 'transfer'].includes(query.type)) {
    filter.type = query.type;
  }
  if (query.categoryId && ObjectId.isValid(query.categoryId)) {
    filter.categoryId = new ObjectId(query.categoryId);
  }
  if (query.accountId && ObjectId.isValid(query.accountId)) {
    const accId = new ObjectId(query.accountId);
    filter.$or = [{ accountId: accId }, { toAccountId: accId }];
  }
  if (query.startDate || query.endDate) {
    filter.date = {};
    if (query.startDate) {
      const s = new Date(query.startDate);
      if (!Number.isNaN(s.getTime())) filter.date.$gte = s;
    }
    if (query.endDate) {
      const e = new Date(query.endDate);
      if (!Number.isNaN(e.getTime())) {
        e.setUTCHours(23, 59, 59, 999);
        filter.date.$lte = e;
      }
    }
    if (Object.keys(filter.date).length === 0) delete filter.date;
  }
  if (query.minAmount !== undefined && query.minAmount !== '') {
    const min = Number(query.minAmount);
    if (!Number.isNaN(min)) filter.amount = { ...(filter.amount || {}), $gte: min };
  }
  if (query.maxAmount !== undefined && query.maxAmount !== '') {
    const max = Number(query.maxAmount);
    if (!Number.isNaN(max)) filter.amount = { ...(filter.amount || {}), $lte: max };
  }
  if (query.q && String(query.q).trim()) {
    const q = String(query.q).trim();
    if (useTextSearch) {
      filter.$text = { $search: q };
    } else {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$and = (filter.$and || []).concat([{ $or: [{ note: rx }, { tags: rx }] }]);
    }
  }
  return filter;
}

const listTransactions = asyncHandler(async (req, res) => {
  const db = getDb();
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const sortField = req.query.sortBy === 'amount' ? 'amount' : 'date';
  const sortOrder = req.query.sortDir === 'asc' ? 1 : -1;
  const sortObj = { [sortField]: sortOrder, _id: -1 };

  let matchFilter = buildTxFilter(req.user._id, req.query, true);
  let searchMode = req.query.q ? 'text_index' : 'standard';

  const runPipeline = async (filter) => {
    const [result] = await db
      .collection('transactions')
      .aggregate([
        { $match: filter },
        {
          $facet: {
            metadata: [{ $count: 'total' }],
            items: [
              { $sort: sortObj },
              { $skip: skip },
              { $limit: limit },
              {
                $lookup: {
                  from: 'categories',
                  localField: 'categoryId',
                  foreignField: '_id',
                  as: 'category',
                },
              },
              {
                $lookup: {
                  from: 'accounts',
                  localField: 'accountId',
                  foreignField: '_id',
                  as: 'account',
                },
              },
              {
                $lookup: {
                  from: 'accounts',
                  localField: 'toAccountId',
                  foreignField: '_id',
                  as: 'toAccount',
                },
              },
              {
                $addFields: {
                  category: { $arrayElemAt: ['$category', 0] },
                  account: { $arrayElemAt: ['$account', 0] },
                  toAccount: { $arrayElemAt: ['$toAccount', 0] },
                },
              },
            ],
          },
        },
      ])
      .toArray();
    const total = result.metadata[0]?.total || 0;
    return { total, items: result.items };
  };

  let data = await runPipeline(matchFilter);

  // If $text search returned 0 matches for a partial substring, fall back to regex search
  if (req.query.q && data.total === 0) {
    matchFilter = buildTxFilter(req.user._id, req.query, false);
    searchMode = 'regex_fallback';
    data = await runPipeline(matchFilter);
  }

  res.json({
    success: true,
    transactions: data.items,
    pagination: {
      page,
      limit,
      total: data.total,
      totalPages: Math.max(1, Math.ceil(data.total / limit)),
    },
    searchMode,
  });
});

const createTransaction = asyncHandler(async (req, res) => {
  const { amount, type, categoryId, accountId, date, note = '', tags = [], paymentMethod = 'Cash' } = req.body;

  const numAmount = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    throw new ApiError(400, 'Amount must be greater than zero.');
  }
  if (!['income', 'expense'].includes(type)) {
    throw new ApiError(400, 'Transaction type must be "income" or "expense" (use /accounts/transfer for transfers).');
  }
  const accObjId = parseObjectId(accountId, 'account ID');
  const catObjId = categoryId ? parseObjectId(categoryId, 'category ID') : null;
  const txDate = date ? new Date(date) : new Date();
  if (Number.isNaN(txDate.getTime())) {
    throw new ApiError(400, 'Invalid date.');
  }

  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 10)
    : String(tags || '')
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 10);

  const method = VALID_METHODS.includes(paymentMethod) ? paymentMethod : 'Other';

  const db = getDb();
  const client = getClient();
  const session = client.startSession();
  const now = new Date();
  let createdDoc;

  try {
    await session.withTransaction(async () => {
      const account = await db
        .collection('accounts')
        .findOne({ _id: accObjId, userId: req.user._id }, { session });
      if (!account) {
        throw new ApiError(404, 'Account not found.');
      }

      if (catObjId) {
        const cat = await db
          .collection('categories')
          .findOne({ _id: catObjId, $or: [{ isGlobal: true }, { userId: req.user._id }] }, { session });
        if (!cat) throw new ApiError(404, 'Category not found.');
      }

      createdDoc = {
        _id: new ObjectId(),
        userId: req.user._id,
        accountId: accObjId,
        toAccountId: null,
        categoryId: catObjId,
        amount: numAmount,
        type,
        date: txDate,
        note: String(note || '').trim().slice(0, 500),
        tags: cleanTags,
        paymentMethod: method,
        transferGroupId: null,
        recurringId: null,
        createdAt: now,
        updatedAt: now,
      };

      await db.collection('transactions').insertOne(createdDoc, { session });

      const delta = type === 'income' ? numAmount : -numAmount;
      await db.collection('accounts').updateOne(
        { _id: accObjId, userId: req.user._id },
        { $inc: { balance: delta }, $set: { updatedAt: now } },
        { session }
      );

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'CREATE',
          collection: 'transactions',
          documentId: createdDoc._id,
          summary: `Added ${type} $${numAmount.toFixed(2)} (${createdDoc.note || 'No note'})`,
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  res.status(201).json({ success: true, transaction: createdDoc });
});

const updateTransaction = asyncHandler(async (req, res) => {
  const txId = parseObjectId(req.params.id, 'transaction ID');
  const db = getDb();
  const client = getClient();
  const session = client.startSession();
  let updated;

  try {
    await session.withTransaction(async () => {
      const existing = await db
        .collection('transactions')
        .findOne({ _id: txId, userId: req.user._id }, { session });
      if (!existing) throw new ApiError(404, 'Transaction not found.');
      if (existing.type === 'transfer') {
        throw new ApiError(400, 'Transfer transactions cannot be edited directly; delete and recreate the transfer.');
      }

      const newAmount = req.body.amount !== undefined ? Math.round(Number(req.body.amount) * 100) / 100 : existing.amount;
      if (!Number.isFinite(newAmount) || newAmount <= 0) {
        throw new ApiError(400, 'Amount must be greater than zero.');
      }
      const newType = req.body.type && ['income', 'expense'].includes(req.body.type) ? req.body.type : existing.type;
      const newAccId = req.body.accountId ? parseObjectId(req.body.accountId, 'account ID') : existing.accountId;
      const newCatId = req.body.categoryId !== undefined
        ? (req.body.categoryId ? parseObjectId(req.body.categoryId, 'category ID') : null)
        : existing.categoryId;
      const newDate = req.body.date ? new Date(req.body.date) : existing.date;
      if (Number.isNaN(newDate.getTime())) throw new ApiError(400, 'Invalid date.');

      const newNote = req.body.note !== undefined ? String(req.body.note).trim().slice(0, 500) : existing.note;
      const newMethod = req.body.paymentMethod && VALID_METHODS.includes(req.body.paymentMethod)
        ? req.body.paymentMethod
        : existing.paymentMethod;
      const newTags = req.body.tags !== undefined
        ? (Array.isArray(req.body.tags)
            ? req.body.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean)
            : String(req.body.tags).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))
        : existing.tags;

      // Verify target account belongs to user
      const targetAcc = await db.collection('accounts').findOne({ _id: newAccId, userId: req.user._id }, { session });
      if (!targetAcc) throw new ApiError(404, 'Target account not found.');

      const now = new Date();
      // Reverse old balance effect
      const oldDelta = existing.type === 'income' ? -existing.amount : existing.amount;
      await db.collection('accounts').updateOne(
        { _id: existing.accountId, userId: req.user._id },
        { $inc: { balance: oldDelta }, $set: { updatedAt: now } },
        { session }
      );
      // Apply new balance effect
      const newDelta = newType === 'income' ? newAmount : -newAmount;
      await db.collection('accounts').updateOne(
        { _id: newAccId, userId: req.user._id },
        { $inc: { balance: newDelta }, $set: { updatedAt: now } },
        { session }
      );

      updated = await db.collection('transactions').findOneAndUpdate(
        { _id: txId, userId: req.user._id },
        {
          $set: {
            amount: newAmount,
            type: newType,
            accountId: newAccId,
            categoryId: newCatId,
            date: newDate,
            note: newNote,
            paymentMethod: newMethod,
            tags: newTags,
            updatedAt: now,
          },
        },
        { returnDocument: 'after', session }
      );

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'UPDATE',
          collection: 'transactions',
          documentId: txId,
          summary: `Updated ${newType} $${newAmount.toFixed(2)}`,
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  res.json({ success: true, transaction: updated });
});

const deleteTransaction = asyncHandler(async (req, res) => {
  const txId = parseObjectId(req.params.id, 'transaction ID');
  const db = getDb();
  const client = getClient();
  const session = client.startSession();

  try {
    await session.withTransaction(async () => {
      const existing = await db
        .collection('transactions')
        .findOne({ _id: txId, userId: req.user._id }, { session });
      if (!existing) throw new ApiError(404, 'Transaction not found.');

      const now = new Date();
      if (existing.type === 'transfer' && existing.toAccountId) {
        await db.collection('accounts').updateOne(
          { _id: existing.accountId, userId: req.user._id },
          { $inc: { balance: existing.amount }, $set: { updatedAt: now } },
          { session }
        );
        await db.collection('accounts').updateOne(
          { _id: existing.toAccountId, userId: req.user._id },
          { $inc: { balance: -existing.amount }, $set: { updatedAt: now } },
          { session }
        );
      } else {
        const revertDelta = existing.type === 'income' ? -existing.amount : existing.amount;
        await db.collection('accounts').updateOne(
          { _id: existing.accountId, userId: req.user._id },
          { $inc: { balance: revertDelta }, $set: { updatedAt: now } },
          { session }
        );
      }

      await db.collection('transactions').deleteOne({ _id: txId, userId: req.user._id }, { session });

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'DELETE',
          collection: 'transactions',
          documentId: txId,
          summary: `Deleted ${existing.type} $${existing.amount.toFixed(2)}`,
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  res.json({ success: true, message: 'Transaction deleted and account balance reverted.' });
});

/**
 * Atomic Tag Update via $push / $pull
 */
const addTag = asyncHandler(async (req, res) => {
  const txId = parseObjectId(req.params.id, 'transaction ID');
  const tag = String(req.body.tag || '').trim().toLowerCase();
  if (!tag) throw new ApiError(400, 'Tag cannot be empty.');

  const db = getDb();
  // Use $push only if not already present (or $addToSet; here we ensure non-duplicate before $push)
  const existing = await db.collection('transactions').findOne({ _id: txId, userId: req.user._id });
  if (!existing) throw new ApiError(404, 'Transaction not found.');
  if ((existing.tags || []).includes(tag)) {
    return res.json({ success: true, transaction: existing });
  }

  const updated = await db.collection('transactions').findOneAndUpdate(
    { _id: txId, userId: req.user._id },
    { $push: { tags: tag }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' }
  );

  res.json({ success: true, transaction: updated });
});

const removeTag = asyncHandler(async (req, res) => {
  const txId = parseObjectId(req.params.id, 'transaction ID');
  const tag = String(req.params.tag || '').trim().toLowerCase();
  if (!tag) throw new ApiError(400, 'Tag is required.');

  const db = getDb();
  const updated = await db.collection('transactions').findOneAndUpdate(
    { _id: txId, userId: req.user._id },
    { $pull: { tags: tag }, $set: { updatedAt: new Date() } },
    { returnDocument: 'after' }
  );
  if (!updated) throw new ApiError(404, 'Transaction not found.');

  res.json({ success: true, transaction: updated });
});

const exportCsv = asyncHandler(async (req, res) => {
  const db = getDb();
  const filter = buildTxFilter(req.user._id, req.query, false);

  const txs = await db
    .collection('transactions')
    .aggregate([
      { $match: filter },
      { $sort: { date: -1 } },
      { $limit: 5000 },
      {
        $lookup: {
          from: 'categories',
          localField: 'categoryId',
          foreignField: '_id',
          as: 'cat',
        },
      },
      {
        $lookup: {
          from: 'accounts',
          localField: 'accountId',
          foreignField: '_id',
          as: 'acc',
        },
      },
    ])
    .toArray();

  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const lines = ['Date,Type,Amount,Category,Account,PaymentMethod,Tags,Note'];
  for (const t of txs) {
    lines.push(
      [
        new Date(t.date).toISOString().slice(0, 10),
        t.type,
        t.amount.toFixed(2),
        t.cat[0]?.name || (t.type === 'transfer' ? 'Transfer' : 'Uncategorized'),
        t.acc[0]?.name || 'Unknown',
        t.paymentMethod || 'Other',
        (t.tags || []).join(';'),
        t.note || '',
      ]
        .map(escapeCsv)
        .join(',')
    );
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="transactions-export.csv"');
  res.send(lines.join('\n'));
});

/**
 * CSV Import via bulkWrite
 * Accepts { csvText } with columns: date,type,amount,category,account,note,tags,paymentMethod
 */
const importCsv = asyncHandler(async (req, res) => {
  const { csvText } = req.body;
  if (!csvText || typeof csvText !== 'string') {
    throw new ApiError(400, 'Please provide CSV content.');
  }

  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new ApiError(400, 'CSV must contain a header row and at least one data row.');
  }

  const db = getDb();
  const accounts = await db.collection('accounts').find({ userId: req.user._id }).toArray();
  const categories = await db
    .collection('categories')
    .find({ $or: [{ isGlobal: true }, { userId: req.user._id }] })
    .toArray();

  if (accounts.length === 0) {
    throw new ApiError(400, 'Create at least one account before importing transactions.');
  }

  const accByName = new Map(accounts.map((a) => [a.name.toLowerCase(), a._id]));
  const catByName = new Map(categories.map((c) => [c.name.toLowerCase(), c._id]));
  const defaultAccId = accounts[0]._id;

  const parseCsvRow = (row) => {
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      if (ch === '"') {
        if (inQuotes && row[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    return cols;
  };

  const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  const txOps = [];
  const balanceDeltas = new Map();
  const now = new Date();
  let skipped = 0;

  for (let i = 1; i < Math.min(lines.length, 501); i++) {
    const vals = parseCsvRow(lines[i]);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = vals[idx] || '';
    });

    const amount = Math.round(Number(row.amount) * 100) / 100;
    const type = ['income', 'expense'].includes((row.type || '').toLowerCase())
      ? row.type.toLowerCase()
      : 'expense';
    const date = row.date ? new Date(row.date) : new Date();

    if (!Number.isFinite(amount) || amount <= 0 || Number.isNaN(date.getTime())) {
      skipped++;
      continue;
    }

    const accId = accByName.get((row.account || '').toLowerCase()) || defaultAccId;
    const catId = catByName.get((row.category || '').toLowerCase()) || null;
    const method = VALID_METHODS.includes(row.paymentmethod) ? row.paymentmethod : 'Other';
    const tags = (row.tags || '')
      .split(/[;|]/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);

    txOps.push({
      insertOne: {
        document: {
          _id: new ObjectId(),
          userId: req.user._id,
          accountId: accId,
          toAccountId: null,
          categoryId: catId,
          amount,
          type,
          date,
          note: (row.note || 'CSV import').slice(0, 500),
          tags,
          paymentMethod: method,
          transferGroupId: null,
          recurringId: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });

    const accKey = accId.toString();
    const delta = type === 'income' ? amount : -amount;
    balanceDeltas.set(accKey, (balanceDeltas.get(accKey) || 0) + delta);
  }

  if (txOps.length === 0) {
    throw new ApiError(400, 'No valid transaction rows found in CSV.');
  }

  const txResult = await db.collection('transactions').bulkWrite(txOps);
  const accOps = Array.from(balanceDeltas.entries()).map(([accIdStr, delta]) => ({
    updateOne: {
      filter: { _id: new ObjectId(accIdStr), userId: req.user._id },
      update: { $inc: { balance: Math.round(delta * 100) / 100 }, $set: { updatedAt: now } },
    },
  }));
  if (accOps.length > 0) {
    await db.collection('accounts').bulkWrite(accOps);
  }

  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'transactions',
    summary: `Bulk CSV import via bulkWrite: inserted ${txResult.insertedCount} transactions (skipped ${skipped})`,
  });

  res.status(201).json({
    success: true,
    importedCount: txResult.insertedCount,
    skippedCount: skipped,
  });
});

module.exports = {
  listTransactions,
  createTransaction,
  updateTransaction,
  deleteTransaction,
  addTag,
  removeTag,
  exportCsv,
  importCsv,
};
