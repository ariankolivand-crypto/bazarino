const crypto = require('crypto');

module.exports = function registerPayments({ app, pool, marketplace, adminOnly }) {
  const bankCardNumber = '6219861835310680';
  const sandbox = process.env.ZARINPAL_SANDBOX !== 'false';
  const apiBase = sandbox ? 'https://sandbox.zarinpal.com' : 'https://payment.zarinpal.com';
  const payBase = sandbox ? 'https://sandbox.zarinpal.com/pg/StartPay/' : 'https://www.zarinpal.com/pg/StartPay/';
  const merchantId = process.env.ZARINPAL_MERCHANT_ID;
  const baseUrl = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://bazarino-hl8b.onrender.com').replace(/\/$/, '');

  async function init() {
    await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid'");
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_authority TEXT');
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_ref TEXT');
    await pool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_gateway TEXT');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_authority_unique ON orders(payment_authority) WHERE payment_authority IS NOT NULL');
  }

  async function releaseOrder(orderId, statusText) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const changed = await client.query(
        "UPDATE orders SET payment_status='failed', status=$2 WHERE id=$1 AND payment_status='pending' RETURNING items",
        [orderId, statusText]
      );
      if (changed.rowCount) {
        for (const item of changed.rows[0].items || []) {
          await client.query('UPDATE products SET stock=stock+$1 WHERE id=$2', [Number(item.quantity) || 0, item.id]);
        }
      }
      await client.query('COMMIT');
      return Boolean(changed.rowCount);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function releaseExpired() {
    const { rows } = await pool.query(
      "SELECT id FROM orders WHERE payment_status='pending' AND ((payment_gateway='zarinpal' AND created_at < NOW() - INTERVAL '30 minutes') OR (payment_gateway='bank_transfer' AND created_at < NOW() - INTERVAL '24 hours')) ORDER BY id LIMIT 100"
    );
    for (const order of rows) await releaseOrder(order.id, 'پرداخت منقضی شد');
  }

  app.get('/api/payments/config', (req, res) => {
    res.json({ provider: 'زرین‌پال', configured: Boolean(merchantId), sandbox });
  });

  app.post('/api/payments/bank-transfer', async (req, res) => {
    const { customer, phone, address, items } = req.body || {};
    if (!customer || !phone || !address || !Array.isArray(items) || !items.length || items.length > 30) {
      return res.status(400).json({ error: 'اطلاعات سفارش کامل نیست.' });
    }
    if (String(customer).length > 120 || String(phone).length > 30 || String(address).length > 1000) {
      return res.status(400).json({ error: 'اطلاعات سفارش بیش از حد مجاز است.' });
    }
    await releaseExpired();
    const client = await pool.connect();
    let orderId, total;
    try {
      await client.query('BEGIN');
      const quantities = new Map();
      for (const item of items) {
        const id = String(item.id || '');
        const quantity = Math.max(1, Math.min(20, Number(item.quantity) || 1));
        quantities.set(id, (quantities.get(id) || 0) + quantity);
      }
      const clean = [];
      total = 0;
      for (const [id, quantity] of quantities) {
        const found = await client.query(
          "SELECT id,title,price,discount_price,flash_ends_at,stock FROM products WHERE id=$1 AND active=TRUE AND moderation_status='approved' FOR UPDATE",
          [id]
        );
        if (!found.rowCount || Number(found.rows[0].stock) < quantity) throw new Error('موجودی یکی از محصولات کافی نیست.');
        const product = found.rows[0];
        const unitPrice = product.discount_price && product.flash_ends_at && new Date(product.flash_ends_at) > new Date()
          ? Math.min(Number(product.price), Number(product.discount_price)) : Number(product.price);
        if (!Number.isSafeInteger(unitPrice) || unitPrice < 0) throw new Error('قیمت یکی از محصولات معتبر نیست.');
        total += unitPrice * quantity;
        clean.push({ id: product.id, title: product.title, price: unitPrice, quantity });
        await client.query('UPDATE products SET stock=stock-$1 WHERE id=$2', [quantity, id]);
      }
      if (!Number.isSafeInteger(total) || total < 1) throw new Error('مبلغ سفارش معتبر نیست.');
      const order = await client.query(
        "INSERT INTO orders(customer,phone,address,items,total,status,payment_status,payment_gateway) VALUES($1,$2,$3,$4,$5,'در انتظار تأیید واریز','pending','bank_transfer') RETURNING id",
        [String(customer).trim(), String(phone).trim(), String(address).trim(), JSON.stringify(clean), total]
      );
      orderId = order.rows[0].id;
      await client.query('COMMIT');
      res.status(201).json({ ok: true, orderId, total, cardNumber: bankCardNumber, paymentMethod: 'کارت‌به‌کارت' });
    } catch (error) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: error.message || 'ثبت سفارش ناموفق بود.' });
    } finally {
      client.release();
    }
  });

  app.post('/api/admin/orders/:id/confirm-transfer', adminOnly, async (req, res) => {
    const result = await pool.query(
      "UPDATE orders SET payment_status='paid', status='جدید' WHERE id=$1 AND payment_gateway='bank_transfer' AND payment_status='pending' RETURNING id,phone",
      [req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'سفارش کارت‌به‌کارتِ در انتظار تأیید پیدا نشد.' });
    if (marketplace?.notify) {
      try { await marketplace.notify(result.rows[0].phone, 'واریز سفارش تأیید شد', 'پرداخت کارت‌به‌کارت سفارش شماره ' + result.rows[0].id + ' تأیید شد.'); }
      catch (error) { console.error('Transfer confirmation notification failed:', error.message); }
    }
    res.json({ ok: true, orderId: result.rows[0].id });
  });

  app.post('/api/payments/zarinpal/request', async (req, res) => {
    if (!merchantId) return res.status(503).json({ error: 'درگاه هنوز پیکربندی نشده است. شناسه پذیرنده باید در تنظیمات امن سرور ثبت شود.' });
    const { customer, phone, address, items } = req.body || {};
    if (!customer || !phone || !address || !Array.isArray(items) || !items.length || items.length > 30) {
      return res.status(400).json({ error: 'اطلاعات سفارش کامل نیست.' });
    }
    if (String(customer).length > 120 || String(phone).length > 30 || String(address).length > 1000) {
      return res.status(400).json({ error: 'اطلاعات سفارش بیش از حد مجاز است.' });
    }

    await releaseExpired();
    const client = await pool.connect();
    let orderId, total;
    try {
      await client.query('BEGIN');
      const clean = [];
      total = 0;
      const quantities = new Map();
      for (const item of items) {
        const id = String(item.id || '');
        const quantity = Math.max(1, Math.min(20, Number(item.quantity) || 1));
        quantities.set(id, (quantities.get(id) || 0) + quantity);
      }
      for (const [id, quantity] of quantities) {
        const productResult = await client.query(
          "SELECT id,title,price,discount_price,flash_ends_at,stock FROM products WHERE id=$1 AND active=TRUE AND moderation_status='approved' FOR UPDATE",
          [id]
        );
        if (!productResult.rowCount || productResult.rows[0].stock < quantity) throw new Error('موجودی یکی از محصولات کافی نیست.');
        const product = productResult.rows[0];
        const unitPrice = product.discount_price && product.flash_ends_at && new Date(product.flash_ends_at) > new Date()
          ? Math.min(Number(product.price), Number(product.discount_price)) : Number(product.price);
        if (!Number.isSafeInteger(unitPrice) || unitPrice < 0) throw new Error('قیمت یکی از محصولات معتبر نیست.');
        total += unitPrice * quantity;
        clean.push({ id: product.id, title: product.title, price: unitPrice, quantity });
        await client.query('UPDATE products SET stock=stock-$1 WHERE id=$2', [quantity, id]);
      }
      if (!Number.isSafeInteger(total) || total < 100) throw new Error('مبلغ سفارش برای پرداخت معتبر نیست.');
      const order = await client.query(
        "INSERT INTO orders(customer,phone,address,items,total,status,payment_status,payment_gateway) VALUES($1,$2,$3,$4,$5,'در انتظار پرداخت','pending','zarinpal') RETURNING id",
        [String(customer).trim(), String(phone).trim(), String(address).trim(), JSON.stringify(clean), total]
      );
      orderId = order.rows[0].id;
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(400).json({ error: error.message || 'ساخت سفارش ناموفق بود.' });
    }
    client.release();

    try {
      const amountRial = total * 10;
      if (!Number.isSafeInteger(amountRial)) throw new Error('مبلغ سفارش بیش از محدوده مجاز است.');
      const response = await fetch(apiBase + '/pg/v4/payment/request.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          merchant_id: merchantId,
          amount: amountRial,
          callback_url: baseUrl + '/api/payments/zarinpal/verify',
          description: 'پرداخت سفارش بازارینو شماره ' + orderId,
          metadata: { mobile: String(phone).trim(), order_id: String(orderId) }
        }),
        signal: AbortSignal.timeout(15000)
      });
      const result = await response.json();
      const authority = result && result.data && result.data.authority;
      if (!response.ok || !authority || result.data.code !== 100) {
        console.error('Zarinpal request rejected:', JSON.stringify(result).slice(0, 1000));
        await releaseOrder(orderId, 'خطا در ایجاد پرداخت');
        return res.status(502).json({ error: result?.errors?.message || 'درخواست پرداخت از زرین‌پال ناموفق بود.' });
      }
      await pool.query("UPDATE orders SET payment_authority=$1 WHERE id=$2 AND payment_status='pending'", [authority, orderId]);
      res.status(201).json({ ok: true, orderId, paymentUrl: payBase + encodeURIComponent(authority) });
    } catch (error) {
      console.error('Zarinpal request error:', error.message);
      await releaseOrder(orderId, 'خطا در ایجاد پرداخت');
      res.status(502).json({ error: 'اتصال به درگاه پرداخت برقرار نشد. موجودی به سبد فروش برگشت.' });
    }
  });

  app.get('/api/payments/zarinpal/verify', async (req, res) => {
    const authority = String(req.query.Authority || '');
    const status = String(req.query.Status || '');
    if (!authority || authority.length > 64) return res.redirect('/?payment=invalid');
    const found = await pool.query('SELECT id,total,payment_status FROM orders WHERE payment_authority=$1', [authority]);
    if (!found.rowCount) return res.redirect('/?payment=notfound');
    const order = found.rows[0];
    if (order.payment_status === 'paid') return res.redirect('/?payment=success&orderId=' + encodeURIComponent(order.id));
    if (status !== 'OK') {
      await releaseOrder(order.id, 'پرداخت لغو شد');
      return res.redirect('/?payment=cancelled&orderId=' + encodeURIComponent(order.id));
    }
    if (!merchantId) return res.redirect('/?payment=configuration');
    try {
      const response = await fetch(apiBase + '/pg/v4/payment/verify.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ merchant_id: merchantId, amount: Number(order.total) * 10, authority }),
        signal: AbortSignal.timeout(15000)
      });
      const result = await response.json();
      const code = Number(result?.data?.code);
      if (!response.ok || (code !== 100 && code !== 101)) {
        console.error('Zarinpal verification failed:', JSON.stringify(result).slice(0, 1000));
        await releaseOrder(order.id, 'پرداخت تأیید نشد');
        return res.redirect('/?payment=failed&orderId=' + encodeURIComponent(order.id));
      }
      const refId = String(result.data.ref_id || '');
      const updated = await pool.query(
        "UPDATE orders SET payment_status='paid',status='جدید',payment_ref=$2 WHERE id=$1 AND payment_status='pending' RETURNING id,phone",
        [order.id, refId]
      );
      if (updated.rowCount && marketplace?.notify) {
        try { await marketplace.notify(updated.rows[0].phone, 'پرداخت موفق بازارینو', 'پرداخت سفارش شماره ' + updated.rows[0].id + ' با موفقیت تأیید شد.'); }
        catch (error) { console.error('Payment notification failed:', error.message); }
      }
      return res.redirect('/?payment=success&orderId=' + encodeURIComponent(order.id));
    } catch (error) {
      console.error('Zarinpal verify error:', error.message);
      return res.redirect('/?payment=verify-error&orderId=' + encodeURIComponent(order.id));
    }
  });

  return { ready: init() };
};
