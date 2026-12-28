import type { ObjectId } from "mongodb";

export type ListingCondition = "new" | "like-new" | "used" | "refurbished";
export type ListingStatus = "pending" | "approved" | "rejected" | "sold" | "active";

export interface CategoryRecord {
  _id: ObjectId;
  name: string;
  description: string;
  image: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt?: Date;
}

export interface ListingRecord {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  categoryId: ObjectId;
  condition: ListingCondition;
  location: string;
  sellerId: string;
  status: ListingStatus;
  isFeatured: boolean;
  views: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date;
  activeOrderId?: ObjectId;
}

export interface ListingResponse {
  id: string;
  title: string;
  description: string;
  images: string[];
  price: number;
  condition: ListingCondition;
  location: string;
  status: ListingStatus;
  isFeatured: boolean;
  views: number;
  createdAt: Date;
  updatedAt: Date;
  category: { id: string; name: string; image: string | null } | null;
  seller: { id: string; name: string; businessName: string | null; image: string | null } | null;
}
