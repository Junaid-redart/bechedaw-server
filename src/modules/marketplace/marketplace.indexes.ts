import { getDatabase } from "../../config/database.js";

let indexesPromise: Promise<void> | undefined;

export function ensureMarketplaceIndexes(): Promise<void> {
  if (!indexesPromise) {
    const database = getDatabase();
    indexesPromise = Promise.all([
      database.collection("categories").createIndex(
        { name: 1 },
        {
          unique: true,
          name: "category_name_unique_case_insensitive",
          collation: { locale: "en", strength: 2 },
        },
      ),
      database.collection("listings").createIndex(
        { status: 1, deletedAt: 1, createdAt: -1 },
        { name: "listing_public_newest" },
      ),
      database.collection("listings").createIndex(
        { status: 1, deletedAt: 1, price: 1 },
        { name: "listing_public_price" },
      ),
      database.collection("listings").createIndex(
        { status: 1, deletedAt: 1, views: -1, createdAt: -1 },
        { name: "listing_public_popularity" },
      ),
      database.collection("listings").createIndex(
        { sellerId: 1, deletedAt: 1, createdAt: -1 },
        { name: "listing_seller_created" },
      ),
      database.collection("listings").createIndex(
        { categoryId: 1, status: 1, deletedAt: 1, createdAt: -1 },
        { name: "listing_category_status_created" },
      ),
      database.collection("users").createIndex(
        { role: 1, isBanned: 1 },
        { name: "seller_public_availability" },
      ),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        indexesPromise = undefined;
        throw error;
      });
  }

  return indexesPromise;
}
