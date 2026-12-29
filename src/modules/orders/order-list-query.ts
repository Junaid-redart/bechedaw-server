import type { Filter } from "mongodb";
import { z } from "zod";
import type { OrderRecord } from "./order.types.js";

const pageValue = z.string()
  .regex(/^\d+$/, "Page must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(1_000_000));
const limitValue = z.string()
  .regex(/^\d+$/, "Page size must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(50));

export const orderListQuerySchema = z.object({
  page: pageValue.optional().transform((value) => value ?? 1),
  limit: limitValue.optional().transform((value) => value ?? 12),
  status: z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"]).optional(),
  paymentStatus: z.enum(["unpaid", "pending", "paid", "failed", "cancelled", "refunded"]).optional(),
}).strict();

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;

export function buildOrderListFilter(
  userId: string,
  role: "buyer" | "seller",
  query: OrderListQuery,
): Filter<OrderRecord> {
  return {
    [role === "buyer" ? "buyerId" : "sellerId"]: userId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus } : {}),
  };
}

export function getOrderListPagination(total: number, requestedPage: number, limit: number) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, totalPages);
  return {
    page,
    limit,
    total,
    totalPages,
    hasPreviousPage: page > 1,
    hasNextPage: page < totalPages,
  };
}
