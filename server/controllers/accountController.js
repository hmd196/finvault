/**
 * Accounts Controller
 * Demonstrates:
 * 1. Atomic $inc balance updates
 * 2. Multi-Document ACID Transactions (session.withTransaction) for:
 *    - Account-to-Account Transfers
 *    - Delete Account + Reassign or Cascade Delete
 */
const { ObjectId } = require('mongodb');
const crypto = require('crypto');
const { getDb, getClient } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

const VALID_TYPES = ['Cash', 'Bank', 'Card'];

const listAccounts = asyncHandler(async (req, res) => {
  const db = getDb();
  const accounts = await db
    .collection('accounts')
    .find({ userId: req.user._id })
    .sort({ createdAt: 1 })
    .toArray();
  res.json({ success: true, accounts });
});

const createAccount = asyncHandler(async (req, res) => {
  const { name, type, balance = 0, currency = 'USD', color = '#3b82f6' } = req.body;
  if (!name || String(name).trim().length < 1) {
    throw new ApiError(400, 'Account name is required.');
  }
  if (!VALID_TYPES.includes(type)) {
    throw new ApiError(400, `Account type must be one of: ${VALID_TYPES.join(', ')}`);
  }
  const numBalance = Number(balance);
  if (Number.isNaN(numBalance)) {
    throw new ApiError(400, 'Initial balance must be a valid number.');
  }

  const db = getDb();
  const now = new Date();
  const doc = {
    _id: new ObjectId(),
    userId: req.user._id,
    name: String(name).trim(),
    type,
    balance: Math.round(numBalance * 100) / 100,
    currency: String(currency || 'USD').slice(0, 5),
    color: String(color || '#3b82f6'),
    createdAt: now,
    updatedAt: now,
  };

  await db.collection('accounts').insertOne(doc);
  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'accounts',
    documentId: doc._id,
    summary: `Created account "${doc.name}" (${doc.type}) with balance $${doc.balance}`,
  });

  res.status(201).json({ success: true, account: doc });
});

const updateAccount = asyncHandler(async (req, res) => {
  const accountId = parseObjectId(req.params.id, 'account ID');
  const { name, type, color } = req.body;
  const update = { updatedAt: new Date() };
  if (name !== undefined) {
    if (!String(name).trim()) throw new ApiError(400, 'Account name cannot be empty.');
    update.name = String(name).trim();
  }
  if (type !== undefined) {
    if (!VALID_TYPES.includes(type)) throw new ApiError(400, 'Invalid account type.');
    update.type = type;
  }
  if (color !== undefined) update.color = String(color);

  const db = getDb();
  const result = await db.collection('accounts').findOneAndUpdate(
    { _id: accountId, userId: req.user._id },
    { $set: update },
    { returnDocument: 'after' }
  );

  if (!result) {
    throw new ApiError(404, 'Account not found.');
  }

  await logAudit(db, {
    userId: req.user._id,
    action: 'UPDATE',
    collection: 'accounts',
    documentId: accountId,
    summary: `Updated account "${result.name}"`,
  });

  res.json({ success: true, account: result });
});

/**
 * ACID Multi-Document Transfer:
 * Atomically decrements source account, increments destination account,
 * records a transfer transaction, and logs an audit entry inside one MongoDB session.
 */
const transferBetweenAccounts = asyncHandler(async (req, res) => {
  const fromAccountId = parseObjectId(req.body.fromAccountId, 'source account ID');
  const toAccountId = parseObjectId(req.body.toAccountId, 'destination account ID');
  const amount = Math.round(Number(req.body.amount) * 100) / 100;
  const note = req.body.note ? String(req.body.note).trim() : 'Account transfer';
  const date = req.body.date ? new Date(req.body.date) : new Date();

  if (fromAccountId.equals(toAccountId)) {
    throw new ApiError(400, 'Source and destination accounts must be different.');
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'Transfer amount must be greater than zero.');
  }
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(400, 'Invalid transfer date.');
  }

  const db = getDb();
  const client = getClient();
  const session = client.startSession();
  const transferGroupId = crypto.randomUUID();
  let transferTx = null;

  try {
    await session.withTransaction(async () => {
      const fromAcc = await db
        .collection('accounts')
        .findOne({ _id: fromAccountId, userId: req.user._id }, { session });
      const toAcc = await db
        .collection('accounts')
        .findOne({ _id: toAccountId, userId: req.user._id }, { session });

      if (!fromAcc || !toAcc) {
        throw new ApiError(404, 'One or both accounts were not found.');
      }
      if (fromAcc.balance < amount) {
        throw new ApiError(400, `Insufficient balance in "${fromAcc.name}" ($${fromAcc.balance.toFixed(2)} available).`);
      }

      const now = new Date();
      // Atomic $inc operations inside transaction
      await db.collection('accounts').updateOne(
        { _id: fromAccountId, userId: req.user._id },
        { $inc: { balance: -amount }, $set: { updatedAt: now } },
        { session }
      );
      await db.collection('accounts').updateOne(
        { _id: toAccountId, userId: req.user._id },
        { $inc: { balance: amount }, $set: { updatedAt: now } },
        { session }
      );

      transferTx = {
        _id: new ObjectId(),
        userId: req.user._id,
        accountId: fromAccountId,
        toAccountId,
        categoryId: null,
        amount,
        type: 'transfer',
        date,
        note: `${note} (${fromAcc.name} → ${toAcc.name})`,
        tags: ['transfer'],
        paymentMethod: 'Bank Transfer',
        transferGroupId,
        recurringId: null,
        createdAt: now,
        updatedAt: now,
      };

      await db.collection('transactions').insertOne(transferTx, { session });

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'TRANSFER',
          collection: 'accounts',
          documentId: transferTx._id,
          summary: `ACID Transfer $${amount.toFixed(2)} from "${fromAcc.name}" to "${toAcc.name}"`,
          meta: { transferGroupId, fromAccountId, toAccountId, amount },
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  const updatedAccounts = await db.collection('accounts').find({ userId: req.user._id }).toArray();
  res.status(201).json({
    success: true,
    message: 'Transfer completed atomically (ACID transaction committed).',
    transaction: transferTx,
    accounts: updatedAccounts,
  });
});

/**
 * ACID Multi-Document Delete Account + Reassign or Cascade:
 * - mode='reassign' moves transactions & balance to targetAccountId
 * - mode='cascade' deletes all transactions & recurring templates tied to this account
 */
const deleteAccount = asyncHandler(async (req, res) => {
  const accountId = parseObjectId(req.params.id, 'account ID');
  const mode = req.query.mode === 'reassign' ? 'reassign' : 'cascade';
  const targetAccountId = req.query.targetAccountId
    ? parseObjectId(req.query.targetAccountId, 'target account ID')
    : null;

  if (mode === 'reassign' && (!targetAccountId || targetAccountId.equals(accountId))) {
    throw new ApiError(400, 'Please select a different target account to reassign transactions.');
  }

  const db = getDb();
  const client = getClient();
  const session = client.startSession();
  let resultMeta = {};

  try {
    await session.withTransaction(async () => {
      const account = await db
        .collection('accounts')
        .findOne({ _id: accountId, userId: req.user._id }, { session });
      if (!account) {
        throw new ApiError(404, 'Account not found.');
      }

      if (mode === 'reassign') {
        const target = await db
          .collection('accounts')
          .findOne({ _id: targetAccountId, userId: req.user._id }, { session });
        if (!target) {
          throw new ApiError(404, 'Target account not found.');
        }

        const txUpdate = await db.collection('transactions').updateMany(
          { userId: req.user._id, accountId },
          { $set: { accountId: targetAccountId, updatedAt: new Date() } },
          { session }
        );
        const recUpdate = await db.collection('recurring').updateMany(
          { userId: req.user._id, accountId },
          { $set: { accountId: targetAccountId } },
          { session }
        );
        await db.collection('accounts').updateOne(
          { _id: targetAccountId, userId: req.user._id },
          { $inc: { balance: account.balance }, $set: { updatedAt: new Date() } },
          { session }
        );
        await db.collection('accounts').deleteOne({ _id: accountId, userId: req.user._id }, { session });

        resultMeta = {
          mode: 'reassign',
          reassignedTransactions: txUpdate.modifiedCount,
          reassignedRecurring: recUpdate.modifiedCount,
          transferredBalance: account.balance,
          targetAccountName: target.name,
        };
      } else {
        const txDelete = await db.collection('transactions').deleteMany(
          { userId: req.user._id, $or: [{ accountId }, { toAccountId: accountId }] },
          { session }
        );
        const recDelete = await db.collection('recurring').deleteMany(
          { userId: req.user._id, accountId },
          { session }
        );
        await db.collection('accounts').deleteOne({ _id: accountId, userId: req.user._id }, { session });

        resultMeta = {
          mode: 'cascade',
          deletedTransactions: txDelete.deletedCount,
          deletedRecurring: recDelete.deletedCount,
        };
      }

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'DELETE',
          collection: 'accounts',
          documentId: accountId,
          summary: `ACID account delete (${mode}) for "${account.name}"`,
          meta: resultMeta,
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  res.json({
    success: true,
    message: `Account deleted via ACID transaction (${mode}).`,
    ...resultMeta,
  });
});

module.exports = {
  listAccounts,
  createAccount,
  updateAccount,
  transferBetweenAccounts,
  deleteAccount,
};
