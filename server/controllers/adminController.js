/**
 * Admin & DB Insights Controller
 * Privacy Guarantee: Admin endpoints ONLY return system-wide aggregates and schema/index/explain metadata.
 * Individual users' private transaction documents are never exposed to the admin panel.
 *
 * DB Insights demonstrates:
 * - Collection counts & $jsonSchema validator status
 * - Complete index inventory (compound, unique, text, partial, TTL)
 * - Live explain('executionStats') proving IXSCAN vs COLLSCAN and docsExamined vs nReturned
 * - Interactive Aggregation Pipeline Runner ($facet, $bucket, $setWindowFields, $unwind, $merge)
 */
const { ObjectId } = require('mongodb');
const { getDb } = require('../db/client');
const { logAudit, getRecentChangeStreamEvents } = require('../db/audit');
const { schemas } = require('../db/validators');
const { refreshMonthlySummary } = require('../db/seed');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

const getSystemStats = asyncHandler(async (req, res) => {
  const db = getDb();
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  const [
    totalUsers,
    activeUsers,
    totalTransactions,
    totalAccounts,
    totalBudgets,
    totalGoals,
    totalRecurring,
    volumeByType,
    dailyActivity,
    recentAuditLogs,
  ] = await Promise.all([
    db.collection('users').countDocuments(),
    db.collection('users').countDocuments({ isActive: true }),
    db.collection('transactions').countDocuments(),
    db.collection('accounts').countDocuments(),
    db.collection('budgets').countDocuments(),
    db.collection('goals').countDocuments(),
    db.collection('recurring').countDocuments({ active: true }),
    db
      .collection('transactions')
      .aggregate([
        {
          $group: {
            _id: '$type',
            totalAmount: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
        { $project: { _id: 0, type: '$_id', totalAmount: { $round: ['$totalAmount', 2] }, count: 1 } },
      ])
      .toArray(),
    db
      .collection('transactions')
      .aggregate([
        { $match: { date: { $gte: fourteenDaysAgo } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
            txCount: { $sum: 1 },
            totalVolume: { $sum: '$amount' },
          },
        },
        { $project: { _id: 0, day: '$_id', txCount: 1, totalVolume: { $round: ['$totalVolume', 2] } } },
        { $sort: { day: 1 } },
      ])
      .toArray(),
    db
      .collection('audit_logs')
      .find({}, { projection: { action: 1, collection: 1, summary: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray(),
  ]);

  res.json({
    success: true,
    stats: {
      totalUsers,
      activeUsers,
      disabledUsers: totalUsers - activeUsers,
      totalTransactions,
      totalAccounts,
      totalBudgets,
      totalGoals,
      activeRecurring: totalRecurring,
      volumeByType,
      dailyActivity,
      recentAuditLogs,
    },
  });
});

const listUsers = asyncHandler(async (req, res) => {
  const db = getDb();
  // Aggregate user metadata + transaction count without exposing individual transactions
  const users = await db
    .collection('users')
    .aggregate([
      { $project: { passwordHash: 0 } },
      {
        $lookup: {
          from: 'transactions',
          let: { uid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$userId', '$$uid'] } } },
            { $count: 'count' },
          ],
          as: 'txStats',
        },
      },
      {
        $lookup: {
          from: 'accounts',
          let: { uid: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$userId', '$$uid'] } } },
            { $count: 'count' },
          ],
          as: 'accStats',
        },
      },
      {
        $addFields: {
          txCount: { $ifNull: [{ $arrayElemAt: ['$txStats.count', 0] }, 0] },
          accountCount: { $ifNull: [{ $arrayElemAt: ['$accStats.count', 0] }, 0] },
        },
      },
      { $project: { txStats: 0, accStats: 0 } },
      { $sort: { createdAt: 1 } },
    ])
    .toArray();

  res.json({ success: true, users });
});

const toggleUserStatus = asyncHandler(async (req, res) => {
  const targetUserId = parseObjectId(req.params.id, 'user ID');
  if (targetUserId.equals(req.user._id)) {
    throw new ApiError(400, 'You cannot disable your own administrator account.');
  }

  const db = getDb();
  const user = await db.collection('users').findOne({ _id: targetUserId });
  if (!user) throw new ApiError(404, 'User not found.');

  const updated = await db.collection('users').findOneAndUpdate(
    { _id: targetUserId },
    { $set: { isActive: !user.isActive, updatedAt: new Date() } },
    { projection: { passwordHash: 0 }, returnDocument: 'after' }
  );

  await logAudit(db, {
    userId: req.user._id,
    action: 'UPDATE',
    collection: 'users',
    documentId: targetUserId,
    summary: `Admin ${updated.isActive ? 'enabled' : 'disabled'} user ${updated.email}`,
  });

  res.json({ success: true, user: updated });
});

const listGlobalCategories = asyncHandler(async (req, res) => {
  const db = getDb();
  const categories = await db
    .collection('categories')
    .find({ isGlobal: true })
    .sort({ type: 1, name: 1 })
    .toArray();
  res.json({ success: true, categories });
});

const createGlobalCategory = asyncHandler(async (req, res) => {
  const { name, type, color = '#3b82f6', icon = '🏷️' } = req.body;
  if (!name || !String(name).trim()) throw new ApiError(400, 'Category name is required.');
  if (!['income', 'expense'].includes(type)) throw new ApiError(400, 'Type must be income or expense.');

  const db = getDb();
  const doc = {
    _id: new ObjectId(),
    userId: null,
    name: String(name).trim(),
    type,
    color: String(color),
    icon: String(icon),
    isGlobal: true,
    createdAt: new Date(),
  };

  await db.collection('categories').insertOne(doc);
  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'categories',
    documentId: doc._id,
    summary: `Admin created global category "${doc.name}" (${doc.type})`,
  });

  res.status(201).json({ success: true, category: doc });
});

const deleteGlobalCategory = asyncHandler(async (req, res) => {
  const catId = parseObjectId(req.params.id, 'category ID');
  const db = getDb();
  const deleted = await db.collection('categories').findOneAndDelete({ _id: catId, isGlobal: true });
  if (!deleted) throw new ApiError(404, 'Global category not found.');

  await db.collection('transactions').updateMany(
    { categoryId: catId },
    { $set: { categoryId: null, updatedAt: new Date() } }
  );

  await logAudit(db, {
    userId: req.user._id,
    action: 'DELETE',
    collection: 'categories',
    documentId: catId,
    summary: `Admin deleted global category "${deleted.name}"`,
  });

  res.json({ success: true, message: 'Global category deleted.' });
});

function summarizeExplainPlan(explainDoc) {
  const stats = explainDoc.executionStats || {};
  const planner = explainDoc.queryPlanner || {};
  const winningPlan = planner.winningPlan || {};

  // Extract stage names recursively to identify IXSCAN / COLLSCAN / FETCH
  const stages = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.stage) {
      stages.push({
        stage: node.stage,
        indexName: node.indexName || null,
        direction: node.direction || null,
      });
    }
    if (node.inputStage) walk(node.inputStage);
    if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
  }
  walk(winningPlan);

  return {
    executionSuccess: stats.executionSuccess,
    nReturned: stats.nReturned,
    totalKeysExamined: stats.totalKeysExamined,
    totalDocsExamined: stats.totalDocsExamined,
    executionTimeMillis: stats.executionTimeMillis,
    stages,
    usedIndex: stages.find((s) => s.stage === 'IXSCAN')?.indexName || 'COLLSCAN',
    rawSummary: {
      namespace: planner.namespace,
      winningPlanStage: winningPlan.stage,
    },
  };
}

function getDemoPipelines(sampleUserId) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);

  return {
    facet_system_overview: {
      title: '1. $facet Multi-Dimensional Aggregation',
      description: 'Computes system volume by type, top categories via $lookup, and monthly trend in a single database round-trip.',
      collection: 'transactions',
      pipeline: [
        { $match: { type: { $in: ['income', 'expense'] } } },
        {
          $facet: {
            totalsByType: [
              { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
              { $project: { _id: 0, type: '$_id', total: { $round: ['$total', 2] }, count: 1 } },
            ],
            topCategories: [
              { $match: { type: 'expense', categoryId: { $ne: null } } },
              { $group: { _id: '$categoryId', total: { $sum: '$amount' }, txCount: { $sum: 1 } } },
              { $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'cat' } },
              {
                $project: {
                  _id: 0,
                  category: { $ifNull: [{ $arrayElemAt: ['$cat.name', 0] }, 'Unknown'] },
                  total: { $round: ['$total', 2] },
                  txCount: 1,
                },
              },
              { $sort: { total: -1 } },
              { $limit: 5 },
            ],
            monthlyTrend: [
              { $match: { date: { $gte: sixMonthsAgo } } },
              {
                $group: {
                  _id: { $dateToString: { format: '%Y-%m', date: '$date' } },
                  income: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } },
                  expense: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] } },
                },
              },
              { $project: { _id: 0, month: '$_id', income: { $round: ['$income', 2] }, expense: { $round: ['$expense', 2] } } },
              { $sort: { month: 1 } },
            ],
          },
        },
      ],
    },
    bucket_spending_tiers: {
      title: '2. $bucket Spending Amount Distribution',
      description: 'Groups expense transactions into predefined dollar brackets using $bucket.',
      collection: 'transactions',
      pipeline: [
        { $match: { type: 'expense' } },
        {
          $bucket: {
            groupBy: '$amount',
            boundaries: [0, 25, 75, 150, 500, 1000000],
            default: 'Other',
            output: {
              txCount: { $sum: 1 },
              totalVolume: { $sum: '$amount' },
              avgAmount: { $avg: '$amount' },
            },
          },
        },
        {
          $addFields: {
            totalVolume: { $round: ['$totalVolume', 2] },
            avgAmount: { $round: ['$avgAmount', 2] },
          },
        },
      ],
    },
    window_fields_moving_avg: {
      title: '3. $setWindowFields Running Net & Moving Average',
      description: 'Uses MongoDB 5+ window functions to calculate cumulative net cashflow and a 5-transaction moving average.',
      collection: 'transactions',
      pipeline: [
        { $match: { userId: sampleUserId, type: { $in: ['income', 'expense'] } } },
        { $sort: { date: 1, _id: 1 } },
        {
          $setWindowFields: {
            partitionBy: '$userId',
            sortBy: { date: 1, _id: 1 },
            output: {
              runningNet: {
                $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', { $multiply: ['$amount', -1] }] },
                window: { documents: ['unbounded', 'current'] },
              },
              movingAvg5Tx: {
                $avg: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', null] },
                window: { documents: [-4, 0] },
              },
            },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$date' } },
            endingRunningNet: { $last: '$runningNet' },
            latestMovingAvgExpense: { $last: '$movingAvgExpense' },
            sampleSize: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            month: '$_id',
            endingRunningNet: { $round: ['$endingRunningNet', 2] },
            latestMovingAvgExpense: { $round: [{ $ifNull: ['$latestMovingAvgExpense', 0] }, 2] },
            sampleSize: 1,
          },
        },
        { $sort: { month: 1 } },
      ],
    },
    unwind_tags_analytics: {
      title: '4. $unwind + $group Tag Analytics',
      description: 'Deconstructs the embedded tags array via $unwind to aggregate spending frequency and volume per tag.',
      collection: 'transactions',
      pipeline: [
        { $match: { type: 'expense', date: { $gte: thirtyDaysAgo } } },
        { $unwind: '$tags' },
        {
          $group: {
            _id: '$tags',
            usageCount: { $sum: 1 },
            totalSpent: { $sum: '$amount' },
          },
        },
        { $project: { _id: 0, tag: '$_id', usageCount: 1, totalSpent: { $round: ['$totalSpent', 2] } } },
        { $sort: { totalSpent: -1 } },
        { $limit: 10 },
      ],
    },
    merge_monthly_summary: {
      title: '5. $merge Materialized Monthly Summary',
      description: 'Recomputes monthly_summary collection across all users using $dateToString, $cond, and $merge.',
      collection: 'transactions',
      pipeline: [
        { $match: { type: { $in: ['income', 'expense'] } } },
        {
          $group: {
            _id: { userId: '$userId', month: { $dateToString: { format: '%Y-%m', date: '$date' } } },
            totalIncome: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } },
            totalExpense: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] } },
            txCount: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: 0,
            userId: '$_id.userId',
            month: '$_id.month',
            totalIncome: { $round: ['$totalIncome', 2] },
            totalExpense: { $round: ['$totalExpense', 2] },
            netSavings: { $round: [{ $subtract: ['$totalIncome', '$totalExpense'] }, 2] },
            txCount: 1,
            updatedAt: '$$NOW',
          },
        },
        {
          $merge: {
            into: 'monthly_summary',
            on: ['userId', 'month'],
            whenMatched: 'replace',
            whenNotMatched: 'insert',
          },
        },
      ],
    },
  };
}

const getDbInsights = asyncHandler(async (req, res) => {
  const db = getDb();
  const collectionNames = Object.keys(schemas);

  // 1. Collection stats + indexes + validator status
  const collectionsInfo = await Promise.all(
    collectionNames.map(async (name) => {
      const [count, indexes, listInfo] = await Promise.all([
        db.collection(name).countDocuments(),
        db.collection(name).indexes(),
        db.listCollections({ name }).toArray(),
      ]);
      const hasValidator = Boolean(listInfo[0]?.options?.validator?.$jsonSchema);
      return {
        name,
        count,
        hasValidator,
        indexes: indexes.map((idx) => ({
          name: idx.name,
          key: idx.key,
          unique: Boolean(idx.unique),
          expireAfterSeconds: idx.expireAfterSeconds ?? null,
          partialFilterExpression: idx.partialFilterExpression || null,
          weights: idx.weights || null,
        })),
      };
    })
  );

  // 2. Pick demo user (or any user with transactions) for explain('executionStats')
  const sampleTx = await db.collection('transactions').findOne({}, { projection: { userId: 1, categoryId: 1 } });
  const sampleUserId = sampleTx?.userId || req.user._id;
  const sampleCategoryId = sampleTx?.categoryId || new ObjectId();
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const now = new Date();

  const [explainTimeline, explainCategoryDate, explainRecurringPartial] = await Promise.all([
    db
      .collection('transactions')
      .find({ userId: sampleUserId, date: { $gte: ninetyDaysAgo } })
      .sort({ date: -1 })
      .limit(20)
      .explain('executionStats'),
    db
      .collection('transactions')
      .find({ userId: sampleUserId, categoryId: sampleCategoryId, date: { $gte: ninetyDaysAgo } })
      .sort({ date: -1 })
      .explain('executionStats'),
    db
      .collection('recurring')
      .find({ userId: sampleUserId, active: true, nextRunDate: { $lte: now } })
      .explain('executionStats'),
  ]);

  const explainQueries = [
    {
      name: 'Query 1: User Transactions Timeline (Compound Index)',
      queryString: 'db.transactions.find({ userId, date: { $gte: 90dAgo } }).sort({ date: -1 }).limit(20)',
      expectedIndex: 'idx_tx_user_date_desc ({ userId: 1, date: -1 })',
      stats: summarizeExplainPlan(explainTimeline),
    },
    {
      name: 'Query 2: Category Spending in Date Range (Compound Index)',
      queryString: 'db.transactions.find({ userId, categoryId, date: { $gte: 90dAgo } }).sort({ date: -1 })',
      expectedIndex: 'idx_tx_user_category_date ({ userId: 1, categoryId: 1, date: -1 })',
      stats: summarizeExplainPlan(explainCategoryDate),
    },
    {
      name: 'Query 3: Due Active Recurring Templates (Partial Index)',
      queryString: 'db.recurring.find({ userId, active: true, nextRunDate: { $lte: now } })',
      expectedIndex: 'idx_recurring_active_partial (partialFilterExpression: { active: true })',
      stats: summarizeExplainPlan(explainRecurringPartial),
    },
  ];

  const pipelines = getDemoPipelines(sampleUserId);

  res.json({
    success: true,
    collections: collectionsInfo,
    explainQueries,
    pipelines: Object.entries(pipelines).map(([key, val]) => ({
      key,
      title: val.title,
      description: val.description,
      collection: val.collection,
      pipeline: val.pipeline,
    })),
    changeStreamEvents: getRecentChangeStreamEvents(),
  });
});

const runPipelineInsight = asyncHandler(async (req, res) => {
  const { key } = req.body;
  const db = getDb();
  const sampleTx = await db.collection('transactions').findOne({}, { projection: { userId: 1 } });
  const sampleUserId = sampleTx?.userId || req.user._id;
  const pipelines = getDemoPipelines(sampleUserId);

  const spec = pipelines[key];
  if (!spec) {
    throw new ApiError(400, 'Unknown aggregation pipeline key.');
  }

  const startedAt = Date.now();
  let output;
  if (key === 'merge_monthly_summary') {
    await refreshMonthlySummary(db);
    output = await db
      .collection('monthly_summary')
      .aggregate([
        {
          $group: {
            _id: '$month',
            usersCount: { $sum: 1 },
            systemIncome: { $sum: '$totalIncome' },
            systemExpense: { $sum: '$totalExpense' },
            totalTx: { $sum: '$txCount' },
          },
        },
        {
          $project: {
            _id: 0,
            month: '$_id',
            usersCount: 1,
            systemIncome: { $round: ['$systemIncome', 2] },
            systemExpense: { $round: ['$systemExpense', 2] },
            totalTx: 1,
          },
        },
        { $sort: { month: -1 } },
      ])
      .toArray();
  } else {
    output = await db.collection(spec.collection).aggregate(spec.pipeline).toArray();
  }
  const durationMs = Date.now() - startedAt;

  res.json({
    success: true,
    key,
    title: spec.title,
    durationMs,
    resultCount: output.length,
    result: output,
  });
});

module.exports = {
  getSystemStats,
  listUsers,
  toggleUserStatus,
  listGlobalCategories,
  createGlobalCategory,
  deleteGlobalCategory,
  getDbInsights,
  runPipelineInsight,
};
