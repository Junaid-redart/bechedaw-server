import type { ObjectId } from "mongodb";
import type { ListingCondition } from "../marketplace/marketplace.types.js";

export type OrderStatus = "pending" | "confirmed" | "shipped" | "delivered" | "cancelled" | "refunded";
export type PaymentStatus = "unpaid" | "pending" | "paid" | "failed" | "cancelled" | "refunded";

export interface OrderRecord {
  _id: ObjectId;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  activePaymentId?: ObjectId;
  amount: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  shippingAddress: string;
  listing: {
    title: string;
    images: string[];
    condition: ListingCondition;
    location: string;
    categoryName: string | null;
  };
  statusHistory?: Array<{ status: OrderStatus; at: Date; actorId: string }>;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderParticipant {
  id: string;
  name: string;
  image: string | null;
  businessName: string | null;
  phone: string | null;
}

export interface OrderResponse extends Omit<OrderRecord, "_id" | "listingId" | "activePaymentId"> {
  id: string;
  listingId: string;
  buyer: OrderParticipant | null;
  seller: OrderParticipant | null;
  reviewSubmitted?: boolean;
}
