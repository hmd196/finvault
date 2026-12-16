/**
 * MongoDB Connection Singleton with Retry Logic
 * Uses the official MongoDB Node.js Driver so we have direct access to
 * $jsonSchema validators, index creation, multi-document ACID transactions,
 * explain('executionStats'), bulkWrite, and Change Streams.
 */
const { MongoClient } = require('mongodb');

let client = null;
let db = null;

const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 3000;

async function connectDB() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is not set.');
  }

  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      client = new MongoClient(uri, {
        maxPoolSize: 20,
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 10000,
      });
      await client.connect();
      // Verify connectivity with a ping command
      await client.db().command({ ping: 1 });
      db = client.db();
      console.log(`[MongoDB] Connected to database "${db.databaseName}" on attempt ${attempt}`);
      return db;
    } catch (err) {
      lastError = err;
      console.error(`[MongoDB] Connection attempt ${attempt}/${MAX_RETRIES} failed: ${err.message}`);
      if (attempt < MAX_RETRIES) {
        await new Promise((res) => setTimeout(res, RETRY_DELAY_MS));
      }
    }
  }

  throw new Error(`Failed to connect to MongoDB after ${MAX_RETRIES} attempts: ${lastError?.message}`);
}

function getDb() {
  if (!db) {
    throw new Error('Database not initialized. Call connectDB() first.');
  }
  return db;
}

function getClient() {
  if (!client) {
    throw new Error('MongoClient not initialized. Call connectDB() first.');
  }
  return client;
}

async function closeDB() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

module.exports = { connectDB, getDb, getClient, closeDB };
