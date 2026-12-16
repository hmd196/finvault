/**
 * Advanced MongoDB Feature: Strategic Indexing
 * Creates compound, unique, text, TTL, and partial indexes across collections.
 */

async function createIndexes(db) {
  // 1. Users: unique email index
  await db.collection('users').createIndex({ email: 1 }, { unique: true, name: 'uniq_user_email' });

  // 2. Accounts: user-scoped lookup
  await db.collection('accounts').createIndex({ userId: 1, name: 1 }, { name: 'idx_account_user_name' });

  // 3. Categories: global vs user custom lookup
  await db.collection('categories').createIndex({ isGlobal: 1, userId: 1 }, { name: 'idx_category_scope' });

  // 4. Transactions: compound & text indexes
  await db.collection('transactions').createIndex(
    { userId: 1, date: -1 },
    { name: 'idx_tx_user_date_desc' }
  );
  await db.collection('transactions').createIndex(
    { userId: 1, categoryId: 1, date: -1 },
    { name: 'idx_tx_user_category_date' }
  );
  await db.collection('transactions').createIndex(
    { userId: 1, accountId: 1, date: -1 },
    { name: 'idx_tx_user_account_date' }
  );
  await db.collection('transactions').createIndex(
    { note: 'text', tags: 'text' },
    { name: 'idx_tx_text_search', weights: { note: 3, tags: 2 } }
  );

  // 5. Budgets: unique composite key preventing duplicate monthly category budgets
  await db.collection('budgets').createIndex(
    { userId: 1, categoryId: 1, month: 1 },
    { unique: true, name: 'uniq_budget_user_cat_month' }
  );

  // 6. Goals: user + deadline
  await db.collection('goals').createIndex({ userId: 1, deadline: 1 }, { name: 'idx_goals_user_deadline' });

  // 7. Recurring: Partial Index (only indexes active=true templates, saving space & write overhead)
  await db.collection('recurring').createIndex(
    { userId: 1, nextRunDate: 1 },
    {
      name: 'idx_recurring_active_partial',
      partialFilterExpression: { active: true },
    }
  );

  // 8. Audit Logs: TTL Index (auto-expires logs after 90 days) + user activity lookup
  await db.collection('audit_logs').createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: 60 * 60 * 24 * 90, name: 'ttl_audit_90d' }
  );
  await db.collection('audit_logs').createIndex(
    { userId: 1, createdAt: -1 },
    { name: 'idx_audit_user_created' }
  );

  // 9. Materialized Monthly Summary: unique key required by $merge
  await db.collection('monthly_summary').createIndex(
    { userId: 1, month: 1 },
    { unique: true, name: 'uniq_monthly_summary_user_month' }
  );

  console.log('[MongoDB] Verified all compound, unique, text, partial, and TTL indexes.');
}

module.exports = { createIndexes };
