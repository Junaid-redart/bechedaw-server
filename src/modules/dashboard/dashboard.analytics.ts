import { getDatabase } from "../../config/database.js";
import type { Db } from "mongodb";
import type { ListingRecord } from "../marketplace/marketplace.types.js";
import type { OrderRecord } from "../orders/order.types.js";

export interface MonthlyDashboardRow {
  _id: string;
  orders?: number;
  revenue?: number;
  applications?: number;
  approvals?: number;
  listings?: number;
}

export interface MonthlyDashboardBucket extends MonthlyDashboardRow {
  label: string;
}

export function dashboardMonthRange(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

export function sellerOverviewCounts(totalSellerAccounts: number, pendingSellerApplications: number) {
  return {
    totalSellers: totalSellerAccounts,
    pendingSellerApplications,
  };
}

export function fillDashboardMonths(
  rows: MonthlyDashboardRow[],
  now: Date,
): MonthlyDashboardBucket[] {
  const rowsByMonth = new Map(rows.map((row) => [row._id, row]));
  return Array.from({ length: 12 }, (_, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1));
    const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    const row = rowsByMonth.get(month);
    return {
      _id: month,
      label: new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" }).format(date),
      orders: row?.orders ?? 0,
      revenue: row?.revenue ?? 0,
      applications: row?.applications ?? 0,
      approvals: row?.approvals ?? 0,
      listings: row?.listings ?? 0,
    };
  });
}

function monthGroup() {
  return {
    $dateToString: {
      format: "%Y-%m",
      date: "$createdAt",
      timezone: "UTC",
    },
  };
}

export async function getSellerMonthlyAnalyticsFromDatabase(database: Db, sellerId: string, now: Date) {
  const { start, end } = dashboardMonthRange(now);
  const rows = await database.collection<OrderRecord>("orders").aggregate<MonthlyDashboardRow>([
    { $match: { sellerId, createdAt: { $gte: start, $lt: end } } },
    {
      $group: {
        _id: monthGroup(),
        orders: { $sum: 1 },
        revenue: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
        },
      },
    },
    { $project: { _id: 1, orders: 1, revenue: 1 } },
    { $sort: { _id: 1 } },
  ]).toArray();
  return fillDashboardMonths(rows, now);
}

export async function getSellerMonthlyAnalytics(sellerId: string, now: Date) {
  return getSellerMonthlyAnalyticsFromDatabase(getDatabase(), sellerId, now);
}

export async function getBuyerMonthlyAnalyticsFromDatabase(database: Db, buyerId: string, now: Date) {
  const { start, end } = dashboardMonthRange(now);
  const rows = await database.collection<OrderRecord>("orders").aggregate<MonthlyDashboardRow>([
    { $match: { buyerId, createdAt: { $gte: start, $lt: end } } },
    {
      $group: {
        _id: monthGroup(),
        orders: { $sum: 1 },
        revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } },
      },
    },
    { $project: { _id: 1, orders: 1, revenue: 1 } },
    { $sort: { _id: 1 } },
  ]).toArray();
  return fillDashboardMonths(rows, now);
}

export async function getBuyerMonthlyAnalytics(buyerId: string, now: Date) {
  return getBuyerMonthlyAnalyticsFromDatabase(getDatabase(), buyerId, now);
}

export async function getAdminDashboardAnalyticsFromDatabase(database: Db, now: Date) {
  const { start, end } = dashboardMonthRange(now);
  const listings = database.collection<ListingRecord>("listings");
  const orders = database.collection<OrderRecord>("orders");
  const [
    totalUsers,
    totalSellerAccounts,
    pendingSellerApplications,
    orderTotals,
    listingRows,
    monthlyOrders,
    monthlyListings,
    applicationTrends,
    popularCategories,
  ] = await Promise.all([
    database.collection("users").countDocuments({}),
    database.collection("users").countDocuments({
      role: "seller",
      sellerStatus: { $in: ["pending", "approved"] },
    }),
    database.collection("sellerApplications").countDocuments({ status: "pending" }),
    orders.aggregate<{ totalOrders: number; totalRevenue: number }>([
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          totalRevenue: {
            $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
          },
        },
      },
      { $project: { _id: 0, totalOrders: 1, totalRevenue: 1 } },
    ]).toArray(),
    listings.aggregate<{ status: string; count: number }>([
      { $match: { deletedAt: { $exists: false } } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
      { $project: { _id: 0, status: "$_id", count: 1 } },
      { $sort: { status: 1 } },
    ]).toArray(),
    orders.aggregate<MonthlyDashboardRow>([
      { $match: { createdAt: { $gte: start, $lt: end } } },
      {
        $group: {
          _id: monthGroup(),
          orders: { $sum: 1 },
          revenue: {
            $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] },
          },
        },
      },
      { $project: { _id: 1, orders: 1, revenue: 1 } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    listings.aggregate<MonthlyDashboardRow>([
      { $match: { createdAt: { $gte: start, $lt: end }, deletedAt: { $exists: false } } },
      { $group: { _id: monthGroup(), listings: { $sum: 1 } } },
      { $project: { _id: 1, listings: 1 } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    database.collection("sellerApplications").aggregate<{
      submitted: MonthlyDashboardRow[];
      approved: MonthlyDashboardRow[];
    }>([
      {
        $facet: {
          submitted: [
            { $match: { createdAt: { $gte: start, $lt: end } } },
            { $group: { _id: monthGroup(), applications: { $sum: 1 } } },
            { $project: { _id: 1, applications: 1 } },
          ],
          approved: [
            { $match: { status: "approved", reviewedAt: { $gte: start, $lt: end } } },
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: "%Y-%m",
                    date: "$reviewedAt",
                    timezone: "UTC",
                  },
                },
                approvals: { $sum: 1 },
              },
            },
            { $project: { _id: 1, approvals: 1 } },
          ],
        },
      },
    ]).toArray(),
    listings.aggregate<{ categoryId: string; name: string; count: number }>([
      { $match: { status: { $in: ["approved", "active"] }, deletedAt: { $exists: false } } },
      { $group: { _id: "$categoryId", count: { $sum: 1 } } },
      {
        $lookup: {
          from: "categories",
          localField: "_id",
          foreignField: "_id",
          as: "category",
        },
      },
      { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          categoryId: { $toString: "$_id" },
          name: { $ifNull: ["$category.name", "Unavailable category"] },
          count: 1,
        },
      },
      { $sort: { count: -1, name: 1 } },
      { $limit: 6 },
    ]).toArray(),
  ]);
  const listingCounts = new Map(listingRows.map(({ status, count }) => [status, count]));
  const displayListingCounts = new Map<string, number>();
  for (const { status, count } of listingRows) {
    const displayStatus = status === "approved" || status === "active" ? "active" : status;
    displayListingCounts.set(displayStatus, (displayListingCounts.get(displayStatus) ?? 0) + count);
  }
  const listingsByStatus = [...displayListingCounts]
    .map(([status, count]) => ({ status, count }))
    .sort((left, right) => left.status.localeCompare(right.status));
  const applicationRows = applicationTrends[0] ?? { submitted: [], approved: [] };
  const applicationMonths = new Map<string, MonthlyDashboardRow>();
  for (const row of applicationRows.submitted) {
    applicationMonths.set(row._id, { _id: row._id, applications: row.applications ?? 0 });
  }
  for (const row of applicationRows.approved) {
    const current = applicationMonths.get(row._id) ?? { _id: row._id };
    current.approvals = row.approvals ?? 0;
    applicationMonths.set(row._id, current);
  }

  return {
    overview: {
      totalUsers,
      ...sellerOverviewCounts(totalSellerAccounts, pendingSellerApplications),
      totalListings: listingRows.reduce((total, row) => total + row.count, 0),
      activeListings: (listingCounts.get("approved") ?? 0) + (listingCounts.get("active") ?? 0),
      pendingListings: listingCounts.get("pending") ?? 0,
      soldListings: listingCounts.get("sold") ?? 0,
      totalOrders: orderTotals[0]?.totalOrders ?? 0,
      totalRevenue: orderTotals[0]?.totalRevenue ?? 0,
    },
    monthlyOrdersAndRevenue: fillDashboardMonths(monthlyOrders, now),
    monthlyListings: fillDashboardMonths(monthlyListings, now),
    sellerApplicationTrends: fillDashboardMonths([...applicationMonths.values()], now),
    listingStatus: listingsByStatus,
    popularCategories,
  };
}

export async function getAdminDashboardAnalytics(now: Date) {
  return getAdminDashboardAnalyticsFromDatabase(getDatabase(), now);
}
