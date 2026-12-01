// POCKFUME — Cashfree + PostgreSQL Order Creation
// Updated pricing and shipping: ₹60 shipping except Pick Any 4 (free shipping).

const { Pool } = require("pg");

const databaseUrl =
  process.env.DATABASE_URL ||
  process.env.STORAGE_URL ||
  process.env.POSTGRES_URL;

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: { rejectUnauthorized: false }
});

const SHIPPING_CHARGE = 60;

// Individual perfume prices
const PRODUCTS = {
  "Night Volt": 249,
  "Velvet Ember": 249,
  "Golden Haze": 249,
  "Pacific Ocean Pearl": 249,
  "British Tea Rose": 249
};

// Combo prices
const COMBOS = {
  "Signature Duo": {
    price: 450,
    fixed: true,
    description: "For Her + For Him"
  },
  "Pick Any 2 Combo": {
    price: 399,
    count: 2
  },
  "Pick Any 4 Combo": {
    price: 700,
    count: 4,
    freeShipping: true
  }
};

const clean = (value, max = 150) =>
  String(value || "")
    .trim()
    .replace(/[<>\u0000-\u001F]/g, "")
    .slice(0, max);

function normalizeProductName(name) {
  const value = clean(name, 60);

  const aliases = {
    "Pick Any 2": "Pick Any 2 Combo",
    "Pick Any 4": "Pick Any 4 Combo",
    "Couple Combo": "Signature Duo",
    "For Her + For Him": "Signature Duo",
    "For Her + For Him Combo": "Signature Duo",
    "For Her + For Him Couple Combo": "Signature Duo",
    "Her + Him Combo": "Signature Duo"
  };

  return aliases[value] || value;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const appId = process.env.CASHFREE_APP_ID;
  const secret = process.env.CASHFREE_SECRET_KEY;

  if (!appId || !secret || !databaseUrl) {
    return res.status(500).json({
      error: "Payment or database configuration is missing."
    });
  }

  try {
    const body =
      typeof req.body === "string"
        ? JSON.parse(req.body)
        : req.body || {};

    // Customer details
    const name = clean(body.customerName);
    const email = clean(body.customerEmail);
    const phone = clean(body.customerPhone, 10);
    const address = body.address || {};

    const line1 = clean(address.line1);
    const line2 = clean(address.line2);
    const landmark = clean(address.landmark);
    const city = clean(address.city);
    const state = clean(address.state);
    const pincode = clean(address.pincode, 6);

    if (
      !name ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^[6-9]\d{9}$/.test(phone)
    ) {
      return res.status(400).json({
        error: "Enter a valid name, email and mobile number."
      });
    }

    if (
      !line1 ||
      !line2 ||
      !city ||
      !state ||
      !/^\d{6}$/.test(pincode)
    ) {
      return res.status(400).json({
        error: "Enter your complete delivery address and PIN code."
      });
    }

    if (
      !Array.isArray(body.items) ||
      body.items.length < 1 ||
      body.items.length > 20
    ) {
      return res.status(400).json({
        error: "Your cart is empty or invalid."
      });
    }

    let subtotal = 0;
    let totalQty = 0;
    let hasPickAny4 = false;
    const descriptions = [];

    for (const item of body.items) {
      const product = normalizeProductName(item.name);
      const qty = Number(item.qty);

      if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
        return res.status(400).json({ error: "Invalid product quantity." });
      }

      totalQty += qty;

      if (PRODUCTS[product] !== undefined) {
        subtotal += PRODUCTS[product] * qty;
        descriptions.push(`${product} x${qty}`);
        continue;
      }

      if (COMBOS[product]) {
        const combo = COMBOS[product];

        if (combo.fixed) {
          subtotal += combo.price * qty;
          descriptions.push(`${product} (${combo.description}) x${qty}`);
          continue;
        }

        const choices = Array.isArray(item.choices)
          ? item.choices.map(choice => clean(choice, 60))
          : [];

        if (
          choices.length !== combo.count ||
          choices.some(choice => PRODUCTS[choice] === undefined)
        ) {
          return res.status(400).json({
            error: `Choose ${combo.count} valid fragrances for ${product}.`
          });
        }

        if (new Set(choices).size !== combo.count) {
          return res.status(400).json({
            error: `Choose ${combo.count} different fragrances for ${product}.`
          });
        }

        subtotal += combo.price * qty;
        if (combo.freeShipping) hasPickAny4 = true;
        descriptions.push(`${product} (${choices.join(", ")}) x${qty}`);
        continue;
      }

      return res.status(400).json({
        error: `Invalid product in your cart: ${product}`
      });
    }

    if (subtotal <= 0 || subtotal > 100000) {
      return res.status(400).json({ error: "Invalid order total." });
    }

    // Free shipping applies when the cart contains the Pick Any 4 combo.
    const shippingCharge = hasPickAny4 ? 0 : SHIPPING_CHARGE;
    const total = subtotal + shippingCharge;

    if (total > 100000) {
      return res.status(400).json({ error: "Invalid order total." });
    }

    const orderId =
      "pockfume_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);

    const productText = (
      descriptions.join("; ") +
      `; Shipping: ${shippingCharge === 0 ? "FREE (Pick Any 4)" : `₹${shippingCharge}`}`
    ).slice(0, 250);

    const fullAddress = [line1, line2, landmark].filter(Boolean).join(", ");

    const paymentResponse = await fetch("https://api.cashfree.com/pg/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-client-id": appId,
        "x-client-secret": secret,
        "x-api-version": "2025-01-01"
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: Number(total.toFixed(2)),
        order_currency: "INR",
        customer_details: {
          customer_id: "pf_" + phone,
          customer_name: name,
          customer_email: email,
          customer_phone: phone
        },
        order_meta: {
          return_url:
            "https://pockfume.com/payment-status.html?order_id={order_id}"
        },
        order_note: productText
      })
    });

    const payment = await paymentResponse.json().catch(() => ({}));

    if (!paymentResponse.ok || !payment.payment_session_id) {
      console.error(
        "Cashfree order creation failed:",
        paymentResponse.status,
        payment.type || "",
        payment.code || ""
      );
      return res.status(502).json({
        error: "Unable to create payment. Please try again."
      });
    }

    await pool.query(
      `INSERT INTO orders (
        order_id,
        customer_name,
        customer_phone,
        customer_email,
        address,
        city,
        state,
        pincode,
        product,
        quantity,
        amount,
        payment_status,
        delivery_status
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
        'PENDING', 'PROCESSING'
      )`,
      [
        orderId,
        name,
        phone,
        email,
        fullAddress,
        city,
        state,
        pincode,
        productText,
        totalQty,
        total
      ]
    );

    return res.status(200).json({
      success: true,
      orderId,
      paymentSessionId: payment.payment_session_id,
      subtotal,
      shippingCharge,
      amount: total,
      currency: "INR"
    });
  } catch (error) {
    console.error("POCKFUME order creation error:", error.message);
    return res.status(500).json({
      error: "Unable to prepare your order. Please try again."
    });
  }
};
