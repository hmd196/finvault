/**
 * End-to-End Smoke Test
 * Usage: node scripts/smoke-test.js [BASE_URL]
 * Default BASE_URL: http://localhost:5000
 */
const BASE_URL = (process.argv[2] || process.env.BASE_URL || 'http://localhost:5000').replace(/\/+$/, '');

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function req(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, options);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Expected JSON from ${path} (${res.status}), got: ${text.slice(0, 180)}`);
  }
  return { status: res.status, json };
}

async function main() {
  console.log(`\n=== Running FinVault Smoke Test against ${BASE_URL} ===\n`);

  // 1. Health Route
  const health = await req('/api/health');
  assert(health.status === 200 && health.json.success && health.json.status === 'healthy', `Health check failed: ${JSON.stringify(health.json)}`);
  console.log(`✅ [1/7] /api/health OK (db="${health.json.database}")`);

  // 2. Login Demo User
  const demoLogin = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'demo@expensetracker.com', password: 'Demo@123' }),
  });
  assert(demoLogin.status === 200 && demoLogin.json.token, `Demo login failed: ${JSON.stringify(demoLogin.json)}`);
  const demoToken = demoLogin.json.token;
  console.log(`✅ [2/7] Demo User login OK (${demoLogin.json.user.email})`);

  // 3. Login Admin
  const adminLogin = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@expensetracker.com', password: 'Admin@123' }),
  });
  assert(adminLogin.status === 200 && adminLogin.json.token, `Admin login failed: ${JSON.stringify(adminLogin.json)}`);
  const adminToken = adminLogin.json.token;
  console.log(`✅ [3/7] Admin login OK (${adminLogin.json.user.email})`);

  // 4. Role Guard Check (Demo user cannot access /api/admin/insights)
  const forbidden = await req('/api/admin/insights', {
    headers: { Authorization: `Bearer ${demoToken}` },
  });
  assert(forbidden.status === 403, `Expected 403 for non-admin on /api/admin/insights, got ${forbidden.status}`);
  console.log('✅ [4/7] Role-based access control OK (403 for non-admin)');

  // 5. Dashboard $facet
  const dash = await req('/api/dashboard', {
    headers: { Authorization: `Bearer ${demoToken}` },
  });
  assert(dash.status === 200 && dash.json.success, `Dashboard failed: ${JSON.stringify(dash.json)}`);
  assert(Array.isArray(dash.json.accounts) && dash.json.accounts.length >= 2, 'Expected >= 2 seeded accounts');
  assert(Array.isArray(dash.json.monthlyTrend) && dash.json.monthlyTrend.length >= 1, 'Expected monthlyTrend from $facet');
  assert(Array.isArray(dash.json.recentTransactions) && dash.json.recentTransactions.length > 0, 'Expected recentTransactions from $facet');
  console.log(
    `✅ [5/7] Dashboard $facet OK (netWorth=$${dash.json.kpis.netWorth}, categories=${dash.json.categoryBreakdown.length}, trendMonths=${dash.json.monthlyTrend.length})`
  );

  // 6. ACID Transfer Transaction + Cleanup Delete
  const [accA, accB] = dash.json.accounts;
  const xfer = await req('/api/accounts/transfer', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${demoToken}`,
    },
    body: JSON.stringify({
      fromAccountId: accA._id,
      toAccountId: accB._id,
      amount: 10,
      note: 'Smoke test ACID transfer',
    }),
  });
  assert(xfer.status === 201 && xfer.json.transaction?._id, `Transfer failed: ${JSON.stringify(xfer.json)}`);
  const txId = xfer.json.transaction._id;
  // Revert via ACID delete so seeded balances remain clean
  const delXfer = await req(`/api/transactions/${txId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${demoToken}` },
  });
  assert(delXfer.status === 200 && delXfer.json.success, `Transfer cleanup failed: ${JSON.stringify(delXfer.json)}`);
  console.log(`✅ [6/7] ACID Transfer & Revert OK ("${accA.name}" -> "${accB.name}" $10.00)`);

  // 7. DB Insights explain("executionStats") & Pipeline Runner
  const insights = await req('/api/admin/insights', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert(insights.status === 200 && insights.json.success, `DB Insights failed: ${JSON.stringify(insights.json)}`);
  assert(insights.json.collections.length === 9, `Expected 9 collections, got ${insights.json.collections.length}`);
  for (const q of insights.json.explainQueries) {
    assert(q.stats.executionSuccess, `Explain failed for ${q.name}`);
    assert(q.stats.usedIndex && q.stats.usedIndex !== 'COLLSCAN', `Expected IXSCAN for ${q.name}, got ${q.stats.usedIndex}`);
  }
  const pipeRun = await req('/api/admin/insights/run-pipeline', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ key: 'bucket_spending_tiers' }),
  });
  assert(pipeRun.status === 200 && pipeRun.json.resultCount > 0, `Pipeline run failed: ${JSON.stringify(pipeRun.json)}`);

  console.log('✅ [7/7] DB Insights explain("executionStats") & Pipeline Runner OK:');
  for (const q of insights.json.explainQueries) {
    console.log(
      `   - ${q.name}: IXSCAN (${q.stats.usedIndex}), nReturned=${q.stats.nReturned}, docsExamined=${q.stats.totalDocsExamined}, time=${q.stats.executionTimeMillis}ms`
    );
  }
  console.log('\n🎉 All smoke tests passed!\n');
}

main().catch((err) => {
  console.error('\n❌ Smoke test failed:', err.message);
  process.exit(1);
});
