function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function formatFa(value) {
  return new Intl.NumberFormat('fa-IR').format(Number(value) || 0);
}

function buildReportHtml(report) {
  const maxOrders = Math.max(1, ...report.dailyOrders.map(x => Number(x.orders)));
  const bars = report.dailyOrders.map(day => {
    const width = Math.round(Number(day.orders) / maxOrders * 100);
    return '<tr><td style="padding:8px;color:#526257;white-space:nowrap">' + escapeHtml(day.label) + '</td><td style="padding:8px;width:70%"><div style="height:12px;background:#edf1eb;border-radius:8px;overflow:hidden"><div style="height:12px;width:' + width + '%;background:#2c7054;border-radius:8px"></div></div></td><td style="padding:8px;text-align:left;font-weight:bold">' + formatFa(day.orders) + '</td></tr>';
  }).join('');
  const statuses = report.orderStatuses.map(x => '<tr><td style="padding:7px;border-bottom:1px solid #edf0e9">' + escapeHtml(x.status) + '</td><td style="padding:7px;border-bottom:1px solid #edf0e9;text-align:left">' + formatFa(x.count) + '</td></tr>').join('');
  const remaining = report.databaseExpiresAt ? Math.max(0, new Date(report.databaseExpiresAt).getTime() - Date.now()) : null;
  const remainingText = remaining === null ? 'نامشخص' : remaining <= 0 ? 'مهلت محاسبه‌شده به پایان رسیده' : Math.floor(remaining / 86400000) + ' روز و ' + Math.floor(remaining % 86400000 / 3600000) + ' ساعت';
  return '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;background:#f5f7f3;padding:24px;color:#24372c"><div style="max-width:680px;margin:auto;background:#fff;border:1px solid #e4e9e1;border-radius:18px;padding:24px"><h1 style="margin-top:0;color:#214b3b">گزارش سلامت و آمار بازارینو</h1><p style="color:#718077">گزارش آزمایشی در ' + escapeHtml(report.generatedAt) + '</p><h2 style="font-size:18px">سلامت سرور</h2><p>وضعیت: <b style="color:#21845b">سالم</b> · اتصال دیتابیس: برقرار · زمان پاسخ دیتابیس: ' + formatFa(report.dbLatencyMs) + ' میلی‌ثانیه</p><p>مدت فعالیت پردازه: ' + escapeHtml(report.uptime) + ' · مصرف حافظه: ' + formatFa(report.memory.rssMb) + ' مگابایت · حجم دیتابیس: ' + formatFa(report.databaseSizeMb) + ' مگابایت</p><h2 style="font-size:18px">آمار فروشگاه</h2><table style="width:100%;border-collapse:collapse"><tr><td style="padding:8px">همه محصولات</td><td style="padding:8px;text-align:left"><b>' + formatFa(report.products.total) + '</b></td></tr><tr><td style="padding:8px">محصولات فعال</td><td style="padding:8px;text-align:left"><b>' + formatFa(report.products.active) + '</b></td></tr><tr><td style="padding:8px">کل سفارش‌ها</td><td style="padding:8px;text-align:left"><b>' + formatFa(report.orders.total) + '</b></td></tr><tr><td style="padding:8px">فروش غیرلغوشده</td><td style="padding:8px;text-align:left"><b>' + formatFa(report.revenue) + ' تومان</b></td></tr></table><h2 style="font-size:18px">نمودار سفارش‌های ۷ روز اخیر</h2><table style="width:100%;border-collapse:collapse">' + bars + '</table><h2 style="font-size:18px">وضعیت سفارش‌ها</h2><table style="width:100%;border-collapse:collapse">' + statuses + '</table><h2 style="font-size:18px">مهلت دیتابیس</h2><p>زمان باقی‌مانده بر اساس شمارش فعلی پنل: <b>' + escapeHtml(remainingText) + '</b></p><p style="font-size:12px;color:#7a877e">توجه: این گزارش وضعیت لحظه‌ای زمان ارسال را نشان می‌دهد. تاریخ انقضا تخمینی است و باید با تاریخ رسمی نمایش‌داده‌شده در Render تطبیق داده شود.</p></div></div>';
}

function attachMonitoringRoutes({ app, pool, adminOnly }) {
  async function collectReport() {
    const started = Date.now();
    const [products, orders, revenue, statuses, daily, meta, size] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE active=TRUE)::int AS active FROM products'),
      pool.query('SELECT COUNT(*)::int AS total FROM orders'),
      pool.query("SELECT COALESCE(SUM(total),0)::numeric AS total FROM orders WHERE status <> 'لغو شده'"),
      pool.query('SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status ORDER BY status'),
      pool.query("SELECT to_char(d::date, 'YYYY-MM-DD') AS day, to_char(d::date, 'DD Mon') AS label, COUNT(o.id)::int AS orders FROM generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day') d LEFT JOIN orders o ON o.created_at::date=d::date GROUP BY d ORDER BY d"),
      pool.query("SELECT database_created_at, database_created_at + INTERVAL '30 days' AS expires_at FROM site_meta WHERE id=1"),
      pool.query('SELECT pg_database_size(current_database())::bigint AS bytes')
    ]);
    const metaRow = meta.rows[0] || {};
    const memory = process.memoryUsage();
    const uptimeSeconds = Math.floor(process.uptime());
    const days = Math.floor(uptimeSeconds / 86400), hours = Math.floor(uptimeSeconds % 86400 / 3600), minutes = Math.floor(uptimeSeconds % 3600 / 60);
    return {
      status: 'healthy',
      generatedAt: new Date().toLocaleString('fa-IR'),
      dbLatencyMs: Date.now() - started,
      uptime: days + ' روز، ' + hours + ' ساعت، ' + minutes + ' دقیقه',
      memory: { rssMb: Math.round(memory.rss / 1048576), heapUsedMb: Math.round(memory.heapUsed / 1048576) },
      databaseSizeMb: Math.round(Number(size.rows[0].bytes) / 1048576 * 100) / 100,
      products: products.rows[0],
      orders: orders.rows[0],
      revenue: Number(revenue.rows[0].total),
      orderStatuses: statuses.rows,
      dailyOrders: daily.rows,
      databaseCreatedAt: metaRow.database_created_at || null,
      databaseExpiresAt: metaRow.expires_at || null
    };
  }

  app.get('/api/admin/monitoring', adminOnly, async (req, res) => {
    try { res.json(await collectReport()); }
    catch (error) { console.error('Monitoring report failed:', error.message); res.status(503).json({ error: 'گرفتن گزارش سلامت سرور ممکن نشد.' }); }
  });

  app.post('/api/admin/test-report', adminOnly, async (req, res) => {
    try {
      if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) return res.status(503).json({ error: 'تنظیمات ارسال ایمیل کامل نیست.' });
      const { rows } = await pool.query('SELECT alert_email FROM site_meta WHERE id=1');
      const to = rows[0] && rows[0].alert_email;
      if (!to) return res.status(400).json({ error: 'ایمیل دریافت گزارش تنظیم نشده است.' });
      const report = await collectReport();
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.RESEND_FROM_EMAIL,
          to: [to],
          subject: 'گزارش تست بازارینو | سلامت سرور و آمار فروشگاه',
          html: buildReportHtml(report)
        })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('Resend test report failed:', response.status, result);
        return res.status(502).json({ error: result.message || 'سرویس ایمیل ارسال را نپذیرفت. تنظیمات فرستنده و کلید را بررسی کنید.' });
      }
      res.json({ ok: true, sentTo: to, report, emailId: result.id || null });
    } catch (error) {
      console.error('Test report failed:', error.message);
      res.status(503).json({ error: 'گزارش ساخته شدنی یا ارسال‌شدنی نبود: ' + error.message });
    }
  });
}

module.exports = attachMonitoringRoutes;
