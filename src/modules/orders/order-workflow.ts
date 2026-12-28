import type { OrderStatus } from "./order.types.js";

export type OrderActor = "buyer" | "seller";
export type OrderAction = "confirm" | "ship" | "deliver" | "cancel";

const transitions: Record<OrderAction, { actor: OrderActor; from: OrderStatus; to: OrderStatus }> = {
  confirm: { actor: "seller", from: "pending", to: "confirmed" },
  ship: { actor: "seller", from: "confirmed", to: "shipped" },
  deliver: { actor: "buyer", from: "shipped", to: "delivered" },
  cancel: { actor: "buyer", from: "pending", to: "cancelled" },
};

export function nextOrderStatus(
  current: OrderStatus,
  action: OrderAction,
  actor: OrderActor,
): OrderStatus | null {
  const transition = transitions[action];
  return transition.actor === actor && transition.from === current ? transition.to : null;
}

export function canAccessOrder(order: { buyerId: string; sellerId: string }, userId: string): boolean {
  return order.buyerId === userId || order.sellerId === userId;
}
