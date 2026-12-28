export interface PromotableUser {
  role: string;
  sellerStatus: string;
  isBanned: boolean;
}

export function canChangeAccountStatus(adminId: string, targetId: string, targetRole: string): boolean {
  return adminId !== targetId && targetRole !== "admin";
}

export function canPromoteToSeller(
  user: PromotableUser,
  applicationStatus: string | null,
): boolean {
  if (user.role !== "user" || user.isBanned) {
    return false;
  }
  if (user.sellerStatus === "none" && applicationStatus === null) {
    return true;
  }
  return user.sellerStatus === "approved" && applicationStatus === "approved";
}

export function escapeAdminSearch(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
