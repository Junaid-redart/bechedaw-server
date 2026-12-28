export function sellerApplicationDecision(
  currentStatus: string,
  requestedStatus: "approved" | "rejected",
): "apply" | "repeat" | "conflict" {
  if (currentStatus === "pending") {
    return "apply";
  }
  return currentStatus === requestedStatus ? "repeat" : "conflict";
}
