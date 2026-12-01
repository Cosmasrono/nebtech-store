import prisma from "@/lib/prisma";
import { requireAuth } from "@/lib/auth";
import { audit } from "@/lib/audit";

/**
 * POST { sellingPrice }
 * Lets the till set the price of a product that was loaded without one (selling price 0).
 * Only works while the price is still 0; changing an existing price needs Products → Edit.
 */
export async function POST(req, { params }) {
  const { user, error } = await requireAuth("process_sales");
  if (error) return error;
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const price = Number(body.sellingPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return Response.json({ message: "Enter a selling price above 0." }, { status: 422 });
  }

  const old = await prisma.product.findUnique({ where: { id }, select: { id: true, name: true, sellingPrice: true } });
  if (!old) return Response.json({ message: "Product not found." }, { status: 404 });
  if (old.sellingPrice > 0) {
    return Response.json({ message: `${old.name} already has a price. Ask a manager to change it in Products.`, data: old }, { status: 409 });
  }

  // Only update while still unpriced, so two tills can't overwrite each other.
  const { count } = await prisma.product.updateMany({ where: { id, sellingPrice: { lte: 0 } }, data: { sellingPrice: price } });
  if (!count) return Response.json({ message: `${old.name} was just priced on another till. Refresh and try again.` }, { status: 409 });

  await audit({
    userId: user.id, event: "price_set_at_till", type: "Product", auditableId: id,
    oldValues: { sellingPrice: old.sellingPrice }, newValues: { sellingPrice: price }, req,
  });
  return Response.json({ data: { id, sellingPrice: price } });
}
