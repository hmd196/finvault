/**
 * Advanced MongoDB Feature: Change Tracking (audit_logs + Change Streams)
 * Records CREATE, UPDATE, DELETE, TRANSFER, LOGIN events in a TTL-indexed audit_logs collection,
 * and optionally attaches a MongoDB Change Stream listener when supported by the replica set.
 */
const { ObjectId } = require('mongodb');

const recentChangeStreamEvents = [];

async function logAudit(db, { userId = null, action, collection, documentId = null, summary = '', meta = {} }, session = null) {
  try {
    const doc = {
      userId: userId ? (typeof userId === 'string' ? new ObjectId(userId) : userId) : null,
      action,
      collection,
      documentId: documentId || null,
      summary: String(summary).slice(0, 300),
      meta,
      createdAt: new Date(),
    };
    const options = session ? { session } : {};
    await db.collection('audit_logs').insertOne(doc, options);
  } catch (err) {
    console.error('[AuditLog] Failed to write audit log:', err.message);
  }
}

function startChangeStreams(db) {
  try {
    const txStream = db.collection('transactions').watch([], { fullDocument: 'updateLookup' });
    txStream.on('change', (change) => {
      recentChangeStreamEvents.unshift({
        ns: 'transactions',
        operationType: change.operationType,
        documentId: change.documentKey?._id?.toString(),
        timestamp: new Date().toISOString(),
      });
      if (recentChangeStreamEvents.length > 20) recentChangeStreamEvents.pop();
    });
    txStream.on('error', (err) => {
      // Gracefully ignore if MongoDB cluster doesn't support Change Streams
      console.warn('[ChangeStream] Listener paused/unavailable:', err.message);
    });
    console.log('[MongoDB] Change Stream listener active on transactions.');
  } catch (err) {
    console.warn('[ChangeStream] Could not start:', err.message);
  }
}

function getRecentChangeStreamEvents() {
  return recentChangeStreamEvents;
}

module.exports = { logAudit, startChangeStreams, getRecentChangeStreamEvents };
