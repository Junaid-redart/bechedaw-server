import { getDatabase } from "../../config/database.js";

let adminIndexesPromise: Promise<void> | undefined;

export function ensureAdminIndexes(): Promise<void> {
  if (!adminIndexesPromise) {
    const database = getDatabase();
    adminIndexesPromise = Promise.all([
      database.collection("users").createIndex(
        { createdAt: -1, _id: -1 },
        { name: "admin_users_created" },
      ),
      database.collection("sellerApplications").createIndex(
        { status: 1, createdAt: -1 },
        { name: "seller_application_status_created" },
      ),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        adminIndexesPromise = undefined;
        throw error;
      });
  }
  return adminIndexesPromise;
}
