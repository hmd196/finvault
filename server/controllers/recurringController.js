/**
 * Recurring Transactions Controller
 * Demonstrates:
 * - Partial Index ({ userId: 1, nextRunDate: 1 }, partialFilterExpression: { active: true })
 * - bulkWrite for batch generating due recurring transactions and updating account balances
 */
const { ObjectId } = require('mongodb');
const { getDb } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

function advanceDate(date, frequency) {
  const next = new Date(date.getTime());
  if (frequency === 'daily') {
    next.setUTCDate(next.getUTCDate() + 1);
  } else if (frequency === 'weekly') {
    next.setUTCDate(next.getUTCDate() + 7);
  } else {
    next.setUTCMonth(next.getUTCMonth() + 1);
  }
  return next;
}

const listRecurring = asyncHandler(async (req, res) => {
  const db = getDb();
  const items = await db
    .collection('recurring')
    .aggregate([
      { $match: { userId: req.user._id } },
      { $sort: { active: -1, nextRunDate: 1 } },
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
        $addFields: {
          category: { $arrayElemAt: ['$category', 0] },
          account: { $arrayElemAt: ['$account', 0] },
        },
      },
    ])
    .toArray();

  res.json({ success: true, recurring: items });
});

const createRecurring = asyncHandler(async (req, res) => {
  const { amount, type, frequency, categoryId, accountId, nextRunDate, note = '', paymentMethod = 'Bank Transfer' } = req.body;
  const numAmount = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(numAmount) || numAmount <= 0) throw new ApiError(400, 'Amount must be greater than zero.');
  if (!['income', 'expense'].includes(type)) throw new ApiError(400, 'Type must be income or expense.');
  if (!['daily', 'weekly', 'monthly'].includes(frequency)) throw new ApiError(400, 'Invalid frequency.');

  const accObjId = parseObjectId(accountId, 'account ID');
  const catObjId = parseObjectId(categoryId, 'category ID');
  const startRun = nextRunDate ? new Date(nextRunDate) : new Date();
  if (Number.isNaN(startRun.getTime())) throw new ApiError(400, 'Invalid next run date.');

  const db = getDb();
  const doc = {
    _id: new ObjectId(),
    userId: req.user._id,
    accountId: accObjId,
    categoryId: catObjId,
    amount: numAmount,
    type,
    frequency,
    nextRunDate: startRun,
    note: String(note || 'Recurring entry').trim(),
    paymentMethod: String(paymentMethod || 'Bank Transfer'),
    active: true,
    lastRunAt: null,
    createdAt: new Date(),
  };

  await db.collection('recurring').insertOne(doc);
  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'recurring',
    documentId: doc._id,
    summary: `Created ${frequency} recurring ${type} "$${numAmount.toFixed(2)}"`,
  });

  res.status(201).json({ success: true, recurring: doc });
});

const toggleRecurring = asyncHandler(async (req, res) => {
  const recId = parseObjectId(req.params.id, 'recurring ID');
  const db = getDb();
  const existing = await db.collection('recurring').findOne({ _id: recId, userId: req.user._id });
  if (!existing) throw new ApiError(404, 'Recurring template not found.');

  const updated = await db.collection('recurring').findOneAndUpdate(
    { _id: recId, userId: req.user._id },
    { $set: { active: !existing.active } },
    { returnDocument: 'after' }
  );

  res.json({ success: true, recurring: updated });
});

const deleteRecurring = asyncHandler(async (req, res) => {
  const recId = parseObjectId(req.params.id, 'recurring ID');
  const db = getDb();
  const deleted = await db.collection('recurring').findOneAndDelete({ _id: recId, userId: req.user._id });
  if (!deleted) throw new ApiError(404, 'Recurring template not found.');

  res.json({ success: true, message: 'Recurring template deleted.' });
});

async function runDueRecurring(db, userId = null) {
  const now = new Date();
  // Query intentionally uses { active: true, nextRunDate: { $lte: now } } to hit the Partial Index!
  const filter = userId
    ? { userId, active: true, nextRunDate: { $lte: now } }
    : { active: true, nextRunDate: { $lte: now } };

  const dueTemplates = await db.collection('recurring').find(filter).toArray();
  if (dueTemplates.length === 0) {
    return { generatedCount: 0 };
  }

  const txBulkOps = [];
  const recBulkOps = [];
  const accDeltas = new Map();

  for (const tpl of dueTemplates) {
    const newTxId = new ObjectId();
    txBulkOps.push({
      insertOne: {
        document: {
          _id: newTxId,
          userId: tpl.userId,
          accountId: tpl.accountId,
          toAccountId: null,
          categoryId: tpl.categoryId,
          amount: tpl.amount,
          type: tpl.type,
          date: tpl.nextRunDate,
          note: `${tpl.note || 'Recurring'} (Auto-generated)`,
          tags: ['recurring', tpl.frequency],
          paymentMethod: tpl.paymentMethod || 'Bank Transfer',
          transferGroupId: null,
          recurringId: tpl._id,
          createdAt: now,
          updatedAt: now,
        },
      },
    });

    const nextDate = advanceDate(new Date(tpl.nextRunDate), tpl.frequency);
    recBulkOps.push({
      updateOne: {
        filter: { _id: tpl._id },
        update: { $set: { nextRunDate: nextDate, lastRunAt: now } },
      },
    });

    const accKey = tpl.accountId.toString();
    const delta = tpl.type === 'income' ? tpl.amount : -tpl.amount;
    accDeltas.set(accKey, (accDeltas.get(accKey) || 0) + delta);
  }

  await db.collection('transactions').bulkWrite(txBulkOps);
  await db.collection('recurring').bulkWrite(recBulkOps);

  const accBulkOps = Array.from(accDeltas.entries()).map(([accIdStr, delta]) => ({
    updateOne: {
      filter: { _id: new ObjectId(accIdStr) },
      update: { $inc: { balance: Math.round(delta * 100) / 100 }, $set: { updatedAt: now } },
    },
  }));
  if (accBulkOps.length > 0) {
    await db.collection('accounts').bulkWrite(accBulkOps);
  }

  await logAudit(db, {
    userId: userId || null,
    action: 'SYSTEM',
    collection: 'recurring',
    summary: `Generated ${dueTemplates.length} due recurring transaction(s) via bulkWrite`,
  });

  return { generatedCount: dueTemplates.length };
}

const generateDueRecurring = asyncHandler(async (req, res) => {
  const db = getDb();
  const result = await runDueRecurring(db, req.user._id);
  res.json({
    success: true,
    ...result,
    message:
      result.generatedCount > 0
        ? `Generated ${result.generatedCount} due recurring transaction(s) using bulkWrite.`
        : 'No recurring templates are currently due.',
  });
});

module.exports = {
  listRecurring,
  createRecurring,
  toggleRecurring,
  deleteRecurring,
  generateDueRecurring,
  runDueRecurring,
};
