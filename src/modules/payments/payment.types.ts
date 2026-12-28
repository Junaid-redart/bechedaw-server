import type { ObjectId } from "mongodb";

export type PaymentRecordStatus = "pending" | "paid" | "failed" | "cancelled" | "refunded";

export interface PaymentRecord {
  _id: ObjectId;
  orderId: ObjectId;
  buyerId: string;
  sellerId: string;
  transactionId: string;
  stripeCheckoutSessionId?: string;
  stripePaymentIntentId?: string;
  amount: number;
  stripeAmount: number;
  currency: "bdt";
  method: "stripe";
  status: PaymentRecordStatus;
  gatewayResponse?: {
    eventId?: string;
    eventType?: string;
    checkoutSessionStatus?: string;
    refundId?: string;
    refundStatus?: string;
    paymentIntentFailureCode?: string;
  };
  checkoutUrl?: string;
  createdAt: Date;
  updatedAt: Date;
  paidAt?: Date;
  refundedAt?: Date;
}

export interface PaymentEventRecord {
  _id: ObjectId;
  eventId: string;
  eventType: string;
  receivedAt: Date;
  processedAt: Date;
}

export interface PaymentResponse {
  id: string;
  orderId: string;
  buyerId: string;
  sellerId: string;
  transactionId: string;
  amount: number;
  currency: "bdt";
  method: "stripe";
  status: PaymentRecordStatus;
  refundStatus?: string;
  lastFailureCode?: string;
  createdAt: Date;
  updatedAt: Date;
  paidAt?: Date;
  refundedAt?: Date;
  order: {
    id: string;
    listingTitle: string;
    status: string;
  } | null;
  buyer: { id: string; name: string } | null;
  seller: { id: string; name: string } | null;
}
