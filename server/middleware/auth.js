/**
 * JWT Authentication & Role-Based Authorization Middleware
 */
const jwt = require('jsonwebtoken');
const { ObjectId } = require('mongodb');
const { getDb } = require('../db/client');
const { ApiError } = require('./errorHandler');

function getJwtSecret() {
  return process.env.JWT_SECRET || 'dev-fallback-secret-change-in-prod';
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) {
      throw new ApiError(401, 'Authentication required. Please log in.');
    }

    let payload;
    try {
      payload = jwt.verify(token, getJwtSecret());
    } catch (err) {
      throw new ApiError(401, 'Invalid or expired token. Please log in again.');
    }

    const db = getDb();
    const user = await db.collection('users').findOne(
      { _id: new ObjectId(payload.userId) },
      { projection: { passwordHash: 0 } }
    );

    if (!user) {
      throw new ApiError(401, 'User account not found.');
    }
    if (!user.isActive) {
      throw new ApiError(403, 'Your account has been disabled by an administrator.');
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return next(new ApiError(403, 'Administrator access required.'));
  }
  next();
}

module.exports = { authenticate, requireAdmin, getJwtSecret };
