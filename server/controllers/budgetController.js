/**
 * Budgets Controller
 * Demonstrates:
 * - Upsert with unique composite key (userId + categoryId + month)
 * - Aggregation pipeline computing actual spending vs budget limit,
 *   80% warning and 100%+ alert thresholds via $lookup + $cond
 */
const { getDb } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

function currentYearMonth() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthRange(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(y, m, 1, 0, 0, 0));
  return { start, end };
}

const listBudgets = asyncHandler(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : currentYearMonth();
  const { start, end } = monthRange(month);
  const db = getDb();

  const budgets = await db
    .collection('budgets')
    .aggregate([
      { $match: { userId: req.user._id, month } },
      {
        $lookup: {
          from: 'categories',
          localField: 'categoryId',
          foreignField: '_id',
          as: 'category',
        },
      },
      { $addFields: { category: { $arrayElemAt: ['$category', 0] } } },
      {
        $lookup: {
          from: 'transactions',
          let: { catId: '$categoryId', uId: '$userId' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$userId', '$$uId'] },
                    { $eq: ['$categoryId', '$$catId'] },
                    { $eq: ['$type', 'expense'] },
                    { $gte: ['$date', start] },
                    { $lt: ['$date', end] },
                  ],
                },
              },
            },
            { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
          ],
          as: 'spending',
        },
      },
      {
        $addFields: {
          spent: { $round: [{ $ifNull: [{ $arrayElemAt: ['$spending.total', 0] }, 0] }, 2] },
          txCount: { $ifNull: [{ $arrayElemAt: ['$spending.count', 0] }, 0] },
        },
      },
      {
        $addFields: {
          remaining: { $round: [{ $subtract: ['$limitAmount', '$spent'] }, 2] },
          percent: {
            $round: [
              {
                $cond: [
                  { $gt: ['$limitAmount', 0] },
                  { $multiply: [{ $divide: ['$spent', '$limitAmount'] }, 100] },
                  0,
                ],
              },
              1,
            ],
          },
        },
      },
      {
        $addFields: {
          status: {
            $cond: [
              { $gte: ['$percent', 100] },
              'alert',
              { $cond: [{ $gte: ['$percent', 80] }, 'warning', 'ok'] },
            ],
          },
        },
      },
      { $project: { spending: 0 } },
      { $sort: { percent: -1 } },
    ])
    .toArray();

  res.json({ success: true, month, budgets });
});

const upsertBudget = asyncHandler(async (req, res) => {
  const categoryId = parseObjectId(req.body.categoryId, 'category ID');
  const month = String(req.body.month || currentYearMonth());
  const limitAmount = Math.round(Number(req.body.limitAmount) * 100) / 100;

  if (!/^\d{4}-\d{2}$/.test(month)) {
    throw new ApiError(400, 'Month must be in YYYY-MM format.');
  }
  if (!Number.isFinite(limitAmount) || limitAmount < 1) {
    throw new ApiError(400, 'Budget limit must be at least 1.');
  }

  const db = getDb();
  const cat = await db
    .collection('categories')
    .findOne({ _id: categoryId, $or: [{ isGlobal: true }, { userId: req.user._id }] });
  if (!cat) throw new ApiError(404, 'Category not found.');

  const now = new Date();
  const result = await db.collection('budgets').updateOne(
    { userId: req.user._id, categoryId, month },
    {
      $set: { limitAmount, updatedAt: now },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true }
  );

  await logAudit(db, {
    userId: req.user._id,
    action: result.upsertedCount ? 'CREATE' : 'UPDATE',
    collection: 'budgets',
    documentId: result.upsertedId || null,
    summary: `Upserted budget for "${cat.name}" (${month}): $${limitAmount.toFixed(2)}`,
  });

  res.status(result.upsertedCount ? 201 : 200).json({
    success: true,
    upserted: Boolean(result.upsertedCount),
    message: `Budget saved for ${cat.name} (${month}).`,
  });
});

const deleteBudget = asyncHandler(async (req, res) => {
  const budgetId = parseObjectId(req.params.id, 'budget ID');
  const db = getDb();
  const deleted = await db
    .collection('budgets')
    .findOneAndDelete({ _id: budgetId, userId: req.user._id });
  if (!deleted) throw new ApiError(404, 'Budget not found.');

  await logAudit(db, {
    userId: req.user._id,
    action: 'DELETE',
    collection: 'budgets',
    documentId: budgetId,
    summary: `Deleted budget for month ${deleted.month}`,
  });

  res.json({ success: true, message: 'Budget deleted.' });
});

module.exports = { listBudgets, upsertBudget, deleteBudget };
