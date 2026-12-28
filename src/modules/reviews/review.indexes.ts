import { getDatabase } from "../../config/database.js";

let reviewIndexesPromise: Promise<void> | undefined;

export function ensureReviewIndexes(): Promise<void> {
  if (!reviewIndexesPromise) {
    const reviews = getDatabase().collection("reviews");
    reviewIndexesPromise = Promise.all([
      reviews.createIndex(
        { orderId: 1 },
        { unique: true, name: "review_order_unique" },
      ),
      reviews.createIndex(
        { buyerId: 1, createdAt: -1 },
        { name: "review_buyer_created" },
      ),
      reviews.createIndex(
        { removedAt: 1, createdAt: -1 },
        { name: "review_admin_status_created" },
      ),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        reviewIndexesPromise = undefined;
        throw error;
      });
  }
  return reviewIndexesPromise;
}
