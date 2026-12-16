/**
 * Savings Goals Controller
 * Supports CRUD and atomic goal contributions ($inc + optional ACID account deduction).
 */
const { ObjectId } = require('mongodb');
const { getDb, getClient } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

const listGoals = asyncHandler(async (req, res) => {
  const db = getDb();
  const goals = await db
    .collection('goals')
    .find({ userId: req.user._id })
    .sort({ status: 1, deadline: 1, createdAt: -1 })
    .toArray();
  res.json({ success: true, goals });
});

const createGoal = asyncHandler(async (req, res) => {
  const { title, targetAmount, currentAmount = 0, deadline = null } = req.body;
  if (!title || !String(title).trim()) throw new ApiError(400, 'Goal title is required.');
  const target = Math.round(Number(targetAmount) * 100) / 100;
  const current = Math.round(Number(currentAmount) * 100) / 100;
  if (!Number.isFinite(target) || target < 1) throw new ApiError(400, 'Target amount must be at least 1.');
  if (!Number.isFinite(current) || current < 0) throw new ApiError(400, 'Current amount cannot be negative.');

  let deadlineDate = null;
  if (deadline) {
    deadlineDate = new Date(deadline);
    if (Number.isNaN(deadlineDate.getTime())) throw new ApiError(400, 'Invalid deadline date.');
  }

  const db = getDb();
  const now = new Date();
  const doc = {
    _id: new ObjectId(),
    userId: req.user._id,
    title: String(title).trim(),
    targetAmount: target,
    currentAmount: current,
    deadline: deadlineDate,
    status: current >= target ? 'completed' : 'active',
    createdAt: now,
    updatedAt: now,
  };

  await db.collection('goals').insertOne(doc);
  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'goals',
    documentId: doc._id,
    summary: `Created savings goal "${doc.title}" ($${target.toFixed(2)})`,
  });

  res.status(201).json({ success: true, goal: doc });
});

const contributeGoal = asyncHandler(async (req, res) => {
  const goalId = parseObjectId(req.params.id, 'goal ID');
  const amount = Math.round(Number(req.body.amount) * 100) / 100;
  const accountId = req.body.accountId ? parseObjectId(req.body.accountId, 'account ID') : null;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'Contribution amount must be greater than zero.');
  }

  const db = getDb();
  const client = getClient();
  const session = client.startSession();
  let updatedGoal;

  try {
    await session.withTransaction(async () => {
      const goal = await db.collection('goals').findOne({ _id: goalId, userId: req.user._id }, { session });
      if (!goal) throw new ApiError(404, 'Goal not found.');

      const now = new Date();
      if (accountId) {
        const acc = await db.collection('accounts').findOne({ _id: accountId, userId: req.user._id }, { session });
        if (!acc) throw new ApiError(404, 'Account not found.');
        if (acc.balance < amount) {
          throw new ApiError(400, `Insufficient balance in "${acc.name}".`);
        }
        await db.collection('accounts').updateOne(
          { _id: accountId, userId: req.user._id },
          { $inc: { balance: -amount }, $set: { updatedAt: now } },
          { session }
        );
      }

      const newCurrent = Math.round((goal.currentAmount + amount) * 100) / 100;
      const newStatus = newCurrent >= goal.targetAmount ? 'completed' : 'active';

      updatedGoal = await db.collection('goals').findOneAndUpdate(
        { _id: goalId, userId: req.user._id },
        {
          $inc: { currentAmount: amount },
          $set: { status: newStatus, updatedAt: now },
        },
        { returnDocument: 'after', session }
      );

      await logAudit(
        db,
        {
          userId: req.user._id,
          action: 'UPDATE',
          collection: 'goals',
          documentId: goalId,
          summary: `Contributed $${amount.toFixed(2)} to goal "${goal.title}"`,
        },
        session
      );
    });
  } finally {
    await session.endSession();
  }

  res.json({ success: true, goal: updatedGoal });
});

const deleteGoal = asyncHandler(async (req, res) => {
  const goalId = parseObjectId(req.params.id, 'goal ID');
  const db = getDb();
  const deleted = await db.collection('goals').findOneAndDelete({ _id: goalId, userId: req.user._id });
  if (!deleted) throw new ApiError(404, 'Goal not found.');

  await logAudit(db, {
    userId: req.user._id,
    action: 'DELETE',
    collection: 'goals',
    documentId: goalId,
    summary: `Deleted goal "${deleted.title}"`,
  });

  res.json({ success: true, message: 'Goal deleted.' });
});

module.exports = { listGoals, createGoal, contributeGoal, deleteGoal };
