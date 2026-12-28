import ListingTemplate from '../models/ListingTemplate.js';
import Product from '../models/Product.js';
import ServiceProduct from '../models/ServiceProduct.js';

const PRODUCT_CONDITIONS = [
  'Brand New',
  'Like New',
  'Good',
  'Fair',
  'Refurbished',
  'Mint Condition',
];

const str = (v) => String(v ?? '').trim();

function specsFromTemplate(template) {
  const out = {};
  const specs = plainDoc(template?.specifications);
  if (specs && typeof specs === 'object' && !Array.isArray(specs)) {
    for (const [k, v] of Object.entries(specs)) {
      if (str(k) && str(v)) out[str(k)] = str(v);
    }
  }
  const rows = Array.isArray(template?.productCustomSpecs)
    ? template.productCustomSpecs
    : [];
  for (const row of rows) {
    const label = str(row?.label);
    const value = str(row?.value);
    if (label && value) out[label] = value;
  }
  return out;
}

function labelRowsFromTemplate(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((r) => ({ label: str(r?.label), value: str(r?.value) }))
    .filter((r) => r.label || r.value);
}

/** Customer-facing tier values keyed by tenure, so vendor rent is never touched. */
function customerTierMap(tiers) {
  const map = new Map();
  for (const raw of Array.isArray(tiers) ? tiers : []) {
    const cfg = plainDoc(raw);
    if (!cfg) continue;
    map.set(tierKey(cfg), {
      customerRent: positiveAmount(cfg.customerRent),
      shippingCharges: positiveAmount(cfg.customerShipping),
      label: str(cfg.label),
    });
  }
  return map;
}

function applyCustomerTiers(productTiers, templateMap) {
  if (!Array.isArray(productTiers) || !templateMap.size) return productTiers;
  return productTiers.map((raw) => {
    const cfg = plainDoc(raw);
    const t = templateMap.get(tierKey(cfg));
    if (!t) return cfg;
    return {
      ...cfg,
      customerRent: t.customerRent,
      shippingCharges: t.shippingCharges,
      label: t.label || cfg.label,
    };
  });
}

/**
 * Admin-owned catalogue fields: description, specs, condition, deposit,
 * customer rent/shipping and variant names/specs. Stock, price, status and
 * vendor rent are deliberately left alone.
 */
function buildAdminOwnedPatch(product, template) {
  const patch = {};
  const set = (key, next) => {
    if (JSON.stringify(product[key]) !== JSON.stringify(next)) patch[key] = next;
  };

  set('description', String(template.description ?? ''));
  set('shortDescription', String(template.shortDescription ?? ''));
  set('brand', String(template.brand ?? ''));
  if (PRODUCT_CONDITIONS.includes(str(template.condition))) {
    set('condition', str(template.condition));
  }
  set('specifications', specsFromTemplate(template));
  set('refundableDeposit', positiveAmount(template.refundableDeposit));

  const topMap = customerTierMap(template.rentalConfigurations);
  if (Array.isArray(product.rentalConfigurations) && product.rentalConfigurations.length) {
    set('rentalConfigurations', applyCustomerTiers(product.rentalConfigurations, topMap));
  }

  // Variants are matched by position; if the count differs we cannot tell
  // which variant is which, so variant-level fields are left untouched.
  const tplVariants = Array.isArray(template.variants) ? template.variants : [];
  if (
    Array.isArray(product.variants) &&
    product.variants.length > 0 &&
    product.variants.length === tplVariants.length
  ) {
    const nextVariants = product.variants.map((raw, i) => {
      const v = plainDoc(raw);
      const tv = plainDoc(tplVariants[i]) || {};
      const own = customerTierMap(tv.rentalConfigurations);
      return {
        ...v,
        variantName: str(tv.variantName) || v.variantName,
        variantSpecs: labelRowsFromTemplate(tv.variantSpecs),
        color: str(tv.color),
        storage: str(tv.storage),
        ram: str(tv.ram),
        condition: str(tv.condition),
        rentalConfigurations: applyCustomerTiers(
          v.rentalConfigurations || [],
          own.size ? own : topMap,
        ),
      };
    });
    set('variants', nextVariants);
  }

  return patch;
}

/** Sync every vendor product created from this listing template (rental or sell). */
export async function syncVendorProductsFromListingTemplate(template) {
  if (!template?.productName) return { updated: 0 };

  const products = await Product.find({
    productName: template.productName,
    category: template.category,
    subCategory: template.subCategory,
    type: template.type,
    createdVia: 'template',
    isDeleted: { $ne: true },
  });

  let updated = 0;
  const templatePlain =
    typeof template?.toObject === 'function' ? template.toObject() : template;

  for (const product of products) {
    const productPlain = plainDoc(product);
    const vendorRent = buildProductPatchFromTemplate(productPlain, templatePlain);
    const merged = { ...productPlain, ...vendorRent.patch };
    const patch = {
      ...vendorRent.patch,
      ...buildAdminOwnedPatch(merged, templatePlain),
    };
    if (Object.keys(patch).length === 0) continue;
    await Product.updateOne({ _id: product._id }, { $set: patch });
    updated += 1;
  }
  return { updated };
}

/** Sync service products linked to a service listing template by serviceTemplateId. */
export async function syncServiceProductsFromServiceTemplate(template) {
  const t = typeof template?.toObject === 'function' ? template.toObject() : template;
  if (!t?._id) return { updated: 0 };

  const products = await ServiceProduct.find({
    serviceTemplateId: t._id,
    isDeleted: { $ne: true },
  });

  let updated = 0;
  for (const product of products) {
    const cur = plainDoc(product);
    const patch = {};
    const set = (key, next) => {
      if (JSON.stringify(cur[key]) !== JSON.stringify(next)) patch[key] = next;
    };

    if (str(t.productName)) set('productName', str(t.productName));
    set('category', str(t.category));
    set('subCategory', str(t.subCategory));
    set('description', String(t.description ?? ''));
    set('shortDescription', String(t.shortDescription ?? ''));
    set('brand', String(t.brand ?? ''));
    if (PRODUCT_CONDITIONS.includes(str(t.condition))) set('condition', str(t.condition));
    set('specifications', specsFromTemplate(t));
    set('productCustomSpecs', labelRowsFromTemplate(t.productCustomSpecs));
    set('refundableDeposit', positiveAmount(t.refundableDeposit));
    if (str(t.image)) {
      set('image', str(t.image));
      set(
        'images',
        (Array.isArray(t.images) ? t.images : []).filter(Boolean).slice(0, 10),
      );
    }

    if (Object.keys(patch).length === 0) continue;
    await ServiceProduct.updateOne({ _id: product._id }, { $set: patch });
    updated += 1;
  }
  return { updated };
}

function positiveAmount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function plainDoc(value) {
  if (!value || typeof value !== 'object') return value;
  if (typeof value.toObject === 'function') return value.toObject();
  if (value._doc && typeof value._doc === 'object') return { ...value._doc };
  return value;
}

function tierKey(cfg) {
  const unit = String(cfg?.periodUnit || 'month').toLowerCase();
  const len =
    unit === 'day' ? Number(cfg?.days || 0) : Number(cfg?.months || 0);
  return `${unit}:${len}`;
}

function collectTemplateTiers(template) {
  const top = Array.isArray(template?.rentalConfigurations)
    ? template.rentalConfigurations
    : [];
  const fromVariants = (Array.isArray(template?.variants) ? template.variants : [])
    .flatMap((v) =>
      Array.isArray(v?.rentalConfigurations) ? v.rentalConfigurations : [],
    );
  const map = new Map();
  [...top, ...fromVariants].forEach((raw) => {
    const cfg = plainDoc(raw);
    if (!cfg) return;
    const key = tierKey(cfg);
    const prev = map.get(key);
    const vendorRent = positiveAmount(cfg?.vendorRent);
    if (!prev) {
      map.set(key, { ...cfg, vendorRent });
      return;
    }
    map.set(key, {
      ...prev,
      ...cfg,
      vendorRent: vendorRent || positiveAmount(prev?.vendorRent),
    });
  });
  return map;
}

function mergeVendorRentsIntoTierList(tiers, templateTierMap) {
  if (!Array.isArray(tiers) || !templateTierMap?.size) return tiers;
  return tiers.map((raw) => {
    const cfg = plainDoc(raw);
    const key = tierKey(cfg);
    const fromTemplate = templateTierMap.get(key);
    // Listing template is the source of truth for this tenure, including 0.
    if (!fromTemplate) return cfg;
    return { ...cfg, vendorRent: positiveAmount(fromTemplate?.vendorRent) };
  });
}

function resolveProductVariant(product, line) {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  if (!variants.length) return null;
  const variantId = line?.variantId;
  const variantName = String(line?.variantName || '').trim();
  if (variantId) {
    const byId = variants.find((v) => String(v?._id || '') === String(variantId));
    if (byId) return byId;
  }
  if (variantName) {
    const byName = variants.find(
      (v) => String(v?.variantName || '').trim() === variantName,
    );
    if (byName) return byName;
  }
  if (variants.length === 1) return variants[0];
  return null;
}

function resolveTemplateVariant(template, line) {
  const variants = Array.isArray(template?.variants) ? template.variants : [];
  if (!variants.length) return null;
  const variantId = line?.variantId;
  const variantName = String(line?.variantName || '').trim();
  if (variantId) {
    const byId = variants.find((v) => String(v?._id || '') === String(variantId));
    if (byId) return byId;
  }
  if (variantName) {
    const byName = variants.find(
      (v) => String(v?.variantName || '').trim() === variantName,
    );
    if (byName) return byName;
  }
  if (variants.length === 1) return variants[0];
  return null;
}

export function resolveTemplateRefundableDeposit(template, line) {
  if (!template) return 0;
  const variant = resolveTemplateVariant(template, line);
  const variantDep = positiveAmount(variant?.refundableDeposit);
  if (variantDep) return variantDep;
  return positiveAmount(template?.refundableDeposit);
}

/** Merge admin listing-template refundableDeposit into a product snapshot (read path). */
export function enrichProductWithListingTemplateRefundableDeposit(
  product,
  template,
  line = null,
) {
  if (!product || typeof product !== 'object' || !template) return product;
  const fromTemplate = resolveTemplateRefundableDeposit(template, line);
  if (!fromTemplate) return product;

  if (!positiveAmount(product.refundableDeposit)) {
    product.refundableDeposit = fromTemplate;
  }

  const variant = resolveProductVariant(product, line);
  const templateVariant = resolveTemplateVariant(template, line);
  const variantDep = positiveAmount(templateVariant?.refundableDeposit);
  if (variant && variantDep && !positiveAmount(variant.refundableDeposit)) {
    variant.refundableDeposit = variantDep;
  }

  return product;
}

/** Merge admin listing-template vendorRent into a product snapshot (read path). */
export function enrichProductWithListingTemplateVendorRents(product, template) {
  if (!product || typeof product !== 'object' || !template) return product;
  const templateTierMap = collectTemplateTiers(template);
  if (!templateTierMap.size) return product;

  if (Array.isArray(product.rentalConfigurations)) {
    product.rentalConfigurations = mergeVendorRentsIntoTierList(
      product.rentalConfigurations,
      templateTierMap,
    );
  }
  if (Array.isArray(product.variants)) {
    product.variants = product.variants.map((variant) => {
      if (!variant || !Array.isArray(variant.rentalConfigurations)) {
        return variant;
      }
      return {
        ...variant,
        rentalConfigurations: mergeVendorRentsIntoTierList(
          variant.rentalConfigurations,
          templateTierMap,
        ),
      };
    });
  }
  return product;
}

function buildProductPatchFromTemplate(product, template) {
  const templateTierMap = collectTemplateTiers(template);
  const patch = {};
  let changed = false;
  const productPlain = plainDoc(product);

  // Media: the template's photos are what the storefront should show, so copy
  // them onto the vendor product (top-level image/images and per-variant images).
  const cleanUrls = (arr) =>
    Array.isArray(arr)
      ? arr.filter((u) => typeof u === 'string' && u.trim())
      : [];
  const tplVariants = Array.isArray(template?.variants) ? template.variants : [];
  const tplTopImages = cleanUrls(template?.images).slice(0, 10);
  const nextImages = tplTopImages.length
    ? tplTopImages
    : tplVariants.flatMap((v) => cleanUrls(v?.images)).slice(0, 10);
  const nextImage = cleanUrls([template?.image])[0] || nextImages[0] || '';
  if (
    nextImage &&
    (productPlain.image !== nextImage ||
      JSON.stringify(cleanUrls(productPlain.images)) !==
        JSON.stringify(nextImages))
  ) {
    patch.image = nextImage;
    patch.images = nextImages;
    changed = true;
  }

  if (templateTierMap.size) {
    const nextTop = mergeVendorRentsIntoTierList(
      productPlain.rentalConfigurations || [],
      templateTierMap,
    );
    const prevTop = (productPlain.rentalConfigurations || []).map(plainDoc);
    if (JSON.stringify(nextTop) !== JSON.stringify(prevTop)) {
      patch.rentalConfigurations = nextTop;
      changed = true;
    }
  }

  if (Array.isArray(productPlain.variants) && productPlain.variants.length) {
    let variantsChanged = false;
    const nextVariants = productPlain.variants.map((variant, i) => {
      let next = plainDoc(variant);
      const tplVariantImages = cleanUrls(tplVariants[i]?.images).slice(0, 10);
      if (
        tplVariantImages.length &&
        JSON.stringify(cleanUrls(next.images)) !==
          JSON.stringify(tplVariantImages)
      ) {
        next = { ...next, images: tplVariantImages };
        variantsChanged = true;
      }
      if (templateTierMap.size) {
        const prevCfgs = (next?.rentalConfigurations || []).map(plainDoc);
        const nextCfgs = mergeVendorRentsIntoTierList(prevCfgs, templateTierMap);
        if (JSON.stringify(nextCfgs) !== JSON.stringify(prevCfgs)) {
          next = { ...next, rentalConfigurations: nextCfgs };
          variantsChanged = true;
        }
      }
      return next;
    });
    if (variantsChanged) {
      patch.variants = nextVariants;
      changed = true;
    }
  }

  return { changed, patch };
}

export async function findListingTemplateForProduct(product) {
  if (!product?.productName) return null;

  return ListingTemplate.findOne({
    productName: product.productName,
    category: product.category,
    subCategory: product.subCategory,
    type: product.type,
    isActive: { $ne: false },
  })
    .sort({ updatedAt: -1 })
    .lean();
}

export async function enrichOrderProductsWithListingTemplateVendorRents(orders) {
  const list = Array.isArray(orders) ? orders : [orders];
  for (const order of list) {
    for (const line of order?.products || []) {
      const product = line?.product;
      if (!product || typeof product === 'string') continue;
      if (String(product.createdVia || '') !== 'template') continue;
      const template = await findListingTemplateForProduct(product);
      enrichProductWithListingTemplateVendorRents(product, template);
      enrichProductWithListingTemplateRefundableDeposit(product, template, line);
    }
  }
  return orders;
}
