/**
 * Reports & Dashboard Aggregation Controller
 * Demonstrates:
 * - $facet (single-query multi-dimensional dashboard)
 * - $bucket (spending distribution across amount ranges)
 * - $setWindowFields (running net cashflow + 5-transaction moving average)
 * - $dateTrunc / $dateToString (monthly & daily time-series grouping)
 * - $unwind (top expense tags)
 * - $merge (materialized monthly_summary collection refreshed on demand)
 */
const { getDb } = require('../db/client');
const { refreshMonthlySummary } = require('../db/seed');
const { logAudit } = require('../db/audit');
const { asyncHandler } = require('../middleware/errorHandler');

function getMonthStrings(monthParam) {
  const now = new Date();
  const curMonth = /^\d{4}-\d{2}$/.test(monthParam || '')
    ? monthParam
    : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const [y, m] = curMonth.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
  const end = new Date(Date.UTC(y, m, 1, 0, 0, 0));

  const prevStart = new Date(Date.UTC(y, m - 2, 1, 0, 0, 0));
  const prevEnd = start;
  const prevMonth = `${prevStart.getUTCFullYear()}-${String(prevStart.getUTCMonth() + 1).padStart(2, '0')}`;

  const sixMonthsAgo = new Date(Date.UTC(y, m - 6, 1, 0, 0, 0));
  const twelveMonthsAgo = new Date(Date.UTC(y, m - 12, 1, 0, 0, 0));
  return { curMonth, prevMonth, start, end, prevStart, prevEnd, sixMonthsAgo, twelveMonthsAgo };
}

const getDashboard = asyncHandler(async (req, res) => {
  const db = getDb();
  const { curMonth, start, end, sixMonthsAgo } = getMonthStrings(req.query.month);

  // Single-call $facet aggregation for Dashboard KPIs + Charts
  const [facetResult] = await db
    .collection('transactions')
    .aggregate([
      { $match: { userId: req.user._id } },
      {
        $facet: {
          currentMonthTotals: [
            { $match: { date: { $gte: start, $lt: end }, type: { $in: ['income', 'expense'] } } },
            {
              $group: {
                _id: '$type',
                total: { $sum: '$amount' },
                count: { $sum: 1 },
              },
            },
          ],
          categoryBreakdown: [
            { $match: { date: { $gte: start, $lt: end }, type: 'expense' } },
            { $group: { _id: '$categoryId', total: { $sum: '$amount' }, count: { $sum: 1 } } },
            {
              $lookup: {
                from: 'categories',
                localField: '_id',
                foreignField: '_id',
                as: 'cat',
              },
            },
            {
              $project: {
                _id: 0,
                categoryId: '$_id',
                name: { $ifNull: [{ $arrayElemAt: ['$cat.name', 0] }, 'Uncategorized'] },
                color: { $ifNull: [{ $arrayElemAt: ['$cat.color', 0] }, '#64748b'] },
                icon: { $ifNull: [{ $arrayElemAt: ['$cat.icon', 0] }, '🏷️'] },
                total: { $round: ['$total', 2] },
                count: 1,
              },
            },
            { $sort: { total: -1 } },
          ],
          monthlyTrend: [
            { $match: { date: { $gte: sixMonthsAgo }, type: { $in: ['income', 'expense'] } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$date' } },
                income: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } },
                expense: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] } },
              },
            },
            {
              $project: {
                _id: 0,
                month: '$_id',
                income: { $round: ['$income', 2] },
                expense: { $round: ['$expense', 2] },
              },
            },
            { $sort: { month: 1 } },
          ],
          recentTransactions: [
            { $sort: { date: -1, _id: -1 } },
            { $limit: 5 },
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
          ],
        },
      },
    ])
    .toArray();

  const accounts = await db.collection('accounts').find({ userId: req.user._id }).sort({ createdAt: 1 }).toArray();
  const netWorth = Math.round(accounts.reduce((s, a) => s + a.balance, 0) * 100) / 100;

  let monthIncome = 0;
  let monthExpense = 0;
  let monthTxCount = 0;
  for (const row of facetResult.currentMonthTotals || []) {
    if (row._id === 'income') {
      monthIncome = Math.round(row.total * 100) / 100;
      monthTxCount += row.count;
    } else if (row._id === 'expense') {
      monthExpense = Math.round(row.total * 100) / 100;
      monthTxCount += row.count;
    }
  }
  const savingsRate = monthIncome > 0 ? Math.round(((monthIncome - monthExpense) / monthIncome) * 1000) / 10 : 0;

  res.json({
    success: true,
    month: curMonth,
    kpis: {
      netWorth,
      monthIncome,
      monthExpense,
      netSavings: Math.round((monthIncome - monthExpense) * 100) / 100,
      savingsRate,
      monthTxCount,
    },
    accounts,
    categoryBreakdown: facetResult.categoryBreakdown || [],
    monthlyTrend: facetResult.monthlyTrend || [],
    recentTransactions: facetResult.recentTransactions || [],
  });
});

const getReports = asyncHandler(async (req, res) => {
  const db = getDb();
  const { curMonth, prevMonth, start, end, prevStart, prevEnd, twelveMonthsAgo } = getMonthStrings(req.query.month);

  const [
    curVsPrev,
    topExpenses,
    trend12m,
    dailySpending,
    amountBuckets,
    windowSeries,
    topTags,
    materialized,
  ] = await Promise.all([
    // 1. Month-over-Month Comparison
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, date: { $gte: prevStart, $lt: end }, type: { $in: ['income', 'expense'] } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m', date: '$date' } },
            income: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } },
            expense: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] } },
          },
        },
      ])
      .toArray(),

    // 2. Top 5 Expenses in Selected Month
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, type: 'expense', date: { $gte: start, $lt: end } } },
        { $sort: { amount: -1 } },
        { $limit: 5 },
        {
          $lookup: {
            from: 'categories',
            localField: 'categoryId',
            foreignField: '_id',
            as: 'category',
          },
        },
        {
          $project: {
            amount: 1,
            date: 1,
            note: 1,
            paymentMethod: 1,
            categoryName: { $ifNull: [{ $arrayElemAt: ['$category.name', 0] }, 'Uncategorized'] },
            categoryIcon: { $ifNull: [{ $arrayElemAt: ['$category.icon', 0] }, '🏷️'] },
          },
        },
      ])
      .toArray(),

    // 3. 12-Month Trend using $dateTrunc
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, date: { $gte: twelveMonthsAgo }, type: { $in: ['income', 'expense'] } } },
        {
          $group: {
            _id: { $dateTrunc: { date: '$date', unit: 'month' } },
            income: { $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] } },
            expense: { $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] } },
          },
        },
        {
          $project: {
            _id: 0,
            month: { $dateToString: { format: '%Y-%m', date: '$_id' } },
            income: { $round: ['$income', 2] },
            expense: { $round: ['$expense', 2] },
            savings: { $round: [{ $subtract: ['$income', '$expense'] }, 2] },
          },
        },
        { $sort: { month: 1 } },
      ])
      .toArray(),

    // 4. Daily Spending Line for Selected Month
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, type: 'expense', date: { $gte: start, $lt: end } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
            total: { $sum: '$amount' },
            count: { $sum: 1 },
          },
        },
        { $project: { _id: 0, day: '$_id', total: { $round: ['$total', 2] }, count: 1 } },
        { $sort: { day: 1 } },
      ])
      .toArray(),

    // 5. $bucket Spending Distribution by Amount Tier
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, type: 'expense', date: { $gte: start, $lt: end } } },
        {
          $bucket: {
            groupBy: '$amount',
            boundaries: [0, 25, 75, 150, 500, 1000000],
            default: 'Other',
            output: {
              count: { $sum: 1 },
              totalAmount: { $sum: '$amount' },
            },
          },
        },
      ])
      .toArray(),

    // 6. $setWindowFields Running Net Balance & Moving Average (last 30 entries)
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, type: { $in: ['income', 'expense'] } } },
        { $sort: { date: 1, _id: 1 } },
        {
          $setWindowFields: {
            partitionBy: '$userId',
            sortBy: { date: 1, _id: 1 },
            output: {
              runningNetCashflow: {
                $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', { $multiply: ['$amount', -1] }] },
                window: { documents: ['unbounded', 'current'] },
              },
              movingAvgExpense: {
                $avg: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', null] },
                window: { documents: [-4, 0] },
              },
            },
          },
        },
        {
          $project: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$date' } },
            type: 1,
            amount: 1,
            note: 1,
            runningNetCashflow: { $round: ['$runningNetCashflow', 2] },
            movingAvgExpense: { $round: [{ $ifNull: ['$movingAvgExpense', 0] }, 2] },
          },
        },
        { $sort: { date: -1, _id: -1 } },
        { $limit: 25 },
      ])
      .toArray(),

    // 7. $unwind Top Tags
    db
      .collection('transactions')
      .aggregate([
        { $match: { userId: req.user._id, type: 'expense', date: { $gte: start, $lt: end } } },
        { $unwind: '$tags' },
        { $group: { _id: '$tags', total: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $project: { _id: 0, tag: '$_id', total: { $round: ['$total', 2] }, count: 1 } },
        { $sort: { total: -1 } },
        { $limit: 8 },
      ])
      .toArray(),

    // 8. Materialized monthly_summary collection
    db.collection('monthly_summary').find({ userId: req.user._id }).sort({ month: -1 }).limit(12).toArray(),
  ]);

  const curRow = curVsPrev.find((r) => r._id === curMonth) || { income: 0, expense: 0 };
  const prevRow = curVsPrev.find((r) => r._id === prevMonth) || { income: 0, expense: 0 };

  const bucketLabels = {
    0: '$0 - $24.99',
    25: '$25 - $74.99',
    75: '$75 - $149.99',
    150: '$150 - $499.99',
    500: '$500+',
  };

  res.json({
    success: true,
    month: curMonth,
    prevMonth,
    comparison: {
      current: {
        income: Math.round(curRow.income * 100) / 100,
        expense: Math.round(curRow.expense * 100) / 100,
        savings: Math.round((curRow.income - curRow.expense) * 100) / 100,
      },
      previous: {
        income: Math.round(prevRow.income * 100) / 100,
        expense: Math.round(prevRow.expense * 100) / 100,
        savings: Math.round((prevRow.income - prevRow.expense) * 100) / 100,
      },
    },
    topExpenses,
    trend12m,
    dailySpending,
    amountBuckets: amountBuckets.map((b) => ({
      label: bucketLabels[b._id] || String(b._id),
      count: b.count,
      totalAmount: Math.round(b.totalAmount * 100) / 100,
    })),
    windowSeries: windowSeries.reverse(),
    topTags,
    materializedSummary: materialized,
  });
});

const refreshMaterializedSummary = asyncHandler(async (req, res) => {
  const db = getDb();
  await refreshMonthlySummary(db, req.user._id);
  const rows = await db
    .collection('monthly_summary')
    .find({ userId: req.user._id })
    .sort({ month: -1 })
    .toArray();

  await logAudit(db, {
    userId: req.user._id,
    action: 'SYSTEM',
    collection: 'monthly_summary',
    summary: `Refreshed materialized monthly_summary via $merge (${rows.length} month rows)`,
  });

  res.json({
    success: true,
    message: `Materialized monthly_summary refreshed via $merge (${rows.length} rows).`,
    materializedSummary: rows,
  });
});

module.exports = { getDashboard, getReports, refreshMaterializedSummary };
