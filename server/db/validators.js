/**
 * Advanced MongoDB Feature: JSON Schema Validation ($jsonSchema)
 * Applies native server-side schema validation on every collection via
 * createCollection() or collMod() so invalid documents are rejected at the DB engine level.
 */

const schemas = {
  users: {
    bsonType: 'object',
    required: ['name', 'email', 'passwordHash', 'role', 'isActive', 'createdAt'],
    properties: {
      name: { bsonType: 'string', minLength: 2, maxLength: 100 },
      email: { bsonType: 'string', pattern: '^.+@.+\\..+$' },
      passwordHash: { bsonType: 'string', minLength: 10 },
      role: { enum: ['user', 'admin'] },
      isActive: { bsonType: 'bool' },
      currency: { bsonType: 'string' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  accounts: {
    bsonType: 'object',
    required: ['userId', 'name', 'type', 'balance', 'currency', 'createdAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      name: { bsonType: 'string', minLength: 1, maxLength: 80 },
      type: { enum: ['Cash', 'Bank', 'Card'] },
      balance: { bsonType: ['double', 'int', 'long', 'decimal'] },
      currency: { bsonType: 'string' },
      color: { bsonType: 'string' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  categories: {
    bsonType: 'object',
    required: ['name', 'type', 'isGlobal', 'createdAt'],
    properties: {
      userId: { bsonType: ['objectId', 'null'] },
      name: { bsonType: 'string', minLength: 1, maxLength: 60 },
      type: { enum: ['income', 'expense'] },
      color: { bsonType: 'string' },
      icon: { bsonType: 'string' },
      isGlobal: { bsonType: 'bool' },
      createdAt: { bsonType: 'date' },
    },
  },

  transactions: {
    bsonType: 'object',
    required: ['userId', 'accountId', 'amount', 'type', 'date', 'createdAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      accountId: { bsonType: 'objectId' },
      toAccountId: { bsonType: ['objectId', 'null'] },
      categoryId: { bsonType: ['objectId', 'null'] },
      amount: { bsonType: ['double', 'int', 'long', 'decimal'], minimum: 0.01 },
      type: { enum: ['income', 'expense', 'transfer'] },
      date: { bsonType: 'date' },
      note: { bsonType: 'string', maxLength: 500 },
      tags: { bsonType: 'array', items: { bsonType: 'string' } },
      paymentMethod: { enum: ['Cash', 'Debit Card', 'Credit Card', 'Bank Transfer', 'Digital Wallet', 'Other'] },
      transferGroupId: { bsonType: ['string', 'null'] },
      recurringId: { bsonType: ['objectId', 'null'] },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  budgets: {
    bsonType: 'object',
    required: ['userId', 'categoryId', 'month', 'limitAmount', 'createdAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      categoryId: { bsonType: 'objectId' },
      month: { bsonType: 'string', pattern: '^\\d{4}-\\d{2}$' },
      limitAmount: { bsonType: ['double', 'int', 'long', 'decimal'], minimum: 1 },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  goals: {
    bsonType: 'object',
    required: ['userId', 'title', 'targetAmount', 'currentAmount', 'createdAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      title: { bsonType: 'string', minLength: 1, maxLength: 100 },
      targetAmount: { bsonType: ['double', 'int', 'long', 'decimal'], minimum: 1 },
      currentAmount: { bsonType: ['double', 'int', 'long', 'decimal'], minimum: 0 },
      deadline: { bsonType: ['date', 'null'] },
      status: { enum: ['active', 'completed'] },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
    },
  },

  recurring: {
    bsonType: 'object',
    required: ['userId', 'accountId', 'categoryId', 'amount', 'type', 'frequency', 'nextRunDate', 'active', 'createdAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      accountId: { bsonType: 'objectId' },
      categoryId: { bsonType: 'objectId' },
      amount: { bsonType: ['double', 'int', 'long', 'decimal'], minimum: 0.01 },
      type: { enum: ['income', 'expense'] },
      frequency: { enum: ['daily', 'weekly', 'monthly'] },
      nextRunDate: { bsonType: 'date' },
      note: { bsonType: 'string' },
      paymentMethod: { bsonType: 'string' },
      active: { bsonType: 'bool' },
      lastRunAt: { bsonType: ['date', 'null'] },
      createdAt: { bsonType: 'date' },
    },
  },

  audit_logs: {
    bsonType: 'object',
    required: ['action', 'collection', 'createdAt'],
    properties: {
      userId: { bsonType: ['objectId', 'null'] },
      action: { enum: ['CREATE', 'UPDATE', 'DELETE', 'TRANSFER', 'LOGIN', 'SYSTEM'] },
      collection: { bsonType: 'string' },
      documentId: { bsonType: ['objectId', 'string', 'null'] },
      summary: { bsonType: 'string' },
      meta: { bsonType: 'object' },
      createdAt: { bsonType: 'date' },
    },
  },

  monthly_summary: {
    bsonType: 'object',
    required: ['userId', 'month', 'totalIncome', 'totalExpense', 'netSavings', 'txCount', 'updatedAt'],
    properties: {
      userId: { bsonType: 'objectId' },
      month: { bsonType: 'string' },
      totalIncome: { bsonType: ['double', 'int', 'long', 'decimal'] },
      totalExpense: { bsonType: ['double', 'int', 'long', 'decimal'] },
      netSavings: { bsonType: ['double', 'int', 'long', 'decimal'] },
      txCount: { bsonType: ['int', 'long', 'double'] },
      updatedAt: { bsonType: 'date' },
    },
  },
};

async function applyValidators(db) {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existing.map((c) => c.name));

  for (const [name, jsonSchema] of Object.entries(schemas)) {
    const validator = { $jsonSchema: jsonSchema };
    if (!existingNames.has(name)) {
      await db.createCollection(name, {
        validator,
        validationLevel: 'strict',
        validationAction: 'error',
      });
    } else {
      await db.command({
        collMod: name,
        validator,
        validationLevel: 'strict',
        validationAction: 'error',
      });
    }
  }
  console.log(`[MongoDB] Applied $jsonSchema validators to ${Object.keys(schemas).length} collections.`);
}

module.exports = { schemas, applyValidators };
