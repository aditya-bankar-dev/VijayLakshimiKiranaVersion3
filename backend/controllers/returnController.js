const crypto = require('crypto');
const db = require('../config/db');
const { AppError, asyncHandler, round2 } = require('../utils/helpers');
const audit = require('../utils/audit');

// POST /api/sales/:id/return  { items:[{sale_item_id, quantity, restock?}], reason?, refund_method? }
// Refund = price of the returned goods minus the same share of any bill discount. Goods go back on the shelf unless restock:false (damaged).
exports.create = asyncHandler(async (req, res) => {
  const { items, reason } = req.body, method = req.body.refund_method || 'cash';
  if (!Array.isArray(items) || !items.length) throw new AppError('Select at least one item to return');
  if (!['cash', 'upi', 'card'].includes(method)) throw new AppError('Invalid refund method');
  const want = new Map();
  for (const it of items) { const q = Number(it.quantity), k = Number(it.sale_item_id); if (!(q > 0)) throw new AppError('Return quantity must be greater than 0'); want.set(k, { q: round2((want.get(k)?.q || 0) + q), restock: it.restock !== false }); }
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[s]] = await conn.execute('SELECT * FROM sales WHERE id=? FOR UPDATE', [req.params.id]);
    if (!s) throw new AppError('Sale not found', 404); if (s.status === 'cancelled') throw new AppError('This sale is cancelled', 409);
    const [rows] = await conn.execute('SELECT si.*, COALESCE((SELECT SUM(r.quantity) FROM sale_return_items r WHERE r.sale_item_id=si.id),0) returned FROM sale_items si WHERE si.sale_id=? ORDER BY si.product_id', [s.id]);
    const byId = new Map(rows.map(r => [r.id, r])), ratio = s.subtotal > 0 ? s.grand_total / s.subtotal : 1; let refund = 0; const lines = [];
    for (const [id, w] of want) {
      const it = byId.get(id); if (!it) throw new AppError('Item does not belong to this sale');
      const left = round2(it.quantity - it.returned); if (w.q > left + 1e-9) throw new AppError(`Cannot return more than purchased (${left} left to return)`);
      const line = round2(it.unit_price * w.q); refund += line * ratio;
      lines.push({ it, q: w.q, line, gst: round2(it.gst_amount * w.q / it.quantity * ratio), cost: w.restock ? round2(it.purchase_price * w.q) : 0, restock: w.restock });
    }
    refund = round2(refund);
    const [r] = await conn.execute('INSERT INTO sale_returns(return_no,sale_id,reason,refund_amount,refund_method,created_by) VALUES (?,?,?,?,?,?)', [crypto.randomUUID().slice(0, 30), s.id, reason || null, refund, method, req.user.id]);
    const retNo = `RET-${String(r.insertId).padStart(6, '0')}`; await conn.execute('UPDATE sale_returns SET return_no=? WHERE id=?', [retNo, r.insertId]);
    for (const l of lines.sort((a, b) => a.it.product_id - b.it.product_id)) {
      await conn.execute('INSERT INTO sale_return_items(return_id,sale_item_id,product_id,quantity,line_amount,gst_amount,cost,restocked) VALUES (?,?,?,?,?,?,?,?)', [r.insertId, l.it.id, l.it.product_id, l.q, l.line, l.gst, l.cost, l.restock ? 1 : 0]);
      if (l.restock) {
        const [[p]] = await conn.execute('SELECT quantity FROM products WHERE id=? FOR UPDATE', [l.it.product_id]), after = round2(p.quantity + l.q);
        await conn.execute('UPDATE products SET quantity=? WHERE id=?', [after, l.it.product_id]);
        await conn.execute("INSERT INTO stock_movements(product_id,type,quantity,balance_after,reference_type,reference_id,note,created_by) VALUES (?,'return',?,?,'sale_return',?,?,?)", [l.it.product_id, l.q, after, r.insertId, retNo, req.user.id]);
      }
    }
    if (s.customer_id) {
      const [[st]] = await conn.execute("SELECT setting_value v FROM store_settings WHERE setting_key='loyalty_points_per_100'");
      await conn.execute('UPDATE customers SET total_spent=GREATEST(total_spent-?,0), loyalty_points=GREATEST(CAST(loyalty_points AS SIGNED)-?,0) WHERE id=?', [refund, Math.floor(refund / 100) * Number(st?.v || 1), s.customer_id]);
    }
    const all = rows.every(x => x.returned + (want.get(x.id)?.q || 0) >= x.quantity - 1e-9);
    if (all) await conn.execute("UPDATE sales SET status='refunded' WHERE id=?", [s.id]);
    await conn.commit(); audit(req, 'return_sale', 'sale', s.id, { return_no: retNo, refund });
    res.status(201).json({ success: true, id: r.insertId, return_no: retNo, refund_amount: refund, sale_status: all ? 'refunded' : s.status });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
});

exports.list = asyncHandler(async (req, res) => {
  const w = [], v = []; if (req.query.from) { w.push('DATE(r.created_at)>=?'); v.push(req.query.from); } if (req.query.to) { w.push('DATE(r.created_at)<=?'); v.push(req.query.to); }
  const [rows] = await db.query(`SELECT r.*, s.invoice_no, u.name created_by_name FROM sale_returns r JOIN sales s ON s.id=r.sale_id JOIN users u ON u.id=r.created_by ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY r.id DESC LIMIT 200`, v);
  res.json({ success: true, data: rows });
});
