const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const clean = (value, max = 200) => String(value ?? "").trim().slice(0, max);
const id = () => crypto.randomUUID();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
      let response;
      try {
        if (url.pathname === "/api/health" && request.method === "GET") {
          response = json({ ok: true, service: "KenaMall API", stage: "mpesa-checkout", payments: mpesaConfigured(env) ? "configured" : "not-configured" });
        } else if (url.pathname === "/api/products" && request.method === "GET") {
          const category = clean(url.searchParams.get("category"), 80);
          const search = clean(url.searchParams.get("q"), 100);
          let query = "SELECT p.id,p.name,p.description,p.category,p.price_kes,p.stock_quantity,p.image_url,p.brand,p.model,p.warranty,s.business_name AS seller_name,s.county,s.town FROM products p JOIN sellers s ON s.id=p.seller_id WHERE p.status='approved' AND s.status='active' AND p.stock_quantity>0";
          const params = [];
          if (category) { query += " AND p.category = ?"; params.push(category); }
          if (search) { query += " AND (p.name LIKE ? OR p.description LIKE ? OR p.brand LIKE ?)"; params.push(`%${search}%`,`%${search}%`,`%${search}%`); }
          query += " ORDER BY p.created_at DESC LIMIT 100";
          const result = await env.DB.prepare(query).bind(...params).all();
          response = json({ products: result.results || [], count: (result.results || []).length });
        } else if (url.pathname === "/api/orders" && request.method === "POST") {
          const body = await request.json();
          const full_name = clean(body.full_name, 120);
          const phone = normalizeKenyanPhone(body.phone);
          const email = clean(body.email, 160).toLowerCase();
          const county = clean(body.county, 80);
          const delivery_address = clean(body.delivery_address, 240);
          const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
          if (!full_name || !phone || !county || !delivery_address || !items.length) {
            response = json({ error: "Enter your name, valid Kenyan phone, county, delivery address and at least one item." }, 400);
          } else if (!mpesaConfigured(env)) {
            response = json({ error: "M-Pesa checkout is not configured on the server yet. Your order has not been placed." }, 503);
          } else {
            const quantities = new Map();
            for (const item of items) {
              const productId = clean(item.product_id, 80);
              const qty = Number(item.quantity);
              if (!productId || !Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error("Invalid cart item");
              quantities.set(productId, (quantities.get(productId) || 0) + qty);
            }
            const ids = [...quantities.keys()];
            const placeholders = ids.map(() => "?").join(",");
            const found = await env.DB.prepare("SELECT p.id,p.name,p.price_kes,p.stock_quantity,p.seller_id FROM products p JOIN sellers s ON s.id=p.seller_id WHERE p.id IN ("+placeholders+") AND p.status='approved' AND s.status='active'").bind(...ids).all();
            const products = new Map((found.results || []).map(p => [p.id,p]));
            let total = 0;
            const orderItems = [];
            for (const [productId, qty] of quantities) {
              const p = products.get(productId);
              if (!p || p.stock_quantity < qty) throw new Error("One or more products are no longer available in the requested quantity. Please refresh your cart.");
              total += p.price_kes * qty;
              orderItems.push({ product_id:p.id, seller_id:p.seller_id, product_name:p.name, unit_price_kes:p.price_kes, quantity:qty });
            }
            if (!Number.isSafeInteger(total) || total <= 0) throw new Error("Invalid order total");
            const customerId = id(), orderId = id(), attemptId = id();
            const statements = [
              env.DB.prepare("INSERT INTO customers (id,full_name,phone,email) VALUES (?,?,?,?)").bind(customerId,full_name,phone,email || null),
              env.DB.prepare("INSERT INTO orders (id,customer_id,total_kes,status,delivery_address,county) VALUES (?,?,?,'awaiting_payment',?,?)").bind(orderId,customerId,total,delivery_address,county),
              ...orderItems.map(p => env.DB.prepare("INSERT INTO order_items (id,order_id,product_id,seller_id,product_name,unit_price_kes,quantity) VALUES (?,?,?,?,?,?,?)").bind(id(),orderId,p.product_id,p.seller_id,p.product_name,p.unit_price_kes,p.quantity)),
              ...orderItems.map(p => env.DB.prepare("UPDATE products SET stock_quantity=stock_quantity-?, updated_at=datetime('now') WHERE id=? AND stock_quantity>=?").bind(p.quantity,p.product_id,p.quantity)),
              env.DB.prepare("INSERT INTO payment_attempts (id,order_id,provider,amount_kes,phone,status) VALUES (?,?,'mpesa',?,?,'pending')").bind(attemptId,orderId,total,phone)
            ];
            await env.DB.batch(statements);
            try {
              const stk = await initiateMpesaStk(env, { orderId, total, phone });
              if (!stk.CheckoutRequestID || String(stk.ResponseCode) !== "0") throw new Error(stk.errorMessage || stk.ResponseDescription || "Safaricom did not accept the payment request");
              await env.DB.prepare("UPDATE payment_attempts SET merchant_request_id=?,checkout_request_id=?,updated_at=datetime('now') WHERE id=?")
                .bind(stk.MerchantRequestID || null,stk.CheckoutRequestID,attemptId).run();
              response = json({ ok:true, order_id:orderId, total_kes:total, status:"payment_pending", checkout_request_id:stk.CheckoutRequestID, message:"M-Pesa payment prompt sent. Enter your PIN on your phone; never share it with anyone." }, 201);
            } catch (paymentError) {
              await env.DB.batch([
                env.DB.prepare("UPDATE payment_attempts SET status='failed',updated_at=datetime('now') WHERE id=? AND status='pending'").bind(attemptId),
                env.DB.prepare("UPDATE orders SET status='payment_failed',updated_at=datetime('now') WHERE id=?").bind(orderId),
                ...orderItems.map(p => env.DB.prepare("UPDATE products SET stock_quantity=stock_quantity+?,updated_at=datetime('now') WHERE id=?").bind(p.quantity,p.product_id))
              ]);
              throw paymentError;
            }
          }
        } else if (url.pathname === "/api/payments/mpesa/callback" && request.method === "POST") {
          const payload = await request.json();
          const callback = payload?.Body?.stkCallback;
          if (callback?.CheckoutRequestID) {
            const attempt = await env.DB.prepare("SELECT id,order_id,status FROM payment_attempts WHERE checkout_request_id=? AND provider='mpesa'").bind(callback.CheckoutRequestID).first();
            if (attempt && attempt.status === "pending") {
              const resultCode = String(callback.ResultCode ?? "");
              if (resultCode === "0") {
                const metadata = callback.CallbackMetadata?.Item || [];
                const getItem = name => metadata.find(x => x.Name === name)?.Value;
                const receipt = clean(getItem("MpesaReceiptNumber"), 40);
                const paidAmount = Number(getItem("Amount"));
                const paidPhone = normalizeKenyanPhone(String(getItem("PhoneNumber") || ""));
                const expected = await env.DB.prepare("SELECT total_kes FROM orders WHERE id=?").bind(attempt.order_id).first();
                if (expected && paidAmount === expected.total_kes && paidPhone) {
                  await env.DB.batch([
                    env.DB.prepare("UPDATE payment_attempts SET status='success',result_code='0',mpesa_receipt_number=?,updated_at=datetime('now') WHERE id=? AND status='pending'").bind(receipt || null,attempt.id),
                    env.DB.prepare("UPDATE orders SET status='processing',updated_at=datetime('now') WHERE id=? AND status='awaiting_payment'").bind(attempt.order_id)
                  ]);
                } else {
                  console.error("M-Pesa callback amount/phone mismatch for order", attempt.order_id);
                }
              } else {
                const rows = await env.DB.prepare("SELECT product_id,quantity FROM order_items WHERE order_id=?").bind(attempt.order_id).all();
                await env.DB.batch([
                  env.DB.prepare("UPDATE payment_attempts SET status='failed',result_code=?,updated_at=datetime('now') WHERE id=? AND status='pending'").bind(resultCode,attempt.id),
                  env.DB.prepare("UPDATE orders SET status='payment_failed',updated_at=datetime('now') WHERE id=? AND status='awaiting_payment'").bind(attempt.order_id),
                  ...(rows.results || []).map(p => env.DB.prepare("UPDATE products SET stock_quantity=stock_quantity+?,updated_at=datetime('now') WHERE id=?").bind(p.quantity,p.product_id))
                ]);
              }
            }
          }
          response = json({ ResultCode: 0, ResultDesc: "Accepted" });
        } else if (url.pathname === "/api/payments/status" && request.method === "GET") {
          const orderId = clean(url.searchParams.get("order_id"), 80);
          if (!orderId) response = json({ error:"Order reference is required" },400);
          else {
            const row = await env.DB.prepare("SELECT o.id AS order_id,o.status,o.total_kes,p.status AS payment_status,p.mpesa_receipt_number FROM orders o LEFT JOIN payment_attempts p ON p.order_id=o.id WHERE o.id=? ORDER BY p.created_at DESC LIMIT 1").bind(orderId).first();
            response = row ? json(row) : json({ error:"Order not found" },404);
          }
        } else if (url.pathname === "/api/seller-applications" && request.method === "POST") {
          const body = await request.json();
          const business_name = clean(body.business_name, 120);
          const contact_name = clean(body.contact_name, 120);
          const phone = clean(body.phone, 20).replace(/[\s-]/g, "");
          const email = clean(body.email, 160).toLowerCase();
          const county = clean(body.county, 80);
          const town = clean(body.town, 80);
          const category = clean(body.category, 80);
          const product_description = clean(body.product_description, 1000);
          if (!business_name || !contact_name || !/^\+?254[17]\d{8}$/.test(phone) && !/^0[17]\d{8}$/.test(phone) || !county || !town || !category || product_description.length < 10) {
            response = json({ error: "Please complete all required fields and enter a valid Kenyan phone number (07..., 01... or +254...). Product details must be at least 10 characters." }, 400);
          } else {
            const applicationId = id();
            await env.DB.prepare("INSERT INTO seller_applications (id,business_name,contact_name,phone,email,county,town,category,product_description) VALUES (?,?,?,?,?,?,?,?,?)")
              .bind(applicationId,business_name,contact_name,phone,email || null,county,town,category,product_description).run();
            response = json({ ok: true, application_id: applicationId, status: "pending", message: "Your seller application has been received for review. This is not yet seller approval." }, 201);
          }
        } else if (url.pathname === "/api/admin/applications" && request.method === "GET") {
          if (!isAdmin(request, env)) response = json({ error: "Unauthorized" }, 401);
          else {
            const rows = await env.DB.prepare("SELECT * FROM seller_applications ORDER BY created_at DESC LIMIT 200").all();
            response = json({ applications: rows.results || [] });
          }
        } else if (url.pathname.match(/^\/api\/admin\/applications\/[^/]+\/approve$/) && request.method === "POST") {
          if (!isAdmin(request, env)) response = json({ error: "Unauthorized" }, 401);
          else {
            const applicationId = url.pathname.split("/")[4];
            const app = await env.DB.prepare("SELECT * FROM seller_applications WHERE id=? AND status='pending'").bind(applicationId).first();
            if (!app) response = json({ error: "Pending application not found" }, 404);
            else {
              const sellerId = id();
              await env.DB.batch([
                env.DB.prepare("INSERT INTO sellers (id,application_id,business_name,contact_name,phone,email,county,town) VALUES (?,?,?,?,?,?,?,?)").bind(sellerId,app.id,app.business_name,app.contact_name,app.phone,app.email,app.county,app.town),
                env.DB.prepare("UPDATE seller_applications SET status='approved' WHERE id=?").bind(app.id)
              ]);
              response = json({ ok: true, seller_id: sellerId, message: "Seller approved. Product management and seller login are the next build stage." });
            }
          }
        } else {
          response = json({ error: "API route not found" }, 404);
        }
      } catch (error) {
        console.error("KenaMall API error", error);
        const clientError = /no longer available|invalid cart item|invalid order total/i.test(String(error?.message || ""));
        response = json({ error: clientError ? String(error.message) : "Service temporarily unavailable. Please try again." }, clientError ? 400 : 500);
      }
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(corsHeaders())) headers.set(key, value);
      return new Response(response.body, { status: response.status, headers });
    }
    return env.ASSETS.fetch(request);
  }
};

function normalizeKenyanPhone(value) {\n  const raw = String(value ?? "").replace(/[\\s-]/g, "");\n  const digits = raw.startsWith("+") ? raw.slice(1) : raw;\n  if (/^0[17]\\d{8}$/.test(digits)) return "254" + digits.slice(1);\n  if (/^254[17]\\d{8}$/.test(digits)) return digits;\n  return "";\n}\nfunction mpesaConfigured(env) {\n  return Boolean(env.MPESA_CONSUMER_KEY && env.MPESA_CONSUMER_SECRET && env.MPESA_PASSKEY && env.MPESA_SHORTCODE && env.MPESA_ENV);\n}\nasync function initiateMpesaStk(env, { orderId, total, phone }) {\n  const base = env.MPESA_ENV === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";\n  const basic = btoa(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`);\n  const tokenResponse = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, { headers:{ Authorization:`Basic ${basic}` } });\n  const tokenData = await tokenResponse.json();\n  if (!tokenResponse.ok || !tokenData.access_token) throw new Error("Could not authenticate with Safaricom Daraja. Check the server credentials.");\n  const timestamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0,14);\n  const shortcode = String(env.MPESA_SHORTCODE);\n  const password = btoa(`${shortcode}${env.MPESA_PASSKEY}${timestamp}`);\n  const body = { BusinessShortCode:shortcode, Password:password, Timestamp:timestamp, TransactionType:"CustomerPayBillOnline", Amount:total, PartyA:phone, PartyB:shortcode, PhoneNumber:phone, CallBackURL:`https://kenamall.amoskipkiruilangat68.workers.dev/api/payments/mpesa/callback`, AccountReference:`KenaMall-${orderId.slice(0,8)}`, TransactionDesc:"KenaMall order payment" };\n  const pushResponse = await fetch(`${base}/mpesa/stkpush/v1/processrequest`, { method:"POST", headers:{ Authorization:`Bearer ${tokenData.access_token}`, "content-type":"application/json" }, body:JSON.stringify(body) });\n  const pushData = await pushResponse.json();\n  if (!pushResponse.ok) throw new Error(pushData.errorMessage || pushData.error || "Safaricom STK Push request failed");\n  return pushData;\n}\nfunction isAdmin(request, env) {
  const expected = env.ADMIN_API_KEY;
  const supplied = request.headers.get("authorization") || "";
  return Boolean(expected && supplied === `Bearer ${expected}`);
}
function corsHeaders() {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" };
}
