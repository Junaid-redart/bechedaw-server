export type UserRole = "admin" | "user" | "seller";
export type SellerStatus = "none" | "pending" | "approved" | "rejected";

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
  role: UserRole;
  sellerStatus: SellerStatus;
  isBanned: boolean;
  phone?: string;
  address?: string;
  businessName?: string;
  businessDescription?: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}
