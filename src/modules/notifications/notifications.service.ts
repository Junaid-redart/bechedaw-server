import { ObjectId, type ClientSession, type Db } from "mongodb";

export const notificationEvents = [
  "order_placed",
  "order_confirmed",
  "order_shipped",
  "order_delivered",
  "order_cancelled",
  "listing_approved",
  "listing_rejected",
  "seller_application_approved",
  "seller_application_rejected",
  "payment_succeeded",
] as const;
export type NotificationEvent = (typeof notificationEvents)[number];
export type OrderNotificationEvent = Extract<NotificationEvent, `order_${string}`>;
export type NotificationAudience = "user" | "seller" | "admin";

export interface NotificationRecord {
  _id: ObjectId;
  resourceId: ObjectId;
  type: NotificationEvent;
  audience: NotificationAudience;
  title: string;
  message: string;
  createdAt: Date;
  readAt: Date | null;
}

export function notificationContent(
  event: NotificationEvent,
  subject: string,
): Pick<NotificationRecord, "type" | "title" | "message"> {
  const label = subject.trim() || "Marketplace order";
  const content: Record<NotificationEvent, { title: string; message: string }> = {
    order_placed: { title: "New order", message: `A buyer placed an order for ${label}.` },
    order_confirmed: { title: "Order confirmed", message: `The seller confirmed your order for ${label}.` },
    order_shipped: { title: "Order shipped", message: `Your order for ${label} has been shipped.` },
    order_delivered: { title: "Order delivered", message: `The buyer marked ${label} as delivered.` },
    order_cancelled: { title: "Order cancelled", message: `The order for ${label} was cancelled.` },
    listing_approved: { title: "Listing approved", message: `Your listing ${label} is approved and visible in the marketplace.` },
    listing_rejected: { title: "Listing needs changes", message: `Your listing ${label} was not approved. Review it and submit your changes.` },
    seller_application_approved: { title: "Seller application approved", message: `Your seller application for ${label} was approved.` },
    seller_application_rejected: { title: "Seller application update", message: `Your seller application for ${label} was not approved.` },
    payment_succeeded: { title: "Payment successful", message: `Your payment for ${label} was confirmed.` },
  };
  return { type: event, ...content[event] };
}

export async function insertNotification(
  database: Db,
  userId: string,
  resourceId: ObjectId,
  event: NotificationEvent,
  audience: NotificationAudience,
  subject: string,
  createdAt: Date,
  session?: ClientSession,
): Promise<void> {
  const content = notificationContent(event, subject);
  const result = await database.collection<{ _id: ObjectId; notifications?: NotificationRecord[] }>("users").updateOne(
    { _id: new ObjectId(userId) },
    {
      $push: {
        notifications: {
          $each: [{
            _id: new ObjectId(),
            resourceId,
            ...content,
            audience,
            createdAt,
            readAt: null,
          }],
          $slice: -50,
        },
      },
    },
    session ? { session } : undefined,
  );
  if (result.matchedCount !== 1) {
    throw new Error("The notification recipient account no longer exists.");
  }
}

export const insertOrderNotification = insertNotification;
