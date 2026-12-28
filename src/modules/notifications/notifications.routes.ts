import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getDatabase } from "../../config/database.js";
import { requireAuthentication } from "../auth/auth.middleware.js";
import type { NotificationRecord } from "./notifications.service.js";

export const notificationsRouter = Router();

function validId(value: string): boolean {
  return /^[\da-f]{24}$/i.test(value);
}

notificationsRouter.get("/", requireAuthentication, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    const database = getDatabase();
    const account = await database.collection<{ _id: ObjectId; notifications?: NotificationRecord[] }>("users")
      .findOne({ _id: new ObjectId(user.id) }, { projection: { notifications: 1 } });
    const items = (account?.notifications ?? []).slice(-50).reverse();
    response.json({ items: items.map((item) => ({
      id: item._id.toHexString(),
      resourceId: item.resourceId.toHexString(),
      type: item.type,
      audience: item.audience,
      title: item.title,
      message: item.message,
      createdAt: item.createdAt,
      readAt: item.readAt,
    })) });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.patch("/read-all", requireAuthentication, async (request, response, next) => {
  const user = request.authUser;
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  try {
    const database = getDatabase();
    const result = await database.collection("users").updateOne(
      { _id: new ObjectId(user.id) },
      { $set: { "notifications.$[item].readAt": new Date() } },
      { arrayFilters: [{ "item.readAt": null }] },
    );
    response.json({ updated: result.modifiedCount === 1 });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.patch("/:notificationId/read", requireAuthentication, async (request, response, next) => {
  const user = request.authUser;
  const { notificationId } = request.params;
  if (typeof notificationId !== "string" || !validId(notificationId)) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The notification ID is invalid." });
    return;
  }
  if (!user) {
    response.status(401).json({ error: "UNAUTHORIZED", message: "A valid account session is required." });
    return;
  }
  const parsed = z.object({ read: z.boolean().optional() }).strict().safeParse(request.body ?? {});
  if (!parsed.success) {
    response.status(400).json({ error: "VALIDATION_ERROR", message: "The notification update is invalid." });
    return;
  }
  try {
    const database = getDatabase();
    const readAt = parsed.data.read === false ? null : new Date();
    const result = await database.collection<{ _id: ObjectId; notifications?: NotificationRecord[] }>("users").updateOne(
      { _id: new ObjectId(user.id), "notifications._id": new ObjectId(notificationId) },
      { $set: { "notifications.$.readAt": readAt } },
    );
    if (result.matchedCount !== 1) {
      response.status(404).json({ error: "NOTIFICATION_NOT_FOUND", message: "The notification was not found." });
      return;
    }
    response.json({ id: notificationId, readAt });
  } catch (error) {
    next(error);
  }
});
