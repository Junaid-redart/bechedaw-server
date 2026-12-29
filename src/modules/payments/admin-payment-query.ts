import { ObjectId, type Filter } from "mongodb";
import { z } from "zod";
import type { PaymentRecord, PaymentRecordStatus } from "./payment.types.js";

const paymentStatuses = ["pending", "paid", "failed", "cancelled", "refunded"] as const;
const adminPaymentListSchema = z.object({
  status: z.enum(paymentStatuses).optional(),
  search: z.string().max(100).optional(),
  page: z.string().regex(/^[1-9]\d{0,5}$/).optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/).optional(),
}).strict();

export interface AdminPaymentQuery {
  filter: Filter<PaymentRecord>;
  page: number;
  limit: number;
}

export type AdminPaymentQueryResult =
  | { success: true; data: AdminPaymentQuery }
  | { success: false; issues: Array<{ path: string; message: string }> };

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseAdminPaymentQuery(query: Record<string, unknown>): AdminPaymentQueryResult {
  const parsed = adminPaymentListSchema.safeParse(query);
  if (!parsed.success) {
    return {
      success: false,
      issues: parsed.error.issues.map(({ path, message }) => ({ path: path.join("."), message })),
    };
  }

  const search = parsed.data.search?.trim() ?? "";
  const filter: Filter<PaymentRecord> = {
    ...(parsed.data.status ? { status: parsed.data.status as PaymentRecordStatus } : {}),
    ...(search
      ? {
          $or: [
            { transactionId: { $regex: escapeRegex(search), $options: "i" } },
            ...(/^[\da-f]{24}$/i.test(search) ? [{ orderId: new ObjectId(search) }] : []),
          ],
        }
      : {}),
  };
  const requestedPage = Number(parsed.data.page ?? "1");
  const requestedLimit = Number(parsed.data.limit ?? "20");
  if (requestedLimit > 100) {
    return { success: false, issues: [{ path: "limit", message: "Choose a page size from 1 to 100." }] };
  }

  return { success: true, data: { filter, page: requestedPage, limit: requestedLimit } };
}
