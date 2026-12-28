import { ObjectId } from "mongodb";
import { getDatabase } from "../../config/database.js";
import type { OrderRecord } from "../orders/order.types.js";
import type { ReviewRecord, ReviewResponse } from "./review.types.js";

interface ReviewUserRecord {
  _id: ObjectId;
  name?: string;
  email?: string;
  businessName?: string;
}

export async function presentReviews(
  records: ReviewRecord[],
  audience: "buyer" | "admin",
): Promise<ReviewResponse[]> {
  if (records.length === 0) {
    return [];
  }
  const userIds = [...new Set(records.flatMap((review) => [review.buyerId, review.sellerId]))]
    .filter((id) => /^[\da-f]{24}$/i.test(id))
    .map((id) => new ObjectId(id));
  const orderIds = records.map((review) => review.orderId);
  const [users, orders] = await Promise.all([
    getDatabase().collection<ReviewUserRecord>("users")
      .find({ _id: { $in: userIds } })
      .project({ name: 1, email: 1, businessName: 1 })
      .toArray(),
    getDatabase().collection<OrderRecord>("orders")
      .find({ _id: { $in: orderIds } })
      .project({ status: 1, amount: 1, listing: 1 })
      .toArray(),
  ]);
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const ordersById = new Map(orders.map((order) => [String(order._id), order]));

  return records.map((review) => {
    const buyer = usersById.get(review.buyerId);
    const seller = usersById.get(review.sellerId);
    const order = ordersById.get(String(review.orderId));
    const removed = Boolean(review.removedAt);
    return {
      id: String(review._id),
      orderId: String(review.orderId),
      rating: review.rating,
      comment: removed && audience === "buyer" ? null : review.comment,
      createdAt: review.createdAt,
      removedAt: review.removedAt ?? null,
      ...(audience === "admin" && review.removalReason ? { removalReason: review.removalReason } : {}),
      reviewer: buyer
        ? {
            id: String(buyer._id),
            name: buyer.name ?? "Account unavailable",
            ...(audience === "admin" && buyer.email ? { email: buyer.email } : {}),
          }
        : null,
      seller: seller
        ? {
            id: String(seller._id),
            name: seller.name ?? "Account unavailable",
            businessName: seller.businessName ?? null,
          }
        : null,
      listing: {
        id: String(review.listingId),
        title: order?.listing?.title ?? "Listing unavailable",
      },
      order: {
        status: order?.status ?? "unavailable",
        amount: order?.amount ?? 0,
      },
    };
  });
}
