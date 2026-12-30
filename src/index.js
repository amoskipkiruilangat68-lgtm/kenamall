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
        response = json({ error: "Service temporarily unavailable. Please try again." }, 500);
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
