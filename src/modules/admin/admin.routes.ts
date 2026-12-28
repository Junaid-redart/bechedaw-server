import { ObjectId, type Filter } from "mongodb";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication, requireRoles } from "../auth/auth.middleware.js";
import type { OrderRecord } from "../orders/order.types.js";
import { presentOrders } from "../orders/order-presenters.js";
import type { PaymentRecord } from "../payments/payment.types.js";
import { presentPayments } from "../payments/payment-presenters.js";
import { ensureAdminIndexes } from "./admin.indexes.js";
import { canChangeAccountStatus, canPromoteToSeller, escapeAdminSearch } from "./admin.workflow.js";
import { parseAdminOrderQuery } from "./admin-order-query.js";
import { readSellerDocumentForAdmin, sellerDocumentReviewAllowed } from "../auth/seller-document-storage.js";

export const adminRouter = Router();

interface UserRecord {
  _id: ObjectId;
  name: string;
  email: string;
  role: "admin" | "user" | "seller";
  sellerStatus: "none" | "pending" | "approved" | "rejected";
  isBanned: boolean;
  image?: string | null;
  phone?: string;
  address?: string;
  businessName?: string;
  businessDescription?: string;
  createdAt?: Date;
}

interface SellerApplication {
  _id?: ObjectId;
  userId: string;
  status: "pending" | "approved" | "rejected";
  businessName: string;
  businessDescription: string;
  createdAt: Date;
  reviewedAt?: Date | null;
  documentFileId?: ObjectId;
  documentContentType?: string;
}

const pageValue = z.string()
  .regex(/^\d+$/, "Page must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(1_000_000));
const limitValue = z.string()
  .regex(/^\d+$/, "Page size must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(48));
const listQuerySchema = z.object({
  q: z.string().trim().max(120).optional().transform((value) => value ?? ""),
  page: pageValue.optional().transform((value) => value ?? 1),
  limit: limitValue.optional().transform((value) => value ?? 12),
}).strict();
const sellerListQuerySchema = listQuerySchema.extend({
  status: z.enum(["pending", "approved", "rejected"]).optional().default("pending"),
}).strict();
const banSchema = z.object({ isBanned: z.boolean() }).strict();
const promoteSchema = z.object({ role: z.literal("seller") }).strict();

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

function validationError(response: Response, error: z.ZodError, message: string): void {
  response.status(400).json({
    error: "VALIDATION_ERROR",
    message,
    issues: error.issues.map(({ path, message: issueMessage }) => ({ path, message: issueMessage })),
  });
}

function parseQuery<T extends z.ZodType>(schema: T, request: Request, response: Response, message: string) {
  const parsed = schema.safeParse(request.query);
  if (!parsed.success) {
    validationError(response, parsed.error, message);
    return null;
  }
  return parsed.data as z.output<T>;
}

function pageResult<T>(items: T[], page: number, limit: number, total: number) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(page, totalPages);
  return {
    items,
    pagination: {
      page: currentPage,
      limit,
      total,
      totalPages,
      hasPreviousPage: currentPage > 1,
      hasNextPage: currentPage < totalPages,
    },
  };
}

function userFilter(search: string): Filter<UserRecord> {
  if (!search) {
    return {};
  }
  const expression = new RegExp(escapeAdminSearch(search), "i");
  return { $or: [{ name: expression }, { email: expression }] };
}

adminRouter.get("/orders", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const parsed = parseAdminOrderQuery(request.query);
  if (!parsed.success) {
    validationError(response, parsed.error, "Check the order search, filters, and pagination values.");
    return;
  }

  try {
    const orders = getDatabase().collection<OrderRecord>("orders");
    const filter = parsed.data.filter;
    if (parsed.data.search) {
      const expression = new RegExp(escapeAdminSearch(parsed.data.search), "i");
      const matchedUsers = await getDatabase().collection<UserRecord>("users")
        .find({ $or: [{ name: expression }, { email: expression }] }, { projection: { _id: 1 } })
        .limit(100)
        .toArray();
      if (matchedUsers.length) {
        filter.$or?.push(
          { buyerId: { $in: matchedUsers.map((user) => String(user._id)) } },
          { sellerId: { $in: matchedUsers.map((user) => String(user._id)) } },
        );
      }
    }
    const total = await orders.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / parsed.data.limit));
    const page = Math.min(parsed.data.page, totalPages);
    const records = await orders.find(filter, {
      projection: {
        buyerId: 1,
        sellerId: 1,
        listingId: 1,
        amount: 1,
        status: 1,
        paymentStatus: 1,
        listing: 1,
        createdAt: 1,
      },
    })
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * parsed.data.limit)
      .limit(parsed.data.limit)
      .toArray();

    response.json(pageResult(records.map((order) => ({
      id: String(order._id),
      buyerId: order.buyerId,
      sellerId: order.sellerId,
      listingId: String(order.listingId),
      listingTitle: order.listing.title,
      amount: order.amount,
      status: order.status,
      paymentStatus: order.paymentStatus,
      createdAt: order.createdAt,
    })), page, parsed.data.limit, total));
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/orders/:orderId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { orderId } = request.params;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  try {
    const database = getDatabase();
    const order = await database.collection<OrderRecord>("orders").findOne({ _id: new ObjectId(orderId) });
    if (!order) {
      response.status(404).json({ error: "ORDER_NOT_FOUND", message: "The order was not found." });
      return;
    }
    const payments = await database.collection<PaymentRecord>("payments")
      .find({ orderId: order._id })
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .toArray();
    const [presentedOrder] = await presentOrders([order], true);
    response.json({
      order: { ...presentedOrder, statusHistory: order.statusHistory ?? [] },
      payments: await presentPayments(payments, database),
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/sellers/:userId/document", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const reviewer = request.authUser;
  const { userId } = request.params;
  if (!reviewer || !sellerDocumentReviewAllowed(reviewer.role)) {
    response.status(403).json({ error: "FORBIDDEN", message: "Only administrators can review identity documents." });
    return;
  }
  if (!isValidId(userId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The seller account ID is invalid." });
    return;
  }

  try {
    const application = await getDatabase().collection<SellerApplication>("sellerApplications").findOne(
      { userId },
      { projection: { documentFileId: 1, status: 1 } },
    );
    if (!application || !(application.documentFileId instanceof ObjectId)) {
      response.status(404).json({ error: "SELLER_DOCUMENT_NOT_FOUND", message: "No uploaded identity document is available for this application." });
      return;
    }
    const document = await readSellerDocumentForAdmin(userId, application.documentFileId);
    if (!document) {
      response.status(404).json({ error: "SELLER_DOCUMENT_NOT_FOUND", message: "The identity document is unavailable." });
      return;
    }
    const extension = document.contentType === "application/pdf" ? "pdf" : document.contentType === "image/png" ? "png" : "jpg";
    response.set({
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="seller-identity-document.${extension}"`,
      "Content-Length": String(document.bytes.length),
      "Content-Type": document.contentType,
      "X-Content-Type-Options": "nosniff",
    });
    response.status(200).end(document.bytes);
  } catch (error) {
    next(error);
  }
});

async function orderCountsForUsers(userIds: string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) {
    return new Map();
  }
  const counts = await getDatabase().collection<OrderRecord>("orders").aggregate<{
    _id: string;
    count: number;
  }>([
    { $match: { $or: [{ buyerId: { $in: userIds } }, { sellerId: { $in: userIds } }] } },
    { $project: { participants: { $setUnion: [["$buyerId"], ["$sellerId"]] } } },
    { $unwind: "$participants" },
    { $match: { participants: { $in: userIds } } },
    { $group: { _id: "$participants", count: { $sum: 1 } } },
  ]).toArray();
  return new Map(counts.map(({ _id, count }) => [_id, count]));
}

adminRouter.get("/users", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const query = parseQuery(listQuerySchema, request, response, "Check the user search and pagination values.");
  if (!query) {
    return;
  }
  try {
    await ensureAdminIndexes();
    const users = getDatabase().collection<UserRecord>("users");
    const filter = userFilter(query.q);
    const total = await users.countDocuments(filter);
    const totalPages = Math.max(1, Math.ceil(total / query.limit));
    const page = Math.min(query.page, totalPages);
    const records = await users.find(filter, {
      projection: {
        name: 1,
        email: 1,
        role: 1,
        sellerStatus: 1,
        isBanned: 1,
        image: 1,
        businessName: 1,
        createdAt: 1,
      },
    })
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * query.limit)
      .limit(query.limit)
      .toArray();
    const userIds = records.map((user) => String(user._id));
    const [orderCounts, applications] = await Promise.all([
      orderCountsForUsers(userIds),
      getDatabase().collection<SellerApplication>("sellerApplications")
        .find({ userId: { $in: userIds } })
        .project({ userId: 1, status: 1 })
        .toArray(),
    ]);
    const applicationsByUser = new Map(applications.map((application) => [application.userId, application.status]));
    response.json(pageResult(records.map((user) => ({
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      sellerStatus: user.sellerStatus,
      sellerApplicationStatus: applicationsByUser.get(String(user._id)) ?? null,
      isBanned: user.isBanned,
      image: user.image ?? null,
      businessName: user.businessName ?? null,
      orderCount: orderCounts.get(String(user._id)) ?? 0,
      createdAt: user.createdAt ?? null,
    })), page, query.limit, total));
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/users/:userId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { userId } = request.params;
  if (!isValidId(userId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The user ID is invalid." });
    return;
  }
  try {
    await ensureAdminIndexes();
    const user = await getDatabase().collection<UserRecord>("users").findOne(
      { _id: new ObjectId(userId) },
      {
        projection: {
          name: 1,
          email: 1,
          role: 1,
          sellerStatus: 1,
          isBanned: 1,
          image: 1,
          phone: 1,
          address: 1,
          businessName: 1,
          businessDescription: 1,
          createdAt: 1,
        },
      },
    );
    if (!user) {
      response.status(404).json({ error: "USER_NOT_FOUND", message: "The user was not found." });
      return;
    }
    const orders = getDatabase().collection<OrderRecord>("orders");
    const [orderCount, recentOrders, sellerApplication] = await Promise.all([
      orders.countDocuments({ $or: [{ buyerId: userId }, { sellerId: userId }] }),
      orders.find({ $or: [{ buyerId: userId }, { sellerId: userId }] })
        .project({ status: 1, paymentStatus: 1, amount: 1, listing: 1, createdAt: 1 })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
      getDatabase().collection<SellerApplication>("sellerApplications").findOne(
        { userId },
        { projection: { status: 1 } },
      ),
    ]);
    response.json({
      user: {
        id: userId,
        name: user.name,
        email: user.email,
        role: user.role,
        sellerStatus: user.sellerStatus,
        sellerApplicationStatus: sellerApplication?.status ?? null,
        isBanned: user.isBanned,
        image: user.image ?? null,
        phone: user.phone ?? null,
        address: user.address ?? null,
        businessName: user.businessName ?? null,
        businessDescription: user.businessDescription ?? null,
        createdAt: user.createdAt ?? null,
        orderCount,
        recentOrders: recentOrders.map((order) => ({
          id: String(order._id),
          title: order.listing.title,
          status: order.status,
          paymentStatus: order.paymentStatus,
          amount: order.amount,
          createdAt: order.createdAt,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch("/users/:userId/ban", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { userId } = request.params;
  const admin = request.authUser;
  if (!isValidId(userId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The user ID is invalid." });
    return;
  }
  if (!admin) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid admin session is required." });
    return;
  }
  const parsed = banSchema.safeParse(request.body);
  if (!parsed.success) {
    validationError(response, parsed.error, "Choose whether this account should be banned.");
    return;
  }
  if (userId === admin.id) {
    response.status(409).json({ error: "SELF_BAN_BLOCKED", message: "You cannot ban your own administrator account." });
    return;
  }

  try {
    const users = getDatabase().collection<UserRecord>("users");
    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) {
      response.status(404).json({ error: "USER_NOT_FOUND", message: "The user was not found." });
      return;
    }
    if (!canChangeAccountStatus(admin.id, userId, user.role)) {
      response.status(403).json({ error: "ADMIN_ACCOUNT_PROTECTED", message: "Administrator accounts cannot be changed here." });
      return;
    }
    if (user.isBanned === parsed.data.isBanned) {
      response.json({ user: { id: userId, isBanned: user.isBanned } });
      return;
    }
    const result = await users.updateOne(
      { _id: user._id, role: user.role, isBanned: user.isBanned },
      { $set: { isBanned: parsed.data.isBanned, updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
      response.status(409).json({ error: "USER_CHANGED", message: "The account changed. Reload and try again." });
      return;
    }
    response.json({ user: { id: userId, isBanned: parsed.data.isBanned } });
  } catch (error) {
    next(error);
  }
});

adminRouter.patch("/users/:userId/role", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { userId } = request.params;
  const admin = request.authUser;
  if (!isValidId(userId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The user ID is invalid." });
    return;
  }
  if (!admin) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid admin session is required." });
    return;
  }
  const parsed = promoteSchema.safeParse(request.body);
  if (!parsed.success) {
    validationError(response, parsed.error, "Choose seller as the promotion role.");
    return;
  }
  if (userId === admin.id) {
    response.status(409).json({ error: "SELF_PROMOTION_BLOCKED", message: "Your administrator role cannot be changed here." });
    return;
  }

  try {
    const database = getDatabase();
    const users = database.collection<UserRecord>("users");
    const user = await users.findOne({ _id: new ObjectId(userId) });
    if (!user) {
      response.status(404).json({ error: "USER_NOT_FOUND", message: "The user was not found." });
      return;
    }
    if (!canChangeAccountStatus(admin.id, userId, user.role)) {
      response.status(403).json({ error: "ADMIN_ACCOUNT_PROTECTED", message: "Administrator accounts cannot be promoted or demoted here." });
      return;
    }
    const application = await database.collection<SellerApplication>("sellerApplications").findOne(
      { userId },
      { projection: { status: 1 } },
    );
    const applicationStatus = application?.status ?? null;
    if (applicationStatus === "pending") {
      response.status(409).json({
        error: "SELLER_APPLICATION_PENDING",
        message: "Review this user's pending seller application instead of bypassing it.",
      });
      return;
    }
    if (!canPromoteToSeller(user, applicationStatus)) {
      response.status(409).json({
        error: "USER_NOT_ELIGIBLE_FOR_PROMOTION",
        message: "Only an active buyer without a rejected application, or an approved applicant needing role repair, can be promoted.",
      });
      return;
    }
    if (user.role === "seller" && user.sellerStatus === "approved") {
      response.json({ user: { id: userId, role: user.role, sellerStatus: user.sellerStatus } });
      return;
    }
    const result = await users.updateOne(
      {
        _id: user._id,
        role: "user",
        sellerStatus: user.sellerStatus,
        isBanned: false,
      },
      { $set: { role: "seller", sellerStatus: "approved", updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
      response.status(409).json({ error: "USER_CHANGED", message: "The account changed. Reload and try again." });
      return;
    }
    response.json({ user: { id: userId, role: "seller", sellerStatus: "approved" } });
  } catch (error) {
    next(error);
  }
});

function sellerStatusFilter(status: z.output<typeof sellerListQuerySchema>["status"]): Filter<UserRecord> {
  switch (status) {
    case "pending":
      return { $or: [{ "application.status": "pending" }, { sellerStatus: "pending" }] };
    case "approved":
      return {
        $or: [
          { role: "seller", sellerStatus: "approved" },
          { "application.status": "approved" },
        ],
      };
    case "rejected":
      return { $or: [{ sellerStatus: "rejected" }, { "application.status": "rejected" }] };
  }
}

function sellerBasePipeline() {
  return [
    {
      $lookup: {
        from: "sellerApplications",
        let: { targetUserId: { $toString: "$_id" } },
        pipeline: [
          { $match: { $expr: { $eq: ["$userId", "$$targetUserId"] } } },
          { $project: { nidOrDocument: 0 } },
          { $limit: 1 },
        ],
        as: "applications",
      },
    },
    { $addFields: { application: { $arrayElemAt: ["$applications", 0] } } },
  ];
}

adminRouter.get("/sellers", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const query = parseQuery(sellerListQuerySchema, request, response, "Check the seller filters and pagination values.");
  if (!query) {
    return;
  }
  try {
    await ensureAdminIndexes();
    const expression = query.q ? new RegExp(escapeAdminSearch(query.q), "i") : null;
    const filters = [sellerStatusFilter(query.status)];
    if (expression) {
      filters.push({
        $or: [
          { name: expression },
          { email: expression },
          { businessName: expression },
          { "application.businessName": expression },
        ],
      });
    }
    const filter: Filter<UserRecord> = { $and: filters };
    const collection = getDatabase().collection<UserRecord>("users");
    const pipeline = sellerBasePipeline();
    const [totalRecord] = await collection.aggregate<{ total: number }>([
      ...pipeline,
      { $match: filter },
      { $count: "total" },
    ]).toArray();
    const total = totalRecord?.total ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / query.limit));
    const page = Math.min(query.page, totalPages);
    const records = await collection.aggregate<UserRecord & {
      application?: SellerApplication;
    }>([
      ...pipeline,
      { $match: filter },
      { $sort: { createdAt: -1, _id: -1 } },
      { $skip: (page - 1) * query.limit },
      { $limit: query.limit },
      { $project: { name: 1, email: 1, role: 1, sellerStatus: 1, isBanned: 1, businessName: 1, createdAt: 1, application: 1 } },
    ]).toArray();
    const sellerIds = records.map((seller) => String(seller._id));
    const [listingCounts, orderCounts] = await Promise.all([
      getDatabase().collection("listings").aggregate<{ _id: string; count: number }>([
        { $match: { sellerId: { $in: sellerIds }, deletedAt: { $exists: false } } },
        { $group: { _id: "$sellerId", count: { $sum: 1 } } },
      ]).toArray(),
      getDatabase().collection<OrderRecord>("orders").aggregate<{ _id: string; count: number }>([
        { $match: { sellerId: { $in: sellerIds } } },
        { $group: { _id: "$sellerId", count: { $sum: 1 } } },
      ]).toArray(),
    ]);
    const listingsBySeller = new Map(listingCounts.map(({ _id, count }) => [_id, count]));
    const ordersBySeller = new Map(orderCounts.map(({ _id, count }) => [_id, count]));
    response.json(pageResult(records.map((seller) => ({
      id: String(seller._id),
      name: seller.name,
      email: seller.email,
      role: seller.role,
      sellerStatus: seller.sellerStatus,
      isBanned: seller.isBanned,
      businessName: seller.businessName ?? seller.application?.businessName ?? null,
      application: seller.application
        ? {
            status: seller.application.status,
            businessName: seller.application.businessName,
            businessDescription: seller.application.businessDescription,
            createdAt: seller.application.createdAt,
            reviewedAt: seller.application.reviewedAt ?? null,
            hasDocument: seller.application.documentFileId instanceof ObjectId,
          }
        : null,
      listingCount: listingsBySeller.get(String(seller._id)) ?? 0,
      orderCount: ordersBySeller.get(String(seller._id)) ?? 0,
      createdAt: seller.createdAt ?? null,
    })), page, query.limit, total));
  } catch (error) {
    next(error);
  }
});

adminRouter.get("/sellers/:userId", requireAuthentication, requireRoles("admin"), async (request, response, next) => {
  const { userId } = request.params;
  if (!isValidId(userId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The seller ID is invalid." });
    return;
  }
  try {
    await ensureAdminIndexes();
    const database = getDatabase();
    const user = await database.collection<UserRecord>("users").findOne(
      { _id: new ObjectId(userId), role: { $in: ["user", "seller"] } },
      { projection: { name: 1, email: 1, role: 1, sellerStatus: 1, isBanned: 1, businessName: 1, businessDescription: 1, createdAt: 1 } },
    );
    if (!user) {
      response.status(404).json({ error: "SELLER_NOT_FOUND", message: "The seller account was not found." });
      return;
    }
    const [application, listings, orders] = await Promise.all([
      database.collection<SellerApplication>("sellerApplications").findOne(
        { userId },
        { projection: { nidOrDocument: 0 } },
      ),
      database.collection("listings").find({ sellerId: userId })
        .project({ title: 1, price: 1, status: 1, isFeatured: 1, createdAt: 1, deletedAt: 1 })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
      database.collection<OrderRecord>("orders").find({ sellerId: userId })
        .project({ status: 1, paymentStatus: 1, amount: 1, listing: 1, createdAt: 1 })
        .sort({ createdAt: -1 })
        .limit(10)
        .toArray(),
    ]);
    response.json({
      seller: {
        id: userId,
        name: user.name,
        email: user.email,
        role: user.role,
        sellerStatus: user.sellerStatus,
        isBanned: user.isBanned,
        businessName: user.businessName ?? application?.businessName ?? null,
        businessDescription: user.businessDescription ?? application?.businessDescription ?? null,
        application: application
          ? {
              status: application.status,
              createdAt: application.createdAt,
              reviewedAt: application.reviewedAt ?? null,
              hasDocument: application.documentFileId instanceof ObjectId,
            }
          : null,
        listings: listings.map((listing) => ({
          id: String(listing._id),
          title: listing.title,
          price: listing.price,
          status: listing.status,
          isFeatured: listing.isFeatured,
          deleted: Boolean(listing.deletedAt),
          createdAt: listing.createdAt,
        })),
        sales: orders.map((order) => ({
          id: String(order._id),
          title: order.listing.title,
          amount: order.amount,
          status: order.status,
          paymentStatus: order.paymentStatus,
          createdAt: order.createdAt,
        })),
      },
    });
  } catch (error) {
    next(error);
  }
});
