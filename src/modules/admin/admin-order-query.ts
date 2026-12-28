import { ObjectId, type Filter } from "mongodb";
import { z } from "zod";
import type { OrderRecord } from "../orders/order.types.js";
import { escapeAdminSearch } from "./admin.workflow.js";

const pageValue = z.string()
  .regex(/^\d+$/, "Page must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(1_000_000));
const limitValue = z.string()
  .regex(/^\d+$/, "Page size must be a positive integer.")
  .transform(Number)
  .pipe(z.number().int().min(1).max(48));
const dateValue = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a calendar date in YYYY-MM-DD format.")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Use a valid calendar date.");

const adminOrderQuerySchema = z.object({
  q: z.string().trim().max(120).optional().transform((value) => value ?? ""),
  status: z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"]).optional(),
  paymentStatus: z.enum(["unpaid", "pending", "paid", "failed", "cancelled", "refunded"]).optional(),
  dateFrom: dateValue.optional(),
  dateTo: dateValue.optional(),
  page: pageValue.optional().transform((value) => value ?? 1),
  limit: limitValue.optional().transform((value) => value ?? 12),
}).strict().refine((value) => !value.dateFrom || !value.dateTo || value.dateFrom <= value.dateTo, {
  message: "The start date must not be after the end date.",
  path: ["dateTo"],
});

export type AdminOrderQuery = z.output<typeof adminOrderQuerySchema>;

export function parseAdminOrderQuery(input: unknown) {
  const parsed = adminOrderQuerySchema.safeParse(input);
  if (!parsed.success) return parsed;

  const { q, status, paymentStatus, dateFrom, dateTo, ...pagination } = parsed.data;
  const filter: Filter<OrderRecord> = {
    ...(status ? { status } : {}),
    ...(paymentStatus ? { paymentStatus } : {}),
    ...((dateFrom || dateTo) ? {
      createdAt: {
        ...(dateFrom ? { $gte: new Date(`${dateFrom}T00:00:00.000Z`) } : {}),
        ...(dateTo ? { $lt: new Date(new Date(`${dateTo}T00:00:00.000Z`).getTime() + 86_400_000) } : {}),
      },
    } : {}),
  };
  if (q) {
    const expression = new RegExp(escapeAdminSearch(q), "i");
    filter.$or = [
      { "listing.title": expression },
      { buyerId: expression },
      { sellerId: expression },
      ...( /^[\da-f]{24}$/i.test(q) ? [{ _id: new ObjectId(q) }] : []),
    ];
  }

  return {
    success: true as const,
    data: { ...pagination, search: q, filter },
  };
}
