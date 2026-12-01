
const https = require("https");
const { Pool } = require("pg");

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    process.env.STORAGE_URL ||
    process.env.POSTGRES_URL,
  ssl: { rejectUnauthorized: false },
  max: 3
});

function cashfreeRequest(path) {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: "api.cashfree.com",
        path,
        method: "GET",
        headers: {
          Accept: "application/json",
          "x-api-version": "2025-01-01",
          "x-client-id": process.env.CASHFREE_APP_ID,
          "x-client-secret": process.env.CASHFREE_SECRET_KEY
        }
      },
      response => {
        let data = "";

        response.on("data", chunk => {
          data += chunk;
        });

        response.on("end", () => {
          let result;

          try {
            result = JSON.parse(data);
          } catch {
            return reject(
              new Error("Invalid Cashfree response")
            );
          }

          if (
            response.statusCode < 200 ||
            response.statusCode >= 300
          ) {
            console.error(
              "Cashfree HTTP status:",
              response.statusCode
            );

            return reject(
              new Error("Unable to verify payment with Cashfree")
            );
          }

          resolve(result);
        });
      }
    );

    request.setTimeout(15000, () => {
      request.destroy(
        new Error("Cashfree request timed out")
      );
    });

    request.on("error", reject);
    request.end();
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");

    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const appId = process.env.CASHFREE_APP_ID;
  const secret = process.env.CASHFREE_SECRET_KEY;

  const databaseUrl =
    process.env.DATABASE_URL ||
    process.env.STORAGE_URL ||
    process.env.POSTGRES_URL;

  if (!appId || !secret || !databaseUrl) {
    console.error("Payment configuration is missing");

    return res.status(500).json({
      error: "Payment or database configuration is missing"
    });
  }

  const orderId = String(
    req.query?.order_id || ""
  ).trim();

  if (!/^pockfume_[A-Za-z0-9_]+$/.test(orderId)) {
    return res.status(400).json({
      error: "Invalid order ID"
    });
  }

  try {
    // 1. Check that the order exists in Neon.
    const dbResult = await pool.query(
      `SELECT order_id, amount, payment_status
       FROM orders
       WHERE order_id = $1
       LIMIT 1`,
      [orderId]
    );

    if (dbResult.rowCount === 0) {
      return res.status(404).json({
        error: "Order not found"
      });
    }

    const dbOrder = dbResult.rows[0];
    const expectedAmount = Number(dbOrder.amount);

    if (
      !Number.isFinite(expectedAmount) ||
      expectedAmount <= 0
    ) {
      console.error("Invalid stored order amount:", orderId);

      return res.status(500).json({
        error: "Stored order amount is invalid"
      });
    }

    // 2. Fetch order directly from Cashfree.
    const result = await cashfreeRequest(
      "/pg/orders/" + encodeURIComponent(orderId)
    );

    if (result.order_id !== orderId) {
      return res.status(502).json({
        error: "Cashfree order reference did not match"
      });
    }

    // 3. Verify amount against Neon.
    const cashfreeAmount = Number(result.order_amount);
    const cashfreeCurrency = result.order_currency;

    if (
      !Number.isFinite(cashfreeAmount) ||
      Math.abs(cashfreeAmount - expectedAmount) > 0.01
    ) {
      console.error("Order amount mismatch:", {
        orderId,
        neonAmount: expectedAmount,
        cashfreeAmount
      });

      return res.status(409).json({
        error: "Order amount mismatch. Manual review required."
      });
    }

    // 4. Verify currency.
    if (cashfreeCurrency !== "INR") {
      console.error("Currency mismatch:", {
        orderId,
        cashfreeCurrency
      });

      return res.status(409).json({
        error: "Order currency mismatch"
      });
    }

    const orderStatus = String(
      result.order_status || "UNKNOWN"
    ).toUpperCase();

    const paid = orderStatus === "PAID";

    const currentDbStatus = String(
      dbOrder.payment_status || ""
    ).toUpperCase();

    // 5. Protect cancelled and refunded orders.
    if (
      paid &&
      ["CANCELLED", "REFUNDED", "CHARGEBACK"].includes(
        currentDbStatus
      )
    ) {
      console.error("Terminal order status:", {
        orderId,
        currentDbStatus
      });

      return res.status(409).json({
        orderId,
        orderStatus,
        paid: false,
        error: "Manual payment-status review required"
      });
    }

    // 6. Update Neon only after Cashfree confirms PAID.
    if (paid && currentDbStatus !== "PAID") {
      const updateResult = await pool.query(
        `UPDATE orders
         SET payment_status = 'PAID'
         WHERE order_id = $1
           AND UPPER(COALESCE(payment_status, ''))
               NOT IN ('CANCELLED', 'REFUNDED', 'CHARGEBACK')
         RETURNING order_id, payment_status`,
        [orderId]
      );

      if (updateResult.rowCount === 0) {
        const latest = await pool.query(
          `SELECT payment_status
           FROM orders
           WHERE order_id = $1
           LIMIT 1`,
          [orderId]
        );

        const latestStatus = String(
          latest.rows[0]?.payment_status || ""
        ).toUpperCase();

        if (latestStatus !== "PAID") {
          return res.status(409).json({
            error: "Order status changed; manual review required"
          });
        }
      }
    }

    // 7. Return verified payment status.
    return res.status(200).json({
      orderId,
      orderStatus,
      paid,
      amount: cashfreeAmount,
      currency: cashfreeCurrency
    });

  } catch (error) {
    console.error(
      "Payment verification failed:",
      error.message
    );

    return res.status(502).json({
      error: "Unable to verify payment. Please try again."
    });
  }
};
