import { MongoServerError, ObjectId } from "mongodb";
import { Router } from "express";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { ensureMarketplaceIndexes } from "../marketplace/marketplace.indexes.js";
import type { CategoryRecord } from "../marketplace/marketplace.types.js";
import { requireAuthentication, requireRoles } from "../auth/auth.middleware.js";

export const categoriesRouter = Router();

const imageUrl = z.string().trim().max(500).refine((value) => {
  if (!value) {
    return true;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}, "Enter a valid HTTP or HTTPS image URL.");

const categoryFields = {
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().min(3).max(500),
  image: imageUrl.optional(),
};

export const createCategorySchema = z.object({
  ...categoryFields,
  isActive: z.boolean().optional().default(true),
}).strict();
export const updateCategorySchema = z.object({
  ...categoryFields,
  isActive: z.boolean().optional(),
}).partial().strict().refine((value) => Object.keys(value).length > 0, "Provide at least one category field to update.");

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

export function categoryHasListings(listingCount: number): boolean {
  return listingCount > 0;
}

function categoryView(category: CategoryRecord) {
  return {
    id: String(category._id),
    name: category.name,
    description: category.description,
    image: category.image,
    isActive: category.isActive,
    createdAt: category.createdAt,
  };
}

function reportValidationError(response: import("express").Response, error: z.ZodError) {
  response.status(400).json({
    error: "VALIDATION_ERROR",
    message: "Check the category fields and try again.",
    issues: error.issues.map(({ path, message }) => ({ path, message })),
  });
}

function handleDuplicateName(error: unknown, response: import("express").Response): boolean {
  if (error instanceof MongoServerError && error.code === 11000) {
    response.status(409).json({
      error: "CATEGORY_NAME_EXISTS",
      message: "A category with this name already exists.",
    });
    return true;
  }
  return false;
}

categoriesRouter.get("/", async (_request, response, next) => {
  try {
    await ensureMarketplaceIndexes();
    const categories = await getDatabase()
      .collection<CategoryRecord>("categories")
      .find({ isActive: true })
      .collation({ locale: "en", strength: 2 })
      .sort({ name: 1 })
      .toArray();
    response.json({ categories: categories.map(categoryView) });
  } catch (error) {
    next(error);
  }
});

categoriesRouter.get("/admin", requireAuthentication, requireRoles("admin"), async (_request, response, next) => {
  try {
    await ensureMarketplaceIndexes();
    const categories = await getDatabase()
      .collection<CategoryRecord>("categories")
      .find({})
      .collation({ locale: "en", strength: 2 })
      .sort({ name: 1 })
      .toArray();
    response.json({ categories: categories.map(categoryView) });
  } catch (error) {
    next(error);
  }
});

categoriesRouter.post("/", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const parsed = createCategorySchema.safeParse(request.body);
  if (!parsed.success) {
    reportValidationError(response, parsed.error);
    return;
  }

  try {
    await ensureMarketplaceIndexes();
    const now = new Date();
    const category: CategoryRecord = {
      _id: new ObjectId(),
      name: parsed.data.name,
      description: parsed.data.description,
      image: parsed.data.image || null,
      isActive: parsed.data.isActive,
      createdAt: now,
    };
    await getDatabase().collection<CategoryRecord>("categories").insertOne(category);
    response.status(201).json({
      category: categoryView(category),
    });
  } catch (error) {
    if (handleDuplicateName(error, response)) {
      return;
    }
    next(error);
  }
});

categoriesRouter.patch("/:categoryId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { categoryId } = request.params;
  if (!isValidId(categoryId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The category ID is invalid." });
    return;
  }
  const parsed = updateCategorySchema.safeParse(request.body);
  if (!parsed.success) {
    reportValidationError(response, parsed.error);
    return;
  }

  const updates = {
    ...parsed.data,
    ...(parsed.data.image !== undefined ? { image: parsed.data.image || null } : {}),
  };
  try {
    await ensureMarketplaceIndexes();
    const updated = await getDatabase().collection<CategoryRecord>("categories").findOneAndUpdate(
      { _id: new ObjectId(categoryId) },
      { $set: updates },
      { returnDocument: "after", collation: { locale: "en", strength: 2 } },
    );
    if (!updated) {
      response.status(404).json({ error: "CATEGORY_NOT_FOUND", message: "The category was not found." });
      return;
    }
    response.json({ category: categoryView(updated) });
  } catch (error) {
    if (handleDuplicateName(error, response)) {
      return;
    }
    next(error);
  }
});

categoriesRouter.delete("/:categoryId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { categoryId } = request.params;
  if (!isValidId(categoryId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The category ID is invalid." });
    return;
  }

  try {
    await ensureMarketplaceIndexes();
    const database = getDatabase();
    const id = new ObjectId(categoryId);
    const category = await database.collection<CategoryRecord>("categories").findOne({ _id: id });
    if (!category) {
      response.status(404).json({ error: "CATEGORY_NOT_FOUND", message: "The category was not found." });
      return;
    }
    const listingCount = await database.collection("listings").countDocuments({ categoryId: id });
    if (categoryHasListings(listingCount)) {
      response.status(409).json({
        error: "CATEGORY_IN_USE",
        message: "This category has listings and cannot be deleted. Deactivate it instead.",
      });
      return;
    }
    await database.collection<CategoryRecord>("categories").deleteOne({ _id: id });
    response.status(204).end();
  } catch (error) {
    next(error);
  }
});
