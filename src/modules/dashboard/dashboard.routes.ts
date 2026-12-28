import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication, requireBuyerAccess, requireRoles } from "../auth/auth.middleware.js";
import type { ListingRecord } from "../marketplace/marketplace.types.js";
import { ensureOrderIndexes } from "../orders/order.service.js";
import { presentOrders } from "../orders/order-presenters.js";
import type { OrderRecord } from "../orders/order.types.js";
import { getAdminDashboardAnalytics, getBuyerMonthlyAnalytics, getSellerMonthlyAnalytics } from "./dashboard.analytics.js";
import { presentReviews } from "../reviews/review.presenters.js";
import type { ReviewRecord } from "../reviews/review.types.js";

export const dashboardRouter = Router();

dashboardRouter.get("/buyer", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    await ensureOrderIndexes();
    const database = getDatabase();
    const buyerFilter = { buyerId: user.id };
    const [orderTotals, recentRecords, account, recentReviews, monthlyOrdersAndSpend] = await Promise.all([
      database.collection<OrderRecord>("orders").aggregate<{
        totalOrders: number;
        totalAmountSpent: number;
      }>([
        { $match: buyerFilter },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            totalAmountSpent: {
              $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
            },
          },
        },
        { $project: { _id: 0, totalOrders: 1, totalAmountSpent: 1 } },
      ]).toArray(),
      database.collection<OrderRecord>("orders")
        .find(buyerFilter)
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      database.collection("users").findOne(
        { _id: new ObjectId(user.id) },
        { projection: { wishlist: 1 } },
      ),
      database.collection<ReviewRecord>("reviews")
        .find({ buyerId: user.id, removedAt: { $exists: false } })
        .sort({ createdAt: -1, _id: -1 })
        .limit(3)
        .toArray(),
      getBuyerMonthlyAnalytics(user.id, new Date()),
    ]);
    const wishlist = Array.isArray(account?.wishlist) ? new Set(account.wishlist.map(String)) : new Set<string>();
    response.json({
      overview: {
        totalOrders: orderTotals[0]?.totalOrders ?? 0,
        totalAmountSpent: orderTotals[0]?.totalAmountSpent ?? 0,
        wishlistCount: wishlist.size,
        monthlyOrdersAndSpend,
        recentOrders: await presentOrders(recentRecords),
        recentReviews: await presentReviews(recentReviews, "buyer"),
      },
    });
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/seller", requireAuthentication, requireRoles("seller"), async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
    return;
  }
  try {
    await ensureOrderIndexes();
    const database = getDatabase();
    const orderFilter = { sellerId: user.id };
    const listingFilter = { sellerId: user.id, deletedAt: { $exists: false } };
    const [listingCounts, orderTotals, pendingShipments, recentRecords, monthlyAnalytics] = await Promise.all([
      database.collection<ListingRecord>("listings").aggregate<{ status: string; count: number }>([
        { $match: listingFilter },
        { $group: { _id: "$status", count: { $sum: 1 } } },
        { $project: { status: "$_id", _id: 0, count: 1 } },
      ]).toArray(),
      database.collection<OrderRecord>("orders").aggregate<{
        totalOrdersReceived: number;
        totalSalesRevenue: number;
      }>([
        { $match: orderFilter },
        {
          $group: {
            _id: null,
            totalOrdersReceived: { $sum: 1 },
            totalSalesRevenue: {
              $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
            },
          },
        },
        { $project: { _id: 0, totalOrdersReceived: 1, totalSalesRevenue: 1 } },
      ]).toArray(),
      database.collection<OrderRecord>("orders").countDocuments({ ...orderFilter, status: "confirmed" }),
      database.collection<OrderRecord>("orders")
        .find(orderFilter)
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray(),
      getSellerMonthlyAnalytics(user.id, new Date()),
    ]);
    const counts = new Map(listingCounts.map(({ status, count }) => [status, count]));
    response.json({
      overview: {
        totalListings: listingCounts.reduce((sum, item) => sum + item.count, 0),
        activeListings: (counts.get("approved") ?? 0) + (counts.get("active") ?? 0),
        pendingListings: counts.get("pending") ?? 0,
        soldListings: counts.get("sold") ?? 0,
        totalOrdersReceived: orderTotals[0]?.totalOrdersReceived ?? 0,
        totalSalesRevenue: orderTotals[0]?.totalSalesRevenue ?? 0,
        pendingShipments,
        recentOrders: await presentOrders(recentRecords, true),
        monthlyOrdersAndRevenue: monthlyAnalytics,
      },
    });
  } catch (error) {
    next(error);
  }
});

dashboardRouter.get("/admin", requireAuthentication, requireRoles("admin"), async (_request, response, next) => {
  try {
    response.json(await getAdminDashboardAnalytics(new Date()));
  } catch (error) {
    next(error);
  }
});
