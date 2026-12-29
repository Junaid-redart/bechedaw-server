import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication, requireBuyerAccess, requireRoles } from "../auth/auth.middleware.js";
import { presentOrders } from "./order-presenters.js";
import {
  cancelPendingOrder,
  ensureOrderIndexes,
  OrderServiceError,
  placeOrder,
  transitionOrderStatus,
} from "./order.service.js";
import { canAccessOrder, type OrderAction, type OrderActor } from "./order-workflow.js";
import { buildOrderListFilter, getOrderListPagination, orderListQuerySchema } from "./order-list-query.js";
import type { OrderRecord } from "./order.types.js";
import { ensureReviewIndexes } from "../reviews/review.indexes.js";
import type { ReviewRecord } from "../reviews/review.types.js";

export const ordersRouter = Router();

const placeOrderSchema = z.object({
  listingId: z.string().regex(/^[\da-f]{24}$/i, "Choose a valid listing."),
  shippingAddress: z.string().trim().min(8).max(500),
}).strict();

function isValidId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

function serviceError(response: Response, error: unknown): boolean {
  if (!(error instanceof OrderServiceError)) {
    return false;
  }
  response.status(error.statusCode).json({ error: error.code, message: error.message });
  return true;
}

async function sendOrder(response: Response, record: OrderRecord, status = 200): Promise<void> {
  response.status(status).json({ order: (await presentOrders([record]))[0] });
}

async function transitionOrder(
  request: Request,
  response: Response,
  action: OrderAction,
  actor: OrderActor,
  next: (error: unknown) => void,
): Promise<void> {
  const { orderId } = request.params;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }

  try {
    await ensureOrderIndexes();
    const updated = await transitionOrderStatus(new ObjectId(orderId), user.id, action, actor);
    response.status(200).json({ order: (await presentOrders([updated], actor === "seller"))[0] });
  } catch (error) {
    if (!serviceError(response, error)) {
      next(error);
    }
  }
}

ordersRouter.post("/", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const parsed = placeOrderSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Provide a valid listing and shipping address.",
      issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
    });
    return;
  }
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }

  try {
    await ensureOrderIndexes();
    const order = await placeOrder(user.id, new ObjectId(parsed.data.listingId), parsed.data.shippingAddress);
    await sendOrder(response, order, 201);
  } catch (error) {
    if (!serviceError(response, error)) {
      next(error);
    }
  }
});

ordersRouter.get("/mine", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  const parsedQuery = orderListQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Order page or filters are invalid.",
      issues: parsedQuery.error.issues.map(({ path, message }) => ({ path, message })),
    });
    return;
  }
  try {
    await ensureOrderIndexes();
    await ensureReviewIndexes();
    const database = getDatabase();
    const collection = database.collection<OrderRecord>("orders");
    const filter = buildOrderListFilter(user.id, "buyer", parsedQuery.data);
    const total = await collection.countDocuments(filter);
    const pagination = getOrderListPagination(total, parsedQuery.data.page, parsedQuery.data.limit);
    const records = await collection.find(filter)
      .sort({ createdAt: -1 })
      .skip((pagination.page - 1) * pagination.limit)
      .limit(pagination.limit)
      .toArray();
    const reviewedOrderIds = new Set((await database.collection<ReviewRecord>("reviews")
      .find({ buyerId: user.id })
      .project({ orderId: 1 })
      .toArray()).map((review) => String(review.orderId)));
    const items = (await presentOrders(records)).map((order) => ({
      ...order,
      reviewSubmitted: reviewedOrderIds.has(order.id),
    }));
    response.json({ items, pagination });
  } catch (error) {
    next(error);
  }
});

ordersRouter.get("/sales", requireAuthentication, requireRoles("seller"), async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
    return;
  }
  const parsedQuery = orderListQuerySchema.safeParse(request.query);
  if (!parsedQuery.success) {
    response.status(400).json({
      error: "VALIDATION_ERROR",
      message: "Order page or filters are invalid.",
      issues: parsedQuery.error.issues.map(({ path, message }) => ({ path, message })),
    });
    return;
  }
  try {
    await ensureOrderIndexes();
    const collection = getDatabase().collection<OrderRecord>("orders");
    const filter = buildOrderListFilter(user.id, "seller", parsedQuery.data);
    const total = await collection.countDocuments(filter);
    const pagination = getOrderListPagination(total, parsedQuery.data.page, parsedQuery.data.limit);
    const records = await collection.find(filter)
      .sort({ createdAt: -1 })
      .skip((pagination.page - 1) * pagination.limit)
      .limit(pagination.limit)
      .toArray();
    response.json({ items: await presentOrders(records, true), pagination });
  } catch (error) {
    next(error);
  }
});

ordersRouter.get("/sales/:orderId", requireAuthentication, requireRoles("seller"), async (request, response, next) => {
  const { orderId } = request.params;
  const user = request.authUser;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid seller session is required." });
    return;
  }
  try {
    await ensureOrderIndexes();
    const order = await getDatabase().collection<OrderRecord>("orders").findOne({
      _id: new ObjectId(orderId),
      sellerId: user.id,
    });
    if (!order) {
      response.status(404).json({ error: "ORDER_NOT_FOUND", message: "The order was not found." });
      return;
    }
    response.status(200).json({ order: (await presentOrders([order], true))[0] });
  } catch (error) {
    next(error);
  }
});

ordersRouter.get("/:orderId", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const { orderId } = request.params;
  const user = request.authUser;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    await ensureOrderIndexes();
    await ensureReviewIndexes();
    const order = await getDatabase().collection<OrderRecord>("orders").findOne({ _id: new ObjectId(orderId) });
    if (!order || !canAccessOrder(order, user.id)) {
      response.status(404).json({ error: "ORDER_NOT_FOUND", message: "The order was not found." });
      return;
    }
    const reviewSubmitted = order.buyerId === user.id
      ? Boolean(await getDatabase().collection<ReviewRecord>("reviews").findOne({
          orderId: order._id,
          buyerId: user.id,
        }))
      : false;
    response.status(200).json({
      order: { ...(await presentOrders([order]))[0], reviewSubmitted },
    });
  } catch (error) {
    next(error);
  }
});

ordersRouter.patch(
  "/:orderId/confirm",
  requireAuthentication,
  requireRoles("seller"),
  (request, response, next) => void transitionOrder(request, response, "confirm", "seller", next),
);
ordersRouter.patch(
  "/:orderId/ship",
  requireAuthentication,
  requireRoles("seller"),
  (request, response, next) => void transitionOrder(request, response, "ship", "seller", next),
);
ordersRouter.patch(
  "/:orderId/deliver",
  requireAuthentication,
  requireBuyerAccess,
  (request, response, next) => void transitionOrder(request, response, "deliver", "buyer", next),
);

ordersRouter.patch("/:orderId/cancel", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const { orderId } = request.params;
  const user = request.authUser;
  if (!isValidId(orderId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The order ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid buyer session is required." });
    return;
  }
  try {
    await ensureOrderIndexes();
    await sendOrder(response, await cancelPendingOrder(new ObjectId(orderId), user.id));
  } catch (error) {
    if (!serviceError(response, error)) {
      next(error);
    }
  }
});
