import { ObjectId, type Db } from "mongodb";
import { getDatabase } from "../../config/database.js";
import type { OrderRecord } from "../orders/order.types.js";
import type { PaymentRecord, PaymentResponse } from "./payment.types.js";

type UserSummary = { _id: ObjectId; name?: string };

export async function presentPayments(
  records: PaymentRecord[],
  database: Db = getDatabase(),
): Promise<PaymentResponse[]> {
  if (records.length === 0) {
    return [];
  }
  const orderIds = [...new Map(records.map((record) => [record.orderId.toHexString(), record.orderId])).values()];
  const userIds = [...new Set(records.flatMap((record) => [record.buyerId, record.sellerId]))]
    .filter((id) => /^[\da-f]{24}$/i.test(id))
    .map((id) => new ObjectId(id));
  const [orders, users] = await Promise.all([
    database.collection<OrderRecord>("orders")
      .find({ _id: { $in: orderIds } }, { projection: { status: 1, listing: 1 } })
      .toArray(),
    database.collection<UserSummary>("users")
      .find({ _id: { $in: userIds } }, { projection: { name: 1 } })
      .toArray(),
  ]);
  const ordersById = new Map(orders.map((order) => [order._id.toHexString(), order]));
  const usersById = new Map(users.map((user) => [user._id.toHexString(), user]));

  return records.map((record) => {
    const order = ordersById.get(record.orderId.toHexString());
    const buyer = usersById.get(record.buyerId);
    const seller = usersById.get(record.sellerId);
    return {
      id: record._id.toHexString(),
      orderId: record.orderId.toHexString(),
      buyerId: record.buyerId,
      sellerId: record.sellerId,
      transactionId: record.transactionId,
      amount: record.amount,
      currency: record.currency,
      method: record.method,
      status: record.status,
      ...(record.gatewayResponse?.refundStatus ? { refundStatus: record.gatewayResponse.refundStatus } : {}),
      ...(record.gatewayResponse?.paymentIntentFailureCode
        ? { lastFailureCode: record.gatewayResponse.paymentIntentFailureCode }
        : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      ...(record.paidAt ? { paidAt: record.paidAt } : {}),
      ...(record.refundedAt ? { refundedAt: record.refundedAt } : {}),
      order: order
        ? { id: order._id.toHexString(), listingTitle: order.listing.title, status: order.status }
        : null,
      buyer: buyer ? { id: record.buyerId, name: buyer.name ?? "Community buyer" } : null,
      seller: seller ? { id: record.sellerId, name: seller.name ?? "Community seller" } : null,
    };
  });
}
