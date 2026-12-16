/**
 * Categories Controller
 * Manages global default categories (userId: null, isGlobal: true) and user custom categories.
 */
const { ObjectId } = require('mongodb');
const { getDb } = require('../db/client');
const { logAudit } = require('../db/audit');
const { ApiError, asyncHandler, parseObjectId } = require('../middleware/errorHandler');

const listCategories = asyncHandler(async (req, res) => {
  const db = getDb();
  const categories = await db
    .collection('categories')
    .find({
      $or: [{ isGlobal: true }, { userId: req.user._id }],
    })
    .sort({ isGlobal: -1, type: 1, name: 1 })
    .toArray();

  res.json({ success: true, categories });
});

const createCategory = asyncHandler(async (req, res) => {
  const { name, type, color = '#6366f1', icon = '🏷️' } = req.body;
  if (!name || !String(name).trim()) {
    throw new ApiError(400, 'Category name is required.');
  }
  if (!['income', 'expense'].includes(type)) {
    throw new ApiError(400, 'Category type must be "income" or "expense".');
  }

  const db = getDb();
  const doc = {
    _id: new ObjectId(),
    userId: req.user._id,
    name: String(name).trim(),
    type,
    color: String(color || '#6366f1'),
    icon: String(icon || '🏷️'),
    isGlobal: false,
    createdAt: new Date(),
  };

  await db.collection('categories').insertOne(doc);
  await logAudit(db, {
    userId: req.user._id,
    action: 'CREATE',
    collection: 'categories',
    documentId: doc._id,
    summary: `Created custom category "${doc.name}" (${doc.type})`,
  });

  res.status(201).json({ success: true, category: doc });
});

const updateCategory = asyncHandler(async (req, res) => {
  const categoryId = parseObjectId(req.params.id, 'category ID');
  const { name, color, icon } = req.body;
  const update = {};
  if (name !== undefined) {
    if (!String(name).trim()) throw new ApiError(400, 'Category name cannot be empty.');
    update.name = String(name).trim();
  }
  if (color !== undefined) update.color = String(color);
  if (icon !== undefined) update.icon = String(icon);

  if (Object.keys(update).length === 0) {
    throw new ApiError(400, 'No fields provided to update.');
  }

  const db = getDb();
  const result = await db.collection('categories').findOneAndUpdate(
    { _id: categoryId, userId: req.user._id, isGlobal: false },
    { $set: update },
    { returnDocument: 'after' }
  );

  if (!result) {
    throw new ApiError(404, 'Custom category not found (global categories can only be edited by admins).');
  }

  await logAudit(db, {
    userId: req.user._id,
    action: 'UPDATE',
    collection: 'categories',
    documentId: categoryId,
    summary: `Updated custom category "${result.name}"`,
  });

  res.json({ success: true, category: result });
});

const deleteCategory = asyncHandler(async (req, res) => {
  const categoryId = parseObjectId(req.params.id, 'category ID');
  const db = getDb();

  const deleted = await db
    .collection('categories')
    .findOneAndDelete({ _id: categoryId, userId: req.user._id, isGlobal: false });

  if (!deleted) {
    throw new ApiError(404, 'Custom category not found or cannot delete global category.');
  }

  // Nullify categoryId on any transactions using this deleted category
  await db.collection('transactions').updateMany(
    { userId: req.user._id, categoryId },
    { $set: { categoryId: null, updatedAt: new Date() } }
  );

  await logAudit(db, {
    userId: req.user._id,
    action: 'DELETE',
    collection: 'categories',
    documentId: categoryId,
    summary: `Deleted custom category "${deleted.name}"`,
  });

  res.json({ success: true, message: 'Custom category deleted.' });
});

module.exports = { listCategories, createCategory, updateCategory, deleteCategory };
