import type { ObjectId } from "mongodb";

export interface ReviewRecord {
  _id: ObjectId;
  orderId: ObjectId;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  rating: number;
  comment: string;
  createdAt: Date;
  removedAt?: Date;
  removedBy?: string;
  removalReason?: string;
}

export interface ReviewResponse {
  id: string;
  orderId: string;
  rating: number;
  comment: string | null;
  createdAt: Date;
  removedAt: Date | null;
  removalReason?: string;
  reviewer: { id: string; name: string; email?: string } | null;
  seller: { id: string; name: string; businessName: string | null } | null;
  listing: { id: string; title: string };
  order: { status: string; amount: number };
}
