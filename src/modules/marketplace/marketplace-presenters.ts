import { ObjectId } from "mongodb";
import { getDatabase } from "../../config/database.js";
import type { CategoryRecord, ListingRecord, ListingResponse } from "./marketplace.types.js";

type SellerRecord = {
  _id: ObjectId;
  name?: string;
  businessName?: string;
  image?: string | null;
};

export async function addListingDetails(records: ListingRecord[]): Promise<ListingResponse[]> {
  if (records.length === 0) {
    return [];
  }

  const database = getDatabase();
  const categoryIds = [...new Map(records.map((record) => [String(record.categoryId), record.categoryId])).values()];
  const sellerIds = [...new Set(records.map((record) => record.sellerId))]
    .filter((id) => /^[\da-f]{24}$/i.test(id))
    .map((id) => new ObjectId(id));

  const [categories, sellers] = await Promise.all([
    database.collection<CategoryRecord>("categories")
      .find({ _id: { $in: categoryIds } }, { projection: { name: 1, image: 1 } })
      .toArray(),
    database.collection<SellerRecord>("users")
      .find(
        { _id: { $in: sellerIds } },
        { projection: { name: 1, businessName: 1, image: 1 } },
      )
      .toArray(),
  ]);
  const categoryById = new Map(categories.map((category) => [String(category._id), category]));
  const sellerById = new Map(sellers.map((seller) => [String(seller._id), seller]));

  return records.map((record) => {
    const category = categoryById.get(String(record.categoryId));
    const seller = sellerById.get(record.sellerId);
    return {
      id: String(record._id),
      title: record.title,
      description: record.description,
      images: record.images,
      price: record.price,
      condition: record.condition,
      location: record.location,
      status: record.status,
      isFeatured: record.isFeatured,
      views: record.views,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      category: category
        ? { id: String(category._id), name: category.name, image: category.image }
        : null,
      seller: seller
        ? {
            id: String(seller._id),
            name: seller.name ?? "Community seller",
            businessName: seller.businessName ?? null,
            image: seller.image ?? null,
          }
        : null,
    };
  });
}
