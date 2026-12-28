import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication, requireBuyerAccess } from "../auth/auth.middleware.js";
import { addListingDetails } from "../marketplace/marketplace-presenters.js";
import type { ListingRecord } from "../marketplace/marketplace.types.js";

export const wishlistRouter = Router();

type WishlistUserRecord = {
  _id: ObjectId;
  wishlist?: ObjectId[];
};

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

function wishlistIds(value: unknown): ObjectId[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const unique = new Map<string, ObjectId>();
  for (const item of value) {
    if (item instanceof ObjectId) {
      unique.set(String(item), item);
    } else if (typeof item === "string" && isValidId(item)) {
      unique.set(item.toLowerCase(), new ObjectId(item));
    }
  }
  return [...unique.values()];
}

wishlistRouter.get("/", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    const database = getDatabase();
    const account = await database.collection<WishlistUserRecord>("users").findOne(
      { _id: new ObjectId(user.id) },
      { projection: { wishlist: 1 } },
    );
    const ids = wishlistIds(account?.wishlist);
    const records = ids.length
      ? await database.collection<ListingRecord>("listings")
          .find({
            _id: { $in: ids },
            status: { $in: ["approved", "sold"] },
            deletedAt: { $exists: false },
          })
          .toArray()
      : [];
    const recordsById = new Map(records.map((record) => [String(record._id), record]));
    const ordered = ids.flatMap((id) => {
      const record = recordsById.get(String(id));
      return record ? [record] : [];
    });
    const activeIds = new Set(ordered.map((record) => String(record._id)));
    response.json({
      items: await addListingDetails(ordered),
      unavailableListingIds: ids.map(String).filter((id) => !activeIds.has(id)),
      count: ids.length,
    });
  } catch (error) {
    next(error);
  }
});

wishlistRouter.post("/:listingId", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const { listingId } = request.params;
  const user = request.authUser;
  if (!isValidId(listingId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    const database = getDatabase();
    const id = new ObjectId(listingId);
    const listing = await database.collection<ListingRecord>("listings").findOne({
      _id: id,
      status: "approved",
      deletedAt: { $exists: false },
    });
    if (!listing) {
      response.status(404).json({ error: "LISTING_NOT_AVAILABLE", message: "Only available approved listings can be saved." });
      return;
    }

    const users = database.collection<WishlistUserRecord>("users");
    const result = await users.updateOne(
      { _id: new ObjectId(user.id) },
      { $addToSet: { wishlist: id } },
    );
    if (result.matchedCount !== 1) {
      response.status(404).json({ error: "ACCOUNT_NOT_FOUND", message: "The account was not found." });
      return;
    }
    const account = await users.findOne(
      { _id: new ObjectId(user.id) },
      { projection: { wishlist: 1 } },
    );
    response.json({
      added: result.modifiedCount === 1,
      count: wishlistIds(account?.wishlist).length,
    });
  } catch (error) {
    next(error);
  }
});

wishlistRouter.delete("/:listingId", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const { listingId } = request.params;
  const user = request.authUser;
  if (!isValidId(listingId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The listing ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    const result = await getDatabase().collection<WishlistUserRecord>("users").updateOne(
      { _id: new ObjectId(user.id) },
      { $pull: { wishlist: new ObjectId(listingId) } },
    );
    if (result.matchedCount !== 1) {
      response.status(404).json({ error: "ACCOUNT_NOT_FOUND", message: "The account was not found." });
      return;
    }
    response.status(204).end();
  } catch (error) {
    next(error);
  }
});
