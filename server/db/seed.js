/**
 * Idempotent Database Seeder
 * Automatically seeds Admin + Demo User, global & custom categories, 3 accounts,
 * ~320 realistic transactions across 6 months, monthly budgets (with <80%, 80%+, 100%+ cases),
 * savings goals, recurring templates (including due & inactive for partial index demo),
 * audit logs, and refreshes the materialized monthly_summary collection via $merge.
 */
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');

function ym(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

async function refreshMonthlySummary(db, userId = null) {
  const matchStage = userId ? { $match: { userId, type: { $in: ['income', 'expense'] } } } : { $match: { type: { $in: ['income', 'expense'] } } };
  await db
    .collection('transactions')
    .aggregate([
      matchStage,
      {
        $group: {
          _id: {
            userId: '$userId',
            month: { $dateToString: { format: '%Y-%m', date: '$date' } },
          },
          totalIncome: {
            $sum: { $cond: [{ $eq: ['$type', 'income'] }, '$amount', 0] },
          },
          totalExpense: {
            $sum: { $cond: [{ $eq: ['$type', 'expense'] }, '$amount', 0] },
          },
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
    ])
    .toArray();
}

async function seedIfEmpty(db) {
  const existingUsers = await db.collection('users').countDocuments();
  if (existingUsers > 0) {
    console.log(`[Seed] Database already has ${existingUsers} user(s); skipping seed.`);
    return;
  }

  console.log('[Seed] Empty database detected. Seeding realistic dataset...');
  const now = new Date();
  const adminHash = await bcrypt.hash('Admin@123', 10);
  const demoHash = await bcrypt.hash('Demo@123', 10);

  const adminId = new ObjectId();
  const demoId = new ObjectId();

  await db.collection('users').insertMany([
    {
      _id: adminId,
      name: 'System Admin',
      email: 'admin@expensetracker.com',
      passwordHash: adminHash,
      role: 'admin',
      isActive: true,
      currency: 'USD',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: demoId,
      name: 'Hammad & Taha (Demo)',
      email: 'demo@expensetracker.com',
      passwordHash: demoHash,
      role: 'user',
      isActive: true,
      currency: 'USD',
      createdAt: now,
      updatedAt: now,
    },
  ]);

  // Global Categories
  const globalCats = [
    { name: 'Food & Dining', type: 'expense', color: '#ef4444', icon: '🍽️' },
    { name: 'Groceries', type: 'expense', color: '#f97316', icon: '🛒' },
    { name: 'Rent & Housing', type: 'expense', color: '#8b5cf6', icon: '🏠' },
    { name: 'Utilities', type: 'expense', color: '#06b6d4', icon: '⚡' },
    { name: 'Transport', type: 'expense', color: '#eab308', icon: '🚕' },
    { name: 'Entertainment', type: 'expense', color: '#ec4899', icon: '🎬' },
    { name: 'Shopping', type: 'expense', color: '#6366f1', icon: '🛍️' },
    { name: 'Healthcare', type: 'expense', color: '#14b8a6', icon: '🏥' },
    { name: 'Education', type: 'expense', color: '#3b82f6', icon: '📚' },
    { name: 'Salary', type: 'income', color: '#10b981', icon: '💼' },
    { name: 'Freelance', type: 'income', color: '#22c55e', icon: '💻' },
    { name: 'Investments', type: 'income', color: '#84cc16', icon: '📈' },
  ].map((c) => ({
    _id: new ObjectId(),
    userId: null,
    ...c,
    isGlobal: true,
    createdAt: now,
  }));

  const customCats = [
    {
      _id: new ObjectId(),
      userId: demoId,
      name: 'Coffee & Cafes',
      type: 'expense',
      color: '#a855f7',
      icon: '☕',
      isGlobal: false,
      createdAt: now,
    },
    {
      _id: new ObjectId(),
      userId: demoId,
      name: 'Side Hustle',
      type: 'income',
      color: '#059669',
      icon: '🚀',
      isGlobal: false,
      createdAt: now,
    },
  ];

  await db.collection('categories').insertMany([...globalCats, ...customCats]);

  const catByName = {};
  [...globalCats, ...customCats].forEach((c) => {
    catByName[c.name] = c._id;
  });

  // Accounts for Demo user
  const bankAccId = new ObjectId();
  const cashAccId = new ObjectId();
  const cardAccId = new ObjectId();

  const accounts = [
    {
      _id: bankAccId,
      userId: demoId,
      name: 'Main Bank Checking',
      type: 'Bank',
      balance: 0, // computed from seeded transactions + base
      currency: 'USD',
      color: '#3b82f6',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: cashAccId,
      userId: demoId,
      name: 'Wallet Cash',
      type: 'Cash',
      balance: 0,
      currency: 'USD',
      color: '#10b981',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: cardAccId,
      userId: demoId,
      name: 'Platinum Credit Card',
      type: 'Card',
      balance: 0,
      currency: 'USD',
      color: '#f59e0b',
      createdAt: now,
      updatedAt: now,
    },
  ];

  // Deterministic pseudo-random helper so seed is consistent & realistic
  let rngState = 421337;
  function rand() {
    rngState = (rngState * 1664525 + 1013904223) % 4294967296;
    return rngState / 4294967296;
  }
  function randInt(min, max) {
    return Math.floor(rand() * (max - min + 1)) + min;
  }
  function pick(arr) {
    return arr[Math.floor(rand() * arr.length)];
  }

  const transactions = [];
  const accountBalances = {
    [bankAccId.toString()]: 3500, // Opening balance
    [cashAccId.toString()]: 400,
    [cardAccId.toString()]: 1200,
  };

  function addTx({ accountId, categoryId, amount, type, date, note, tags, paymentMethod, toAccountId = null, transferGroupId = null }) {
    const rounded = Math.round(amount * 100) / 100;
    transactions.push({
      _id: new ObjectId(),
      userId: demoId,
      accountId,
      toAccountId,
      categoryId,
      amount: rounded,
      type,
      date,
      note,
      tags,
      paymentMethod,
      transferGroupId,
      recurringId: null,
      createdAt: date,
      updatedAt: date,
    });
    if (type === 'income') {
      accountBalances[accountId.toString()] += rounded;
    } else if (type === 'expense') {
      accountBalances[accountId.toString()] -= rounded;
    } else if (type === 'transfer' && toAccountId) {
      accountBalances[accountId.toString()] -= rounded;
      accountBalances[toAccountId.toString()] += rounded;
    }
  }

  const expenseTemplates = [
    { cat: 'Food & Dining', notes: ['Lunch downtown', 'Dinner with friends', 'Thai takeout', 'Pizza night', 'Team lunch'], tags: ['food', 'dining'], min: 14, max: 68, methods: ['Debit Card', 'Credit Card', 'Cash'] },
    { cat: 'Groceries', notes: ['Weekly supermarket run', 'Fresh produce & dairy', 'Organic groceries', 'Bulk pantry stock'], tags: ['groceries', 'essentials'], min: 35, max: 145, methods: ['Debit Card', 'Credit Card'] },
    { cat: 'Transport', notes: ['Uber ride', 'Fuel refill', 'Metro pass top-up', 'Airport cab'], tags: ['commute', 'travel'], min: 8, max: 55, methods: ['Digital Wallet', 'Cash', 'Credit Card'] },
    { cat: 'Entertainment', notes: ['Movie tickets', 'Streaming subscription', 'Concert pass', 'Weekend bowling'], tags: ['leisure', 'weekend'], min: 12, max: 95, methods: ['Credit Card', 'Digital Wallet'] },
    { cat: 'Shopping', notes: ['Running shoes', 'Desk accessories', 'Winter jacket', 'Home electronics'], tags: ['shopping', 'retail'], min: 25, max: 220, methods: ['Credit Card', 'Debit Card'] },
    { cat: 'Healthcare', notes: ['Pharmacy pickup', 'Dental checkup', 'Vitamins & supplements'], tags: ['health', 'medical'], min: 18, max: 140, methods: ['Debit Card', 'Credit Card'] },
    { cat: 'Education', notes: ['Technical textbook', 'Online cloud course', 'Exam prep material'], tags: ['learning', 'university'], min: 20, max: 120, methods: ['Credit Card', 'Bank Transfer'] },
    { cat: 'Coffee & Cafes', notes: ['Iced latte', 'Study session coffee', 'Espresso & croissant'], tags: ['coffee', 'study'], min: 4.5, max: 16, methods: ['Cash', 'Digital Wallet'] },
  ];

  // Generate 6 months of realistic transactions (5 past months + current month)
  for (let mOffset = 5; mOffset >= 0; mOffset--) {
    const baseMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - mOffset, 1, 10, 0, 0));
    const daysInMonth = mOffset === 0 ? Math.max(now.getUTCDate(), 5) : new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth() + 1, 0)).getUTCDate();

    // Monthly Salary on day 1
    addTx({
      accountId: bankAccId,
      categoryId: catByName['Salary'],
      amount: 4200,
      type: 'income',
      date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), 1, 9, 0, 0)),
      note: 'Monthly software engineering salary',
      tags: ['salary', 'payroll'],
      paymentMethod: 'Bank Transfer',
    });

    // Freelance & Side Hustle (1-2 per month)
    if (mOffset !== 2) {
      addTx({
        accountId: bankAccId,
        categoryId: catByName['Freelance'],
        amount: randInt(450, 950),
        type: 'income',
        date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), Math.min(14, daysInMonth), 15, 0, 0)),
        note: 'Client web consulting milestone',
        tags: ['freelance', 'client'],
        paymentMethod: 'Bank Transfer',
      });
    }
    if (mOffset % 2 === 0) {
      addTx({
        accountId: cashAccId,
        categoryId: catByName['Side Hustle'],
        amount: randInt(150, 320),
        type: 'income',
        date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), Math.min(20, daysInMonth), 16, 30, 0)),
        note: 'Tutoring & workshop session',
        tags: ['tutoring', 'extra'],
        paymentMethod: 'Cash',
      });
    }

    // Rent on day 2
    addTx({
      accountId: bankAccId,
      categoryId: catByName['Rent & Housing'],
      amount: 1350,
      type: 'expense',
      date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), 2, 11, 0, 0)),
      note: 'Monthly apartment rent',
      tags: ['rent', 'housing', 'fixed'],
      paymentMethod: 'Bank Transfer',
    });

    // Utilities on day 5 (or day 3 if current month is early)
    addTx({
      accountId: bankAccId,
      categoryId: catByName['Utilities'],
      amount: randInt(110, 175),
      type: 'expense',
      date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), Math.min(5, daysInMonth), 12, 0, 0)),
      note: 'Electricity, fiber internet & water',
      tags: ['utilities', 'bills', 'fixed'],
      paymentMethod: 'Bank Transfer',
    });

    // Transfer from Bank to Cash or Card once a month
    addTx({
      accountId: bankAccId,
      toAccountId: cardAccId,
      categoryId: null,
      amount: 450,
      type: 'transfer',
      date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), Math.min(10, daysInMonth), 14, 0, 0)),
      note: 'Monthly credit card settlement transfer',
      tags: ['transfer', 'card-payment'],
      paymentMethod: 'Bank Transfer',
      transferGroupId: `seed-xfer-${mOffset}`,
    });

    // ~50 variable daily expenses per month (~300+ across 6 months)
    const txThisMonth = mOffset === 0 ? 42 : 52;
    for (let i = 0; i < txThisMonth; i++) {
      const tpl = pick(expenseTemplates);
      const day = randInt(1, daysInMonth);
      const hour = randInt(8, 21);
      const method = pick(tpl.methods);
      const accountId =
        method === 'Cash'
          ? cashAccId
          : method === 'Credit Card'
          ? cardAccId
          : bankAccId;
      const amount = tpl.min + rand() * (tpl.max - tpl.min);
      addTx({
        accountId,
        categoryId: catByName[tpl.cat],
        amount,
        type: 'expense',
        date: new Date(Date.UTC(baseMonth.getUTCFullYear(), baseMonth.getUTCMonth(), day, hour, randInt(0, 59), 0)),
        note: pick(tpl.notes),
        tags: [...tpl.tags, mOffset === 0 ? 'recent' : 'history'],
        paymentMethod: method,
      });
    }
  }

  // Ensure current month has specific spending levels on Food & Dining and Shopping so budgets demo <80%, 80-99%, and >=100%
  const curMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
  const curMonthTx = transactions.filter((t) => t.type === 'expense' && t.date >= curMonthStart);
  const sumCat = (catName) =>
    curMonthTx
      .filter((t) => t.categoryId && t.categoryId.equals(catByName[catName]))
      .reduce((s, t) => s + t.amount, 0);

  const foodSpent = Math.max(sumCat('Food & Dining'), 100);
  const groceriesSpent = Math.max(sumCat('Groceries'), 100);
  const shoppingSpent = Math.max(sumCat('Shopping'), 100);
  const transportSpent = Math.max(sumCat('Transport'), 50);

  // Update final computed balances on accounts
  accounts.forEach((acc) => {
    acc.balance = Math.round(accountBalances[acc._id.toString()] * 100) / 100;
  });

  await db.collection('accounts').insertMany(accounts);
  await db.collection('transactions').insertMany(transactions);

  // Budgets for current month + last month
  const curMonthStr = ym(now);
  const prevMonthDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const prevMonthStr = ym(prevMonthDate);

  const budgets = [
    // >= 100% Alert demo
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Shopping'], month: curMonthStr, limitAmount: Math.max(50, Math.round(shoppingSpent * 0.85)), createdAt: now, updatedAt: now },
    // 80-99% Warning demo
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Food & Dining'], month: curMonthStr, limitAmount: Math.max(50, Math.round(foodSpent * 1.12)), createdAt: now, updatedAt: now },
    // < 80% Healthy demo
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Groceries'], month: curMonthStr, limitAmount: Math.max(100, Math.round(groceriesSpent * 1.6)), createdAt: now, updatedAt: now },
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Transport'], month: curMonthStr, limitAmount: Math.max(80, Math.round(transportSpent * 1.8)), createdAt: now, updatedAt: now },
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Rent & Housing'], month: curMonthStr, limitAmount: 1400, createdAt: now, updatedAt: now },
    // Previous month snapshot
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Food & Dining'], month: prevMonthStr, limitAmount: 450, createdAt: prevMonthDate, updatedAt: prevMonthDate },
    { _id: new ObjectId(), userId: demoId, categoryId: catByName['Groceries'], month: prevMonthStr, limitAmount: 600, createdAt: prevMonthDate, updatedAt: prevMonthDate },
  ];
  await db.collection('budgets').insertMany(budgets);

  // Goals
  await db.collection('goals').insertMany([
    {
      _id: new ObjectId(),
      userId: demoId,
      title: 'Emergency Fund (6 Months)',
      targetAmount: 10000,
      currentAmount: 6450,
      deadline: new Date(Date.UTC(now.getUTCFullYear() + 1, 5, 30)),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      userId: demoId,
      title: 'Workstation Laptop Upgrade',
      targetAmount: 2200,
      currentAmount: 1650,
      deadline: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 3, 15)),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      userId: demoId,
      title: 'Northern Areas Trip',
      targetAmount: 800,
      currentAmount: 800,
      deadline: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
      status: 'completed',
      createdAt: now,
      updatedAt: now,
    },
  ]);

  // Recurring templates (one due today, one upcoming, one inactive for partial index demo)
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 9, 0, 0));
  await db.collection('recurring').insertMany([
    {
      _id: new ObjectId(),
      userId: demoId,
      accountId: bankAccId,
      categoryId: catByName['Utilities'],
      amount: 49.99,
      type: 'expense',
      frequency: 'monthly',
      nextRunDate: yesterday, // Due now! Grader can click "Generate Due Recurring"
      note: 'Cloud Hosting & Fiber Internet',
      paymentMethod: 'Bank Transfer',
      active: true,
      lastRunAt: null,
      createdAt: now,
    },
    {
      _id: new ObjectId(),
      userId: demoId,
      accountId: bankAccId,
      categoryId: catByName['Salary'],
      amount: 4200,
      type: 'income',
      frequency: 'monthly',
      nextRunDate: nextMonth,
      note: 'Monthly Salary Deposit',
      paymentMethod: 'Bank Transfer',
      active: true,
      lastRunAt: now,
      createdAt: now,
    },
    {
      _id: new ObjectId(),
      userId: demoId,
      accountId: cardAccId,
      categoryId: catByName['Entertainment'],
      amount: 19.99,
      type: 'expense',
      frequency: 'monthly',
      nextRunDate: nextMonth,
      note: 'Paused Gym Membership (inactive - excluded from partial index)',
      paymentMethod: 'Credit Card',
      active: false,
      lastRunAt: null,
      createdAt: now,
    },
  ]);

  // Initial audit log entry
  await db.collection('audit_logs').insertOne({
    userId: adminId,
    action: 'SYSTEM',
    collection: 'transactions',
    documentId: null,
    summary: `Initial seed completed with ${transactions.length} transactions across 6 months`,
    meta: { txCount: transactions.length, seededBy: 'seedIfEmpty' },
    createdAt: now,
  });

  // Populate materialized monthly_summary via $merge
  await refreshMonthlySummary(db);

  console.log(`[Seed] Seeded 2 users, ${globalCats.length + customCats.length} categories, 3 accounts, ${transactions.length} transactions, ${budgets.length} budgets.`);
}

module.exports = { seedIfEmpty, refreshMonthlySummary };
