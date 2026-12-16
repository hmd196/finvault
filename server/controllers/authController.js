/**
 * Authentication Controller: Register, Login, Logout, Profile
 */
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongodb');
const { getDb } = require('../db/client');
const { logAudit } = require('../db/audit');
const { getJwtSecret } = require('../middleware/auth');
const { ApiError, asyncHandler } = require('../middleware/errorHandler');

function signToken(user) {
  return jwt.sign(
    { userId: user._id.toString(), role: user.role, email: user.email },
    getJwtSecret(),
    { expiresIn: '7d' }
  );
}

const register = asyncHandler(async (req, res) => {
  const { name, email, password, currency = 'USD' } = req.body;
  if (!name || typeof name !== 'string' || name.trim().length < 2) {
    throw new ApiError(400, 'Name must be at least 2 characters.');
  }
  if (!email || typeof email !== 'string' || !/^.+@.+\..+$/.test(email.trim())) {
    throw new ApiError(400, 'Please enter a valid email address.');
  }
  if (!password || typeof password !== 'string' || password.length < 6) {
    throw new ApiError(400, 'Password must be at least 6 characters.');
  }

  const db = getDb();
  const normalizedEmail = email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(password, 10);
  const now = new Date();
  const userId = new ObjectId();

  const userDoc = {
    _id: userId,
    name: name.trim(),
    email: normalizedEmail,
    passwordHash,
    role: 'user',
    isActive: true,
    currency: String(currency).slice(0, 5),
    createdAt: now,
    updatedAt: now,
  };

  await db.collection('users').insertOne(userDoc);

  // Provision two starter accounts for new users
  await db.collection('accounts').insertMany([
    {
      _id: new ObjectId(),
      userId,
      name: 'Main Bank Account',
      type: 'Bank',
      balance: 0,
      currency: userDoc.currency,
      color: '#3b82f6',
      createdAt: now,
      updatedAt: now,
    },
    {
      _id: new ObjectId(),
      userId,
      name: 'Cash Wallet',
      type: 'Cash',
      balance: 0,
      currency: userDoc.currency,
      color: '#10b981',
      createdAt: now,
      updatedAt: now,
    },
  ]);

  await logAudit(db, {
    userId,
    action: 'CREATE',
    collection: 'users',
    documentId: userId,
    summary: `New user registered: ${normalizedEmail}`,
  });

  const token = signToken(userDoc);
  res.status(201).json({
    success: true,
    token,
    user: {
      _id: userId,
      name: userDoc.name,
      email: userDoc.email,
      role: userDoc.role,
      currency: userDoc.currency,
    },
  });
});

const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    throw new ApiError(400, 'Email and password are required.');
  }

  const db = getDb();
  const user = await db.collection('users').findOne({ email: String(email).trim().toLowerCase() });
  if (!user) {
    throw new ApiError(401, 'Invalid email or password.');
  }
  if (!user.isActive) {
    throw new ApiError(403, 'Account is disabled. Contact an administrator.');
  }

  const match = await bcrypt.compare(String(password), user.passwordHash);
  if (!match) {
    throw new ApiError(401, 'Invalid email or password.');
  }

  await logAudit(db, {
    userId: user._id,
    action: 'LOGIN',
    collection: 'users',
    documentId: user._id,
    summary: `User logged in (${user.role})`,
  });

  const token = signToken(user);
  res.json({
    success: true,
    token,
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      currency: user.currency || 'USD',
    },
  });
});

const logout = asyncHandler(async (req, res) => {
  const db = getDb();
  await logAudit(db, {
    userId: req.user._id,
    action: 'LOGIN',
    collection: 'users',
    documentId: req.user._id,
    summary: 'User logged out',
  });
  res.json({ success: true, message: 'Logged out successfully.' });
});

const me = asyncHandler(async (req, res) => {
  res.json({ success: true, user: req.user });
});

module.exports = { register, login, logout, me };
