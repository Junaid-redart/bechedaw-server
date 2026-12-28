import { ObjectId } from "mongodb";
import { getDatabase } from "../../config/database.js";
import type { OrderRecord, OrderResponse } from "./order.types.js";

type UserSummaryRecord = {
  _id: ObjectId;
  name?: string;
  image?: string | null;
  businessName?: string;
  phone?: string;
};

export async function presentOrders(
  records: OrderRecord[],
  includeBuyerContact = false,
): Promise<OrderResponse[]> {
  if (records.length === 0) {
    return [];
  }
  const ids = [...new Set(records.flatMap((record) => [record.buyerId, record.sellerId]))]
    .filter((id) => /^[\da-f]{24}$/i.test(id))
    .map((id) => new ObjectId(id));
  const users = await getDatabase().collection<UserSummaryRecord>("users")
    .find(
      { _id: { $in: ids } },
      { projection: { name: 1, image: 1, businessName: 1, ...(includeBuyerContact ? { phone: 1 } : {}) } },
    )
    .toArray();
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const participant = (id: string, phone: string | null) => {
    const user = usersById.get(id);
    return user
      ? {
          id,
          name: user.name ?? "Community member",
          image: user.image ?? null,
          businessName: user.businessName ?? null,
          phone,
        }
      : null;
  };

  return records.map((record) => ({
    id: String(record._id),
    buyerId: record.buyerId,
    sellerId: record.sellerId,
    listingId: String(record.listingId),
    amount: record.amount,
    status: record.status,
    paymentStatus: record.paymentStatus,
    shippingAddress: record.shippingAddress,
    listing: record.listing,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    buyer: participant(
      record.buyerId,
      includeBuyerContact ? usersById.get(record.buyerId)?.phone ?? null : null,
    ),
    seller: participant(record.sellerId, null),
  }));
}
