import { MongoClient, type Db } from "mongodb";
import { env } from "./env.js";

export type DatabaseStatus = "not-configured" | "connecting" | "connected" | "disconnected";

let client: MongoClient | undefined;
let database: Db | undefined;
let status: DatabaseStatus = env.mongoUri ? "disconnected" : "not-configured";

export function getDatabaseStatus(): DatabaseStatus {
  return status;
}

export function getDatabase(): Db {
  if (!database) {
    throw new Error("MongoDB is not connected. Configure MONGODB_URI and connect before database access.");
  }
  return database;
}

export function getMongoClient(): MongoClient {
  if (!client) {
    throw new Error("MongoDB is not connected. Configure MONGODB_URI and connect before database access.");
  }
  return client;
}

export async function connectToDatabase(): Promise<void> {
  if (!env.mongoUri) {
    console.warn("MONGODB_URI is not configured; database-backed features are unavailable.");
    status = "not-configured";
    return;
  }

  status = "connecting";
  const nextClient = new MongoClient(env.mongoUri, { serverSelectionTimeoutMS: 5_000 });

  try {
    await nextClient.connect();
    const nextDatabase = nextClient.db(env.mongoDatabaseName);
    await nextDatabase.command({ ping: 1 });
    client = nextClient;
    database = nextDatabase;
    status = "connected";
    console.info(`MongoDB connected (${env.mongoDatabaseName}).`);
  } catch (error) {
    status = "disconnected";
    await nextClient.close();
    throw new Error("Could not connect to MongoDB. Check MONGODB_URI and database availability.", { cause: error });
  }
}

export async function disconnectFromDatabase(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    database = undefined;
  }
  status = env.mongoUri ? "disconnected" : "not-configured";
}
