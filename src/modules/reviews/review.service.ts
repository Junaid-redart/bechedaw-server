import type { ReviewRecord } from "./review.types.js";
import { isDuplicateReviewError } from "./review.workflow.js";

export async function insertReviewOnce(
  reviews: { insertOne(review: ReviewRecord): Promise<unknown> },
  review: ReviewRecord,
): Promise<boolean> {
  try {
    await reviews.insertOne(review);
    return true;
  } catch (error) {
    if (isDuplicateReviewError(error)) {
      return false;
    }
    throw error;
  }
}
