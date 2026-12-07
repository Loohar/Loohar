// Customer-initiated account deletion.
//
// What is erased, what is kept, and why (docs/mobile/CUSTOMER_APP_ARCHITECTURE.md section 8):
//
//   Erased or anonymised   the login (email, name, phone, password, MFA secrets, reset tokens), every
//                          sign-in session, the customer profile at each restaurant (name, email, phone,
//                          saved address, notes, birthday, favourites) and the free-text address and notes
//                          copied onto that customer's orders and deliveries.
//   Kept                   orders, line items, totals, tax, tips, payments, refunds, receipts and the loyalty
//                          ledger. Restaurants must keep financial records for tax and accounting, and Stripe
//                          keeps its own. They stay linked to the anonymised profile, so they identify nobody.
//   Kept, as evidence      one audit entry per deletion. It holds counts, never personal data.
//
// Only records linked to the account (Customer.userId) are touched. A guest order placed with the same
// email is not linked to the account and is not changed: the email was never verified, so treating it as
// proof of ownership would let anyone erase someone else's guest records.
import bcrypt from "bcrypt";
import { randomBytes } from "node:crypto";
import { prisma } from "../config/prisma.js";
import { recordAudit } from "./auditService.js";
import { revokeAllUserSessions } from "./authSessionService.js";

export const OPEN_ORDER_STATUSES = Object.freeze(["PENDING", "ACCEPTED", "PREPARING", "READY", "PICKED_UP", "ON_THE_WAY"]);
export const REDACTED_ADDRESS = "[removed at customer request]";
export const DELETED_NAME = "Deleted customer";

function deletionError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

export async function deleteCustomerAccount({ userId, password, source = {}, db = prisma }) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, status: true, passwordHash: true }
  });
  if (!user || user.role !== "CUSTOMER" || user.status === "DELETED") throw deletionError(404, "ACCOUNT_NOT_FOUND", "Account not found");
  // Identity check: the current password, re-entered now. A stolen access token alone cannot delete an account.
  const passwordOk = typeof password === "string" && password.length > 0 && await bcrypt.compare(password, user.passwordHash);
  if (!passwordOk) {
    await recordAudit({ actorUserId: user.id, action: "customer.account_deletion.rejected", entityType: "User", entityId: user.id, metadata: { reason: "password_incorrect", ...source } }).catch(() => {});
    throw deletionError(403, "ACCOUNT_DELETE_PASSWORD_INVALID", "The password you entered is not correct.");
  }
  // Closing an account while food is being made or delivered would strand the order and its payment.
  const profiles = await db.customer.findMany({ where: { userId: user.id }, select: { id: true } });
  const customerIds = profiles.map((profile) => profile.id);
  const openOrders = customerIds.length
    ? await db.order.count({ where: { customerId: { in: customerIds }, status: { in: OPEN_ORDER_STATUSES } } })
    : 0;
  if (openOrders > 0) {
    throw deletionError(409, "ACCOUNT_DELETE_OPEN_ORDERS", "You have an order in progress. You can delete your account once it is complete or cancelled.");
  }

  // Unusable, unguessable password hash so the old password can never match again.
  const lockedHash = await bcrypt.hash(randomBytes(32).toString("hex"), 4);
  const now = new Date();
  const result = await db.$transaction(async (tx) => {
    let ordersRedacted = 0;
    let deliveriesRedacted = 0;
    for (const id of customerIds) {
      await tx.customer.update({
        where: { id },
        data: {
          name: DELETED_NAME,
          email: `deleted-${id}@deleted.invalid`,
          phone: null,
          defaultAddress: null,
          notes: null,
          birthday: null,
          favoriteOrdersJson: null,
          favoriteItemsJson: null,
          userId: null,
          anonymizedAt: now
        }
      });
    }
    if (customerIds.length) {
      ordersRedacted = (await tx.order.updateMany({ where: { customerId: { in: customerIds } }, data: { deliveryAddress: null, notes: null } })).count;
      deliveriesRedacted = (await tx.delivery.updateMany({ where: { order: { customerId: { in: customerIds } } }, data: { dropoffAddress: REDACTED_ADDRESS } })).count;
    }
    await tx.passwordResetToken.deleteMany({ where: { userId: user.id } });
    await tx.user.update({
      where: { id: user.id },
      data: {
        email: `deleted-${user.id}@deleted.invalid`,
        name: DELETED_NAME,
        phone: null,
        passwordHash: lockedHash,
        status: "DELETED",
        deletedAt: now,
        mfaEnabled: false,
        mfaSecret: null,
        mfaPendingSecret: null,
        sessionVersion: { increment: 1 }
      }
    });
    const revoked = await revokeAllUserSessions({ userId: user.id, reason: "account_deleted", tx });
    await recordAudit({
      actorUserId: user.id,
      action: "customer.account_deleted",
      entityType: "User",
      entityId: user.id,
      metadata: { profilesAnonymized: customerIds.length, ordersRedacted, deliveriesRedacted, sessionsRevoked: revoked?.count ?? 0, verification: "password", ...source },
      tx
    });
    return { profilesAnonymized: customerIds.length, ordersRedacted, deliveriesRedacted };
  });
  return { deleted: true, deletedAt: now.toISOString(), ...result };
}
