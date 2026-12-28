import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId } from "mongodb";
import { connectToDatabase, disconnectFromDatabase, getDatabase } from "../dist/config/database.js";
import {
  cancelPendingOrder,
  ensureOrderIndexes,
  placeOrder,
  OrderServiceError,
  transitionOrderStatus,
} from "../dist/modules/orders/order.service.js";

const enabled = process.env.BECHEDAW_INTEGRATION_TESTS === "1";

test("MongoDB transaction permits only one concurrent purchase of an approved listing", {
  skip: !enabled,
}, async () => {
  await connectToDatabase();
  const database = getDatabase();
  const listingId = new ObjectId();
  const sellerObjectId = new ObjectId();
  const buyerObjectId = new ObjectId();
  const sellerId = sellerObjectId.toHexString();
  const buyerId = buyerObjectId.toHexString();
  const now = new Date();
  const listing = {
    _id: listingId,
    title: `Order concurrency test ${listingId.toHexString()}`,
    description: "A temporary test listing for real MongoDB transaction verification.",
    images: ["https://example.test/order-test.jpg"],
    price: 2500,
    categoryId: new ObjectId(),
    condition: "used",
    location: "Test location",
    sellerId,
    status: "approved",
    isFeatured: false,
    views: 0,
    createdAt: now,
    updatedAt: now,
  };
  const shippingAddress = "12 Temporary Test Road, Dhaka";

  try {
    await ensureOrderIndexes();
    await database.collection("users").insertOne({
      _id: sellerObjectId,
      name: "Order concurrency test seller",
      email: `order-test-${sellerId}@example.test`,
      role: "seller",
      sellerStatus: "approved",
      isBanned: false,
      createdAt: now,
    });
    await database.collection("users").insertOne({
      _id: buyerObjectId,
      name: "Order concurrency test buyer",
      email: `order-buyer-test-${buyerId}@example.test`,
      role: "user",
      sellerStatus: "none",
      isBanned: false,
      createdAt: now,
    });
    await database.collection("listings").insertOne(listing);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, () => placeOrder(buyerId, listingId, shippingAddress)),
    );
    const successful = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(successful.length, 1);
    assert.equal(rejected.length, 7);
    assert.ok(rejected.every((outcome) =>
      outcome.status === "rejected" &&
      outcome.reason instanceof OrderServiceError &&
      outcome.reason.code === "LISTING_UNAVAILABLE"));

    const orders = await database.collection("orders").find({ listingId }).toArray();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].buyerId, buyerId);
    assert.equal(orders[0].sellerId, sellerId);
    assert.equal(orders[0].amount, listing.price);
    assert.equal(orders[0].status, "pending");
    assert.equal(orders[0].paymentStatus, "unpaid");
    const initialNotifications = [
      ...(await database.collection("users").findOne({ _id: buyerObjectId })).notifications,
      ...(await database.collection("users").findOne({ _id: sellerObjectId })).notifications,
    ].filter((entry) => String(entry.resourceId) === String(orders[0]._id));
    assert.equal(initialNotifications.length, 2);
    assert.deepEqual(new Set(initialNotifications.map((entry) => entry.type)), new Set(["order_placed"]));
    assert.deepEqual(new Set(initialNotifications.map((entry) => entry.audience)), new Set(["user", "seller"]));

    const unavailableListing = await database.collection("listings").findOne({ _id: listingId });
    assert.equal(unavailableListing.status, "sold");
    assert.equal(String(unavailableListing.activeOrderId), String(orders[0]._id));
    await assert.rejects(
      placeOrder(buyerId, listingId, shippingAddress),
      (error) => error instanceof OrderServiceError && error.code === "LISTING_UNAVAILABLE",
    );

    const cancelled = await cancelPendingOrder(successful[0].value._id, buyerId);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.paymentStatus, "unpaid");
    const cancellationNotifications = [
      ...(await database.collection("users").findOne({ _id: buyerObjectId })).notifications,
      ...(await database.collection("users").findOne({ _id: sellerObjectId })).notifications,
    ].filter((entry) => String(entry.resourceId) === String(cancelled._id));
    assert.equal(cancellationNotifications.length, 4);
    assert.equal(cancellationNotifications.filter((entry) => entry.type === "order_cancelled").length, 2);
    const reopenedListing = await database.collection("listings").findOne({ _id: listingId });
    assert.equal(reopenedListing.status, "approved");
    assert.equal(reopenedListing.activeOrderId, undefined);
    await assert.rejects(
      cancelPendingOrder(successful[0].value._id, buyerId),
      (error) => error instanceof OrderServiceError && error.code === "ORDER_TRANSITION_INVALID",
    );
    const replacementOrder = await placeOrder(buyerId, listingId, shippingAddress);
    assert.equal(replacementOrder.status, "pending");
    assert.notEqual(String(replacementOrder._id), String(successful[0].value._id));
    await assert.rejects(
      transitionOrderStatus(replacementOrder._id, sellerId, "ship", "seller"),
      (error) => error instanceof OrderServiceError && error.code === "ORDER_TRANSITION_INVALID",
    );
    await assert.rejects(
      transitionOrderStatus(replacementOrder._id, new ObjectId().toHexString(), "confirm", "seller"),
      (error) => error instanceof OrderServiceError && error.code === "ORDER_NOT_FOUND",
    );
    const paidAt = new Date();
    await database.collection("orders").updateOne(
      { _id: replacementOrder._id, status: "pending", paymentStatus: "unpaid" },
      {
        $set: { status: "confirmed", paymentStatus: "paid", updatedAt: paidAt },
        $push: { statusHistory: { status: "confirmed", at: paidAt, actorId: "stripe" } },
      },
    );
    const confirmed = await database.collection("orders").findOne({ _id: replacementOrder._id });
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.paymentStatus, "paid");
    const shipped = await transitionOrderStatus(confirmed._id, sellerId, "ship", "seller");
    const delivered = await transitionOrderStatus(shipped._id, buyerId, "deliver", "buyer");
    assert.equal(delivered.status, "delivered");
    assert.equal(delivered.paymentStatus, "paid");
    assert.deepEqual(
      delivered.statusHistory.map((entry) => entry.status),
      ["pending", "confirmed", "shipped", "delivered"],
    );
    const replacementNotifications = [
      ...(await database.collection("users").findOne({ _id: buyerObjectId })).notifications,
      ...(await database.collection("users").findOne({ _id: sellerObjectId })).notifications,
    ].filter((entry) => String(entry.resourceId) === String(replacementOrder._id));
    assert.equal(replacementNotifications.length, 4);
    assert.deepEqual(new Set(replacementNotifications.map((entry) => entry.type)), new Set([
      "order_placed",
      "order_shipped",
      "order_delivered",
    ]));
    const users = database.collection("users");
    const readAllResult = await users.updateOne(
      { _id: buyerObjectId },
      { $set: { "notifications.$[item].readAt": new Date() } },
      { arrayFilters: [{ "item.readAt": null }] },
    );
    assert.equal(readAllResult.matchedCount, 1);
    assert.ok((await users.findOne({ _id: buyerObjectId })).notifications.every((entry) => entry.readAt));
    const sellerNotice = (await users.findOne({ _id: sellerObjectId })).notifications[0];
    const crossAccountRead = await users.updateOne(
      { _id: buyerObjectId, "notifications._id": sellerNotice._id },
      { $set: { "notifications.$.readAt": new Date() } },
    );
    assert.equal(crossAccountRead.matchedCount, 0);
    const sellerRead = await users.updateOne(
      { _id: sellerObjectId, "notifications._id": sellerNotice._id },
      { $set: { "notifications.$.readAt": new Date() } },
    );
    assert.equal(sellerRead.matchedCount, 1);
    await assert.rejects(
      transitionOrderStatus(delivered._id, sellerId, "confirm", "seller"),
      (error) => error instanceof OrderServiceError && error.code === "ORDER_TRANSITION_INVALID",
    );
  } catch (error) {
    console.error("Order/notification integration failure:", error);
    throw error;
  } finally {
    await database.collection("orders").deleteMany({ listingId });
    await database.collection("listings").deleteOne({ _id: listingId });
    await database.collection("users").deleteMany({ _id: { $in: [sellerObjectId, buyerObjectId] } });
    await disconnectFromDatabase();
  }
});
