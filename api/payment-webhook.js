
const crypto = require("crypto");
const { Pool } = require("pg");

module.exports.config = {
  api: {
    bodyParser: false
  }
};

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    process.env.STORAGE_URL ||
    process.env.POSTGRES_URL,
  ssl: { rejectUnauthorized: false },
  max: 3
});

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () =>
      resolve(Buffer.concat(chunks).toString("utf8"))
    );
    req.on("error", reject);
  });
}

function verifySignature(secret, timestamp, rawBody, signature) {
  const expected = crypto
    .createHmac("sha256", secret)
    .update(timestamp + rawBody)
    .digest("base64");

  const receivedBuffer = Buffer.from(signature, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");

  return (
    receivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const secret = process.env.CASHFREE_SECRET_KEY;
  const databaseUrl =
    process.env.DATABASE_URL ||
    process.env.STORAGE_URL ||
    process.env.POSTGRES_URL;

  if (!secret || !databaseUrl) {
    console.error("Cashfree webhook configuration is missing");
    return res.status(500).json({
      error: "Server configuration missing"
    });
  }

  try {
    // 1. Read original request body.
    const rawBody = await readRawBody(req);

    if (!rawBody) {
      return res.status(400).json({ error: "Empty webhook body" });
    }

    // 2. Verify Cashfree signature.
    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];

    if (
      typeof signature !== "string" ||
      typeof timestamp !== "string"
    ) {
      return res.status(400).json({
        error: "Missing Cashfree signature headers"
      });
    }

    if (!verifySignature(secret, timestamp, rawBody, signature)) {
      console.error("Invalid Cashfree webhook signature");
      return res.status(401).json({
        error: "Invalid webhook signature"
      });
    }

    // 3. Parse verified event.
    let event;

    try {
      event = JSON.parse(rawBody);
    } catch {
      return res.status(400).json({
        error: "Invalid webhook JSON"
      });
    }

    if (event.type !== "PAYMENT_SUCCESS_WEBHOOK") {
      return res.status(200).json({
        received: true,
        message: "Event acknowledged"
      });
    }

    const orderId = event.data?.order?.order_id;
    const payment = event.data?.payment;
    const paymentStatus = payment?.payment_status;
    const paymentAmount = payment?.payment_amount;
    const paymentCurrency =
      payment?.payment_currency ||
      event.data?.order?.order_currency;
    const cfPaymentId = payment?.cf_payment_id;

    // 4. Validate order ID.
    if (
      typeof orderId !== "string" ||
      !/^pockfume_[A-Za-z0-9_]+$/.test(orderId)
    ) {
      return res.status(400).json({
        error: "Invalid order ID"
      });
    }

    if (paymentStatus !== "SUCCESS") {
      return res.status(200).json({
        received: true,
        orderId,
        message: "Payment is not successful"
      });
    }

    // 5. Validate payment amount.
    const receivedAmount = Number(paymentAmount);

    if (
      paymentAmount === undefined ||
      paymentAmount === null ||
      !Number.isFinite(receivedAmount) ||
      receivedAmount <= 0
    ) {
      return res.status(400).json({
        error: "Invalid payment amount"
      });
    }

    // 6. Validate currency.
    if (paymentCurrency !== "INR") {
      console.error("Unexpected or missing payment currency:", {
        orderId,
        paymentCurrency
      });

      return res.status(400).json({
        error: "Invalid or missing payment currency"
      });
    }

    // 7. Check order in PostgreSQL.
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const orderResult = await client.query(
        `SELECT id, order_id, amount, payment_status
         FROM orders
         WHERE order_id = $1
         FOR UPDATE`,
        [orderId]
      );

      if (orderResult.rowCount === 0) {
        await client.query("ROLLBACK");

        console.error("Order not found:", orderId);

        return res.status(500).json({
          error: "Order not found; retry webhook later"
        });
      }

      const order = orderResult.rows[0];
      const storedAmount = Number(order.amount);

      // 8. Match Cashfree amount with database amount.
      if (
        !Number.isFinite(storedAmount) ||
        Math.abs(storedAmount - receivedAmount) > 0.01
      ) {
        await client.query("ROLLBACK");

        console.error("Payment amount mismatch:", {
          orderId,
          expectedAmount: storedAmount,
          receivedAmount,
          cfPaymentId
        });

        return res.status(400).json({
          error: "Payment amount mismatch"
        });
      }

      // 9. Prevent duplicate payment processing.
      if (order.payment_status === "PAID") {
        await client.query("COMMIT");

        return res.status(200).json({
          received: true,
          orderId,
          paymentStatus: "PAID",
          message: "Order was already marked paid"
        });
      }

      // 10. Do not revive cancelled or refunded orders.
      const currentStatus =
        String(order.payment_status || "").toUpperCase();

      if (
        ["CANCELLED", "REFUNDED", "CHARGEBACK"].includes(currentStatus)
      ) {
        await client.query("ROLLBACK");

        console.error("Terminal order status:", {
          orderId,
          currentStatus,
          cfPaymentId
        });

        return res.status(409).json({
          error: "Manual review required for this order"
        });
      }

      // 11. Update payment status.
      const updateResult = await client.query(
        `UPDATE orders
         SET payment_status = 'PAID'
         WHERE order_id = $1
         RETURNING id, order_id, payment_status`,
        [orderId]
      );

      await client.query("COMMIT");

      console.log("Payment verified:", {
        orderId,
        paymentStatus: "PAID",
        cfPaymentId: cfPaymentId || null,
        amount: receivedAmount,
        currency: paymentCurrency
      });

      return res.status(200).json({
        received: true,
        order: updateResult.rows[0]
      });

    } catch (dbError) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Rollback failed:", rollbackError.message);
      }

      throw dbError;

    } finally {
      client.release();
    }

  } catch (error) {
    console.error("Webhook processing error:", error.message);

    return res.status(500).json({
      error: "Webhook processing failed"
    });
  }
};
