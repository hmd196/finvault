/**
 * Main Application Entry Point
 * Configures Express, security middleware (helmet, cors), MongoDB initialization
 * ($jsonSchema validators, indexes, idempotent seeding, Change Streams), API routes,
 * daily recurring cron job, and static frontend serving.
 */
require('dotenv').config();

for (const variable of ['MONGODB_URI', 'JWT_SECRET']) {
  if (!process.env[variable]?.trim()) {
    console.error(`[Fatal] Required environment variable ${variable} is missing. Set it in .env or the deployment environment.`);
    process.exit(1);
  }
}

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');

const { connectDB, getDb } = require('./db/client');
const { applyValidators } = require('./db/validators');
const { createIndexes } = require('./db/indexes');
const { seedIfEmpty, refreshMonthlySummary } = require('./db/seed');
const { startChangeStreams } = require('./db/audit');
const { runDueRecurring } = require('./controllers/recurringController');
const { errorHandler } = require('./middleware/errorHandler');
const apiRouter = require('./routes/api');

const app = express();
const PORT = process.env.PORT || 5000;

// Trust reverse proxy (Render/Railway/Nginx) so rate-limit reads client IP accurately
app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Health check endpoint (verifies MongoDB connectivity)
app.get('/api/health', async (_req, res) => {
  try {
    const db = getDb();
    await db.command({ ping: 1 });
    res.json({
      success: true,
      status: 'healthy',
      database: db.databaseName,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({
      success: false,
      status: 'unhealthy',
      error: err.message,
    });
  }
});

app.use('/api', apiRouter);

// Unknown API routes return JSON 404
app.use('/api', (_req, res) => {
  res.status(404).json({ success: false, error: 'API endpoint not found.' });
});

// Serve static frontend files
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// SPA fallback for every non-API path
app.use((_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use(errorHandler);

async function bootstrap() {
  const db = await connectDB();
  await applyValidators(db);
  await createIndexes(db);
  await seedIfEmpty(db);
  startChangeStreams(db);

  // Daily recurring & materialized summary cron (runs every 24h)
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  setInterval(async () => {
    try {
      const res = await runDueRecurring(db);
      if (res.generatedCount > 0) {
        await refreshMonthlySummary(db);
      }
    } catch (err) {
      console.error('[Cron] Daily recurring job failed:', err.message);
    }
  }, ONE_DAY_MS).unref();

  app.listen(PORT, () => {
    console.log(`[Server] Personal Expense Tracker running on http://localhost:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('[Fatal] Startup failed:', err);
  process.exit(1);
});
