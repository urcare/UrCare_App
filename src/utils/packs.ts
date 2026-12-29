import { PackOption, Product } from '../types';

/** The pack shown first, the same one urcare.org shows: the pack marked
 *  default (3 months for the medicines), else the first one in stock (1 month
 *  for the kits). Null when the product has no pack in stock. */
export function defaultPack(product: Product): PackOption | null {
  const available = (product.packOptions || []).filter((p) => p.inStock);
  return available.find((p) => p.isDefault) || available[0] || null;
}
