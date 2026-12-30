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
          response = json({ ok: true, service: "KenaMall API", stage: "seller-onboarding", payments: "not-enabled" });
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
          const phone = clean(body.phone, 20).replace(/[\\s-]/g, "");
          const email = clean(body.email, 160).toLowerCase();
          const county = clean(body.county, 80);
          const delivery_address = clean(body.delivery_address, 240);
          const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
          if (!full_name || (!/^\\+?254[17]\\d{8}$/.test(phone) && !/^0[17]\\d{8}$/.test(phone)) || !county || !delivery_address || !items.length) {
            response = json({ error: "Enter your name, valid Kenyan phone, county, delivery address and at least one item." }, 400);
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
            const customerId = id(), orderId = id();
            const statements = [
              env.DB.prepare("INSERT INTO customers (id,full_name,phone,email) VALUES (?,?,?,?)").bind(customerId,full_name,phone,email || null),
              env.DB.prepare("INSERT INTO orders (id,customer_id,total_kes,status,delivery_address,county) VALUES (?,?,?,'processing',?,?)").bind(orderId,customerId,total,delivery_address,county),
              ...orderItems.map(p => env.DB.prepare("INSERT INTO order_items (id,order_id,product_id,seller_id,product_name,unit_price_kes,quantity) VALUES (?,?,?,?,?,?,?)").bind(id(),orderId,p.product_id,p.seller_id,p.product_name,p.unit_price_kes,p.quantity)),
              ...orderItems.map(p => env.DB.prepare("UPDATE products SET stock_quantity=stock_quantity-?, updated_at=datetime('now') WHERE id=? AND stock_quantity>=?").bind(p.quantity,p.product_id,p.quantity))
            ];
            await env.DB.batch(statements);
            response = json({ ok:true, order_id:orderId, total_kes:total, payment_method:"cash_on_delivery", status:"awaiting_payment", message:"Order received. Pay the seller or delivery partner only when your order is delivered. M-Pesa checkout is not enabled yet." }, 201);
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

function isAdmin(request, env) {
  const expected = env.ADMIN_API_KEY;
  const supplied = request.headers.get("authorization") || "";
  return Boolean(expected && supplied === `Bearer ${expected}`);
}
function corsHeaders() {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,authorization" };
}
