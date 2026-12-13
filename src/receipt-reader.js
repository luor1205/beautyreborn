/* Reads a supplier receipt (photo or PDF) with Claude and returns what is on
   it in the shape the order form uses. Nothing is saved here: the form shows
   the result for checking before the order is received.

   Needs ANTHROPIC_API_KEY in the environment. Without it the app works as
   before and the "Read this receipt" button explains what to set.
   BR_RECEIPT_READER=fake returns a made-up receipt instead of calling the API,
   for the UI tests. */

import Anthropic from '@anthropic-ai/sdk';
import { EXPENSE_CATEGORIES } from '../public/js/categories.js';

const MODEL = 'claude-opus-5-5';
const READABLE = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'application/pdf': 'document',
};
// The API takes base64 images up to about 5 MB; the browser shrinks photos before upload.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024 * 0.74;

const fake = process.env.BR_RECEIPT_READER === 'fake';
const client = !fake && process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

export const readerAvailable = () => fake || !!client;

const nullable = (type) => ({ anyOf: [{ type }, { type: 'null' }] });

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['supplier', 'order_date', 'reference', 'lines', 'discount_cents', 'tax_cents', 'shipping_cents', 'total_cents', 'notes'],
  properties: {
    supplier: { type: 'string', description: 'The business that sold the items. Empty if not shown.' },
    order_date: { type: 'string', description: 'Date of the receipt as YYYY-MM-DD. Empty if not shown.' },
    reference: { type: 'string', description: 'Invoice, order or receipt number. Empty if not shown.' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['description', 'kind', 'product_id', 'quantity', 'line_total_cents', 'pack_name', 'pack_size', 'unit', 'category'],
        properties: {
          description: { type: 'string', description: 'The item as printed, tidied into a readable product name.' },
          kind: { type: 'string', enum: ['stock', 'expense'] },
          product_id: { ...nullable('integer'), description: 'id from the product list when the line is clearly that product, otherwise null.' },
          quantity: { type: 'number', description: 'How many packs (bottles, boxes, jars...) arrived on this line.' },
          line_total_cents: { type: 'integer', description: 'The line total in cents, after any discount printed on that line.' },
          pack_name: { type: 'string', description: 'For a new stock product: what one unit comes in, e.g. bottle, box, jar, tube. Empty otherwise.' },
          pack_size: { type: 'number', description: 'For a new stock product: the amount in each pack, e.g. 50 for a 50 ml jar or 10 for a box of 10. 1 if unknown.' },
          unit: { type: 'string', description: 'For a new stock product: the unit used in treatments, e.g. ml, g, piece. Empty if unknown.' },
          category: { type: 'string', description: 'For a new stock product: its product category. For an expense: one of the expense categories. Empty for a line matched to an existing product.' },
        },
      },
    },
    discount_cents: { type: 'integer', description: 'Order-level discount in cents, as a positive number. 0 if none.' },
    tax_cents: { type: 'integer' },
    shipping_cents: { type: 'integer', description: 'Shipping, delivery or handling charges in cents.' },
    total_cents: { type: 'integer', description: 'The grand total printed on the receipt, in cents.' },
    notes: { type: 'string', description: 'Anything unclear or unreadable that the owner should check, in one or two short sentences. Empty if all clear.' },
  },
};

const SYSTEM = `You read supplier receipts and invoices for a small skin care studio so the owner can enter them as a stock delivery.

Each line is either "stock" (product the studio keeps on its shelves: skin care products used in treatments or sold to clients, and consumables it tracks such as sheet masks or gloves) or "expense" (anything else on the receipt: equipment, cleaning supplies, office items, fees).

Match a stock line to the product list only when it is clearly the same product; a different size is a different product. For a line with no match, describe how it comes: a "Hydrating Cream 500ml" is pack_name "bottle", pack_size 500, unit "ml"; a "Sheet masks 10 pack" is "box", 10, "piece".

When the owner's earlier choices list the same item, follow them: the same kind, and the same product or expense category.

Give each new product a category: reuse one of the studio's product categories when it fits, otherwise a short new one in the same style (e.g. Serum, Mask, Cleanser). Give each expense line one of these categories: ${EXPENSE_CATEGORIES.join(', ')}.

Money is in cents. Line totals are what the line costs in total, not the unit price. Copy figures exactly as printed; if something cannot be read, give your best reading and say so in notes. Do not invent lines.`;

function productList(products) {
  if (!products.length) return 'The studio has no products yet.';
  const categories = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();
  return 'Products the studio already stocks (id: name, how it comes):\n' + products
    .map((p) => `${p.id}: ${p.name} (${p.pack_size > 1 ? `${p.pack_name || 'pack'} of ${p.pack_size} ${p.unit}` : p.pack_name || p.unit})`)
    .join('\n') + (categories.length ? `\n\nThe studio's product categories: ${categories.join(', ')}` : '');
}

const keyOf = (text) => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');

function choiceList(choices, products) {
  if (!choices.length) return '';
  const names = new Map(products.map((p) => [p.id, p.name]));
  return '\n\nThe owner\'s earlier choices for items on past receipts:\n' + choices
    .map((c) => `"${c.text}": ${c.kind === 'expense' ? `expense (${c.category || 'Supplies'})` : `stock, product ${c.product_id} (${names.get(c.product_id)})`}`)
    .join('\n');
}

/** An item read exactly as before comes back as the owner chose last time, and says so. */
function applyChoices(reading, choices) {
  const byKey = new Map(choices.map((c) => [keyOf(c.text), c]));
  for (const line of reading.lines || []) {
    const c = byKey.get(keyOf(line.description));
    if (!c) continue;
    line.kind = c.kind;
    line.product_id = c.product_id;
    line.category = c.category;
    line.remembered = true;
  }
  return reading;
}

function fakeReading(products) {
  const p = products[0];
  return {
    supplier: 'Sample Supply Co', order_date: '2026-11-02', reference: 'INV-0001',
    lines: [
      { description: p?.name || 'Sample Serum', kind: 'stock', product_id: p?.id ?? null, quantity: 2, line_total_cents: 5000, pack_name: '', pack_size: 1, unit: '', category: '' },
      { description: 'Peptide Eye Cream 50ml', kind: 'stock', product_id: null, quantity: 1, line_total_cents: 4200, pack_name: 'jar', pack_size: 50, unit: 'ml', category: 'Eye care' },
      { description: 'Spatulas', kind: 'expense', product_id: null, quantity: 1, line_total_cents: 800, pack_name: '', pack_size: 1, unit: '', category: 'Equipment' },
    ],
    discount_cents: 0, tax_cents: 825, shipping_cents: 1000, total_cents: 11825, notes: '',
  };
}

class ReaderError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

/**
 * @param {Buffer} data the file
 * @param {string} mime its type
 * @param {Array} products the studio's products, to match lines against
 * @param {Array} choices what the owner chose for items on past receipts
 */
export async function readReceipt(data, mime, products, choices = []) {
  if (fake) {
    // Long enough for the interface's "reading" banner to be seen and tested.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return applyChoices(fakeReading(products), choices);
  }
  if (!client) {
    throw new ReaderError('Reading receipts needs an Anthropic API key. Set ANTHROPIC_API_KEY where the app runs, then restart it.', 503);
  }
  const kind = READABLE[mime];
  if (!kind) throw new ReaderError('This file type cannot be read automatically. Use a JPEG or PNG photo, or a PDF.', 400);
  if (kind === 'image' && data.length > MAX_IMAGE_BYTES) {
    throw new ReaderError('This photo is too large to read. Take it again, or upload a smaller copy.', 400);
  }

  const file = { type: kind, source: { type: 'base64', media_type: mime, data: data.toString('base64') } };
  let response;
  try {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // If a safety check declines the request, the API retries it on a fallback model.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [file, { type: 'text', text: `${productList(products)}${choiceList(choices, products)}\n\nRead this receipt.` }],
      }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new ReaderError('The Anthropic API key was not accepted. Check ANTHROPIC_API_KEY.', 503);
    if (err instanceof Anthropic.RateLimitError) throw new ReaderError('Too many receipts read at once. Try again in a minute.', 503);
    if (err instanceof Anthropic.BadRequestError) throw new ReaderError(`The receipt could not be sent for reading: ${err.message}`, 400);
    if (err instanceof Anthropic.APIError) throw new ReaderError(`Reading the receipt failed (${err.status ?? 'no response'}). Try again.`);
    throw err;
  }

  if (response.stop_reason === 'refusal') throw new ReaderError('This receipt could not be read. Enter it by hand.', 422);
  if (response.stop_reason === 'max_tokens') throw new ReaderError('This receipt is too long to read in one go. Enter it by hand, or split it.', 422);
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let reading;
  try {
    reading = JSON.parse(text);
  } catch {
    throw new ReaderError('The reading came back incomplete. Try again.');
  }
  return applyChoices(reading, choices);
}
