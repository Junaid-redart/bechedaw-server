import { ObjectId } from "mongodb";
import { getDatabase, getMongoClient } from "../../config/database.js";
import { insertOrderNotification, type OrderNotificationEvent } from "../notifications/notifications.service.js";
import type { ListingRecord } from "../marketplace/marketplace.types.js";
import { nextOrderStatus, type OrderAction, type OrderActor } from "./order-workflow.js";
import type { OrderRecord } from "./order.types.js";

export class OrderServiceError extends Error {
  constructor(
    readonly code: "LISTING_NOT_FOUND" | "LISTING_UNAVAILABLE" | "SELLER_UNAVAILABLE" | "SELF_PURCHASE" | "ORDER_NOT_FOUND" | "ORDER_TRANSITION_INVALID",
    message: string,
    readonly statusCode: 403 | 404 | 409,
  ) {
    super(message);
    this.name = "OrderServiceError";
  }
}

export function sellerAccountCanSell(
  seller: { role?: unknown; sellerStatus?: unknown; isBanned?: unknown } | null,
): boolean {
  return seller?.role === "seller" && seller.sellerStatus === "approved" && seller.isBanned === false;
}

let orderIndexesPromise: Promise<void> | undefined;

export function ensureOrderIndexes(): Promise<void> {
  if (!orderIndexesPromise) {
    const orders = getDatabase().collection("orders");
    orderIndexesPromise = Promise.all([
      orders.createIndex({ buyerId: 1, createdAt: -1 }, { name: "order_buyer_created" }),
      orders.createIndex({ sellerId: 1, createdAt: -1 }, { name: "order_seller_created" }),
      orders.createIndex({ listingId: 1, createdAt: -1 }, { name: "order_listing_created" }),
    ])
      .then(() => undefined)
      .catch((error: unknown) => {
        orderIndexesPromise = undefined;
        throw error;
      });
  }
  return orderIndexesPromise;
}

export async function placeOrder(
  buyerId: string,
  listingId: ObjectId,
  shippingAddress: string,
): Promise<OrderRecord> {
  const database = getDatabase();
  const session = getMongoClient().startSession();
  const orderId = new ObjectId();
  let createdOrder: OrderRecord | null = null;

  try {
    await session.withTransaction(async () => {
      const listing = await database.collection<ListingRecord>("listings").findOneAndUpdate(
        {
          _id: listingId,
          status: "approved",
          deletedAt: { $exists: false },
          sellerId: { $ne: buyerId },
        },
        {
          $set: { status: "sold", activeOrderId: orderId, updatedAt: new Date() },
        },
        { returnDocument: "before", session },
      );

      if (!listing) {
        const current = await database.collection<ListingRecord>("listings").findOne(
          { _id: listingId, deletedAt: { $exists: false } },
          { projection: { sellerId: 1, status: 1 }, session },
        );
        if (!current) {
          throw new OrderServiceError("LISTING_NOT_FOUND", "This listing is no longer available.", 404);
        }
        if (current.sellerId === buyerId) {
          throw new OrderServiceError("SELF_PURCHASE", "You cannot order your own listing.", 403);
        }
        throw new OrderServiceError("LISTING_UNAVAILABLE", "This listing is no longer available to order.", 409);
      }

      const seller = await database.collection<{
        _id: ObjectId;
        role?: unknown;
        sellerStatus?: unknown;
        isBanned?: unknown;
      }>("users").findOne(
        { _id: new ObjectId(listing.sellerId) },
        { session, projection: { role: 1, sellerStatus: 1, isBanned: 1 } },
      );
      if (!sellerAccountCanSell(seller)) {
        throw new OrderServiceError("SELLER_UNAVAILABLE", "This seller is not currently available for new orders.", 409);
      }

      const category = await database.collection<{ name: string }>("categories").findOne(
        { _id: listing.categoryId },
        { projection: { name: 1 }, session },
      );
      const now = new Date();
      createdOrder = {
        _id: orderId,
        buyerId,
        sellerId: listing.sellerId,
        listingId,
        amount: listing.price,
        status: "pending",
        paymentStatus: "unpaid",
        shippingAddress,
        listing: {
          title: listing.title,
          images: listing.images,
          condition: listing.condition,
          location: listing.location,
          categoryName: category?.name ?? null,
        },
        statusHistory: [{ status: "pending", at: now, actorId: buyerId }],
        createdAt: now,
        updatedAt: now,
      };
      await database.collection<OrderRecord>("orders").insertOne(createdOrder, { session });
      await insertOrderNotification(database, listing.sellerId, orderId, "order_placed", "seller", listing.title, now, session);
      await insertOrderNotification(database, buyerId, orderId, "order_placed", "user", listing.title, now, session);
    });
  } finally {
    await session.endSession();
  }

  if (!createdOrder) {
    throw new Error("The order placement transaction completed without returning an order.");
  }
  return createdOrder;
}

export async function cancelPendingOrder(orderId: ObjectId, buyerId: string): Promise<OrderRecord> {
  const database = getDatabase();
  const session = getMongoClient().startSession();
  let updatedOrder: OrderRecord | null = null;

  try {
    await session.withTransaction(async () => {
      const orders = database.collection<OrderRecord>("orders");
      const current = await orders.findOne(
        { _id: orderId, buyerId },
        { session },
      );
      if (!current) {
        throw new OrderServiceError("ORDER_NOT_FOUND", "The order was not found.", 404);
      }
      if (
        nextOrderStatus(current.status, "cancel", "buyer") !== "cancelled" ||
        !["unpaid", "failed", "cancelled"].includes(current.paymentStatus)
      ) {
        throw new OrderServiceError(
          "ORDER_TRANSITION_INVALID",
          "Only an order without an active or completed payment can be cancelled.",
          409,
        );
      }

      const now = new Date();
      updatedOrder = await orders.findOneAndUpdate(
        {
          _id: orderId,
          buyerId,
          status: "pending",
          paymentStatus: { $in: ["unpaid", "failed", "cancelled"] },
        },
        {
          $set: { status: "cancelled", updatedAt: now },
          $unset: { activePaymentId: "" },
          $push: { statusHistory: { status: "cancelled", at: now, actorId: buyerId } },
        },
        { returnDocument: "after", session },
      );
      if (!updatedOrder) {
        throw new OrderServiceError("ORDER_TRANSITION_INVALID", "The order changed; refresh and try again.", 409);
      }

      await database.collection<ListingRecord>("listings").updateOne(
        {
          _id: current.listingId,
          status: "sold",
          activeOrderId: current._id,
          deletedAt: { $exists: false },
        },
        {
          $set: { status: "approved", updatedAt: now },
          $unset: { activeOrderId: "" },
        },
        { session },
      );
      await insertOrderNotification(database, buyerId, current._id, "order_cancelled", "user", current.listing.title, now, session);
      await insertOrderNotification(database, current.sellerId, current._id, "order_cancelled", "seller", current.listing.title, now, session);
    });
  } finally {
    await session.endSession();
  }

  if (!updatedOrder) {
    throw new Error("The order cancellation transaction completed without returning an order.");
  }
  return updatedOrder;
}

export async function transitionOrderStatus(
  orderId: ObjectId,
  actorId: string,
  action: OrderAction,
  actor: OrderActor,
): Promise<OrderRecord> {
  const database = getDatabase();
  const collection = database.collection<OrderRecord>("orders");
  const scope = actor === "seller" ? { sellerId: actorId } : { buyerId: actorId };
  const session = getMongoClient().startSession();
  let updatedOrder: OrderRecord | null = null;
  try {
    await session.withTransaction(async () => {
      const current = await collection.findOne({ _id: orderId, ...scope }, { session });
      if (!current) {
        throw new OrderServiceError("ORDER_NOT_FOUND", "The order was not found.", 404);
      }

      const status = nextOrderStatus(current.status, action, actor);
      if (!status) {
        throw new OrderServiceError("ORDER_TRANSITION_INVALID", "This order cannot move to that status.", 409);
      }
      if (current.paymentStatus !== "paid") {
        throw new OrderServiceError(
          "ORDER_TRANSITION_INVALID",
          "A verified payment is required before this order can be fulfilled.",
          409,
        );
      }
      const now = new Date();
      updatedOrder = await collection.findOneAndUpdate(
        { _id: orderId, ...scope, status: current.status },
        {
          $set: { status, updatedAt: now },
          $push: { statusHistory: { status, at: now, actorId } },
        },
        { returnDocument: "after", session },
      );
      if (!updatedOrder) {
        throw new OrderServiceError(
          "ORDER_TRANSITION_INVALID",
          "The order changed while you were updating it. Refresh and try again.",
          409,
        );
      }
      const notification: Partial<Record<OrderAction, { event: OrderNotificationEvent; recipientId: string; audience: "user" | "seller" }>> = {
        confirm: { event: "order_confirmed", recipientId: current.buyerId, audience: "user" },
        ship: { event: "order_shipped", recipientId: current.buyerId, audience: "user" },
        deliver: { event: "order_delivered", recipientId: current.sellerId, audience: "seller" },
      };
      const event = notification[action];
      if (event) {
        await insertOrderNotification(database, event.recipientId, current._id, event.event, event.audience, current.listing.title, now, session);
      }
    });
  } finally {
    await session.endSession();
  }
  if (!updatedOrder) {
    throw new Error("The order transition transaction completed without returning an order.");
  }
  return updatedOrder;
}
