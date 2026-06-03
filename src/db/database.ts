import mongoose from 'mongoose';
import dotenv from 'dotenv';

// Load environment variables from .env before anything else reads them.
dotenv.config();

// ---------------------------------------------------------------------------
// Guard: fail fast if the connection string is missing
// ---------------------------------------------------------------------------
// Throwing at startup is intentional — a misconfigured environment should
// never allow the server to start silently and serve broken requests.
// ---------------------------------------------------------------------------
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  throw new Error(
    'MONGODB_URI is not defined. Add it to your .env file.\n' +
    'Format: mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/<db>?retryWrites=true&w=majority'
  );
}

// ---------------------------------------------------------------------------
// connectDatabase()
// ---------------------------------------------------------------------------
// Called once from server.ts on startup. Mongoose internally manages a
// connection pool — you never need to call this more than once.
// ---------------------------------------------------------------------------
export const connectDatabase = async (): Promise<void> => {
  try {
    await mongoose.connect(MONGODB_URI, {
      // Name the database explicitly so it does not default to 'test'.
      dbName: 'payment_api',
    });
    console.log('✅ Connected to MongoDB Atlas');
  } catch (error) {
    console.error('❌ MongoDB connection failed:', error);
    // In test environments, throw so Jest can surface the real error.
    // In production/dev, exit with a non-zero code so process managers restart us.
    if (process.env.NODE_ENV === 'test') {
      throw error;
    }
    process.exit(1);
  }
};

// ---------------------------------------------------------------------------
// disconnectDatabase()
// ---------------------------------------------------------------------------
// Called in tests (afterAll) and on graceful shutdown (SIGTERM handler)
// to cleanly close the connection pool.
// ---------------------------------------------------------------------------
export const disconnectDatabase = async (): Promise<void> => {
  await mongoose.disconnect();
  console.log('🔌 Disconnected from MongoDB Atlas');
};

export default mongoose;
