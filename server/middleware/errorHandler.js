/**
 * Consistent JSON Error Handling & Validation Helpers
 */
const { ObjectId } = require('mongodb');

class ApiError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function parseObjectId(id, label = 'ID') {
  if (!id || !ObjectId.isValid(id)) {
    throw new ApiError(400, `Invalid ${label}`);
  }
  return new ObjectId(id);
}

function errorHandler(err, req, res, _next) {
  // Handle MongoDB $jsonSchema validation errors (code 121) & duplicate key errors (code 11000)
  if (err && err.code === 121) {
    return res.status(400).json({
      success: false,
      error: 'Database schema validation failed ($jsonSchema)',
      details: err.errInfo?.details || err.message,
    });
  }
  if (err && err.code === 11000) {
    const fields = Object.keys(err.keyPattern || {});
    return res.status(409).json({
      success: false,
      error: `Duplicate value violates unique index${fields.length ? ` (${fields.join(', ')})` : ''}`,
    });
  }

  const status = err.statusCode || 500;
  if (status >= 500) {
    console.error('[ServerError]', err);
  }
  res.status(status).json({
    success: false,
    error: err.message || 'Internal server error',
    ...(err.details ? { details: err.details } : {}),
  });
}

module.exports = { ApiError, asyncHandler, parseObjectId, errorHandler };
