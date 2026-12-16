/**
 * Express API Router
 * Mounts all authenticated, user-scoped, and admin-restricted endpoints.
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { authenticate, requireAdmin } = require('../middleware/auth');

const authCtrl = require('../controllers/authController');
const accountCtrl = require('../controllers/accountController');
const categoryCtrl = require('../controllers/categoryController');
const txCtrl = require('../controllers/transactionController');
const budgetCtrl = require('../controllers/budgetController');
const goalCtrl = require('../controllers/goalController');
const recurringCtrl = require('../controllers/recurringController');
const reportCtrl = require('../controllers/reportController');
const adminCtrl = require('../controllers/adminController');

const router = express.Router();

// Rate-limit login attempts to prevent brute-force attacks
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many login attempts. Please wait 15 minutes and try again.' },
});

// Auth Routes
router.post('/auth/register', authCtrl.register);
router.post('/auth/login', loginLimiter, authCtrl.login);
router.post('/auth/logout', authenticate, authCtrl.logout);
router.get('/auth/me', authenticate, authCtrl.me);

// Accounts & ACID Multi-Document Transfers / Delete
router.get('/accounts', authenticate, accountCtrl.listAccounts);
router.post('/accounts', authenticate, accountCtrl.createAccount);
router.put('/accounts/:id', authenticate, accountCtrl.updateAccount);
router.delete('/accounts/:id', authenticate, accountCtrl.deleteAccount);
router.post('/accounts/transfer', authenticate, accountCtrl.transferBetweenAccounts);

// Categories (Global + Custom)
router.get('/categories', authenticate, categoryCtrl.listCategories);
router.post('/categories', authenticate, categoryCtrl.createCategory);
router.put('/categories/:id', authenticate, categoryCtrl.updateCategory);
router.delete('/categories/:id', authenticate, categoryCtrl.deleteCategory);

// Transactions (CRUD, Search/Filter/Sort/Paginate, $push/$pull tags, CSV Export/Import)
router.get('/transactions/export/csv', authenticate, txCtrl.exportCsv);
router.post('/transactions/import/csv', authenticate, txCtrl.importCsv);
router.get('/transactions', authenticate, txCtrl.listTransactions);
router.post('/transactions', authenticate, txCtrl.createTransaction);
router.put('/transactions/:id', authenticate, txCtrl.updateTransaction);
router.delete('/transactions/:id', authenticate, txCtrl.deleteTransaction);
router.post('/transactions/:id/tags', authenticate, txCtrl.addTag);
router.delete('/transactions/:id/tags/:tag', authenticate, txCtrl.removeTag);

// Budgets (Upsert + Aggregation progress)
router.get('/budgets', authenticate, budgetCtrl.listBudgets);
router.post('/budgets', authenticate, budgetCtrl.upsertBudget);
router.delete('/budgets/:id', authenticate, budgetCtrl.deleteBudget);

// Savings Goals
router.get('/goals', authenticate, goalCtrl.listGoals);
router.post('/goals', authenticate, goalCtrl.createGoal);
router.post('/goals/:id/contribute', authenticate, goalCtrl.contributeGoal);
router.delete('/goals/:id', authenticate, goalCtrl.deleteGoal);

// Recurring Templates & bulkWrite Generation
router.get('/recurring', authenticate, recurringCtrl.listRecurring);
router.post('/recurring', authenticate, recurringCtrl.createRecurring);
router.patch('/recurring/:id/toggle', authenticate, recurringCtrl.toggleRecurring);
router.delete('/recurring/:id', authenticate, recurringCtrl.deleteRecurring);
router.post('/recurring/generate', authenticate, recurringCtrl.generateDueRecurring);

// Dashboard ($facet) & Reports ($bucket, $setWindowFields, $merge)
router.get('/dashboard', authenticate, reportCtrl.getDashboard);
router.get('/reports', authenticate, reportCtrl.getReports);
router.post('/reports/refresh-summary', authenticate, reportCtrl.refreshMaterializedSummary);

// Admin Routes (System Aggregates + User Management + Global Categories + DB Insights)
router.get('/admin/stats', authenticate, requireAdmin, adminCtrl.getSystemStats);
router.get('/admin/users', authenticate, requireAdmin, adminCtrl.listUsers);
router.patch('/admin/users/:id/toggle', authenticate, requireAdmin, adminCtrl.toggleUserStatus);
router.get('/admin/categories', authenticate, requireAdmin, adminCtrl.listGlobalCategories);
router.post('/admin/categories', authenticate, requireAdmin, adminCtrl.createGlobalCategory);
router.delete('/admin/categories/:id', authenticate, requireAdmin, adminCtrl.deleteGlobalCategory);
router.get('/admin/insights', authenticate, requireAdmin, adminCtrl.getDbInsights);
router.post('/admin/insights/run-pipeline', authenticate, requireAdmin, adminCtrl.runPipelineInsight);

module.exports = router;
