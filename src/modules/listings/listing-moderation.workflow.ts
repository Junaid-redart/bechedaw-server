import type { ListingStatus } from "../marketplace/marketplace.types.js";

export const blockingListingOrderStatuses = ["pending", "confirmed", "shipped"] as const;
export const moderationBlockedOrderStatuses = ["pending", "confirmed", "shipped", "delivered"] as const;

export function canModerateListing(status: ListingStatus, relatedOrderCount: number): boolean {
  return status === "pending" && relatedOrderCount === 0;
}

export function listingStatusAfterRemoval(status: ListingStatus): ListingStatus {
  return status === "sold" ? "sold" : "rejected";
}
