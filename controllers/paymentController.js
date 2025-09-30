const axios = require("axios");
const fs = require("fs");
const FormData = require("form-data");
const db = require("../config/db");

const SLIPOK_API_URL = "https://api.slipok.com/api/line/apikey/...../";
const SLIPOK_API_KEY = "SLIPOKP.....";

exports.verifyPayment = async (req, res) => {
  try {
    // ตรวจสอบว่าอัปโหลดไฟล์สลิปหรือไม่
    if (!req.file) {
      return res.status(400).json({ success: false, message: "กรุณาอัปโหลดไฟล์สลิป" });
    }

    const filePath = req.file.path;
    const { restaurantId, accountId } = req.body;

    // ตรวจสอบว่า restaurantId และ accountId มีค่าหรือไม่
    if (!restaurantId || !accountId) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "ไม่พบข้อมูลร้านค้าหรือบัญชีผู้ใช้" });
    }

    // ตรวจสอบคำสั่งซื้อจาก session
    const order = req.session.order;
    if (!order || order.restaurant.restaurant_id !== parseInt(restaurantId)) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "ไม่พบข้อมูลคำสั่งซื้อ โปรดลองใหม่" });
    }

    console.log("[SERVER] คำสั่งซื้อที่ดึงจาก session:", order);

    // ตรวจสอบค่า note ว่ามีหรือไม่
    const note = order.note && order.note.trim() !== "" ? order.note.trim() : ""; // เปลี่ยนค่า null หรือว่างเป็น ""
    console.log("[SERVER] หมายเหตุที่จะบันทึก:", note);

    // สร้าง FormData สำหรับอัปโหลดไฟล์สลิป
    const formData = new FormData();
    formData.append("files", fs.createReadStream(filePath));

    const headers = {
      "x-authorization": SLIPOK_API_KEY,
      ...formData.getHeaders(),
    };

    let response;
    try {
      response = await axios.post(SLIPOK_API_URL, formData, { headers });
    } catch (apiError) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "รูปภาพสลิปไม่ถูกต้อง โปรดลองใหม่" });
    }

    const data = response.data.data;
    if (!data || !data.amount || !data.receiver || !data.transRef) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "ไม่สามารถดึงข้อมูลจากสลิปได้" });
    }

    // เช็คเวลาของการโอนเงิน ว่าไม่เกิน 15 นาที
    const transactionTimestamp = new Date(data.transTimestamp);
    const currentTimestamp = new Date();
    const diffTime = currentTimestamp - transactionTimestamp;
    if (diffTime > 900000) { // 15 นาที = 900000 มิลลิวินาที
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "สลิปนี้เวลา (เกินไป 15 นาที) ไม่สามารถใช้สั่งออเดอร์ได้!" });
    }

    const slipAmount = parseFloat(data.amount);
    if (slipAmount !== order.totalPrice) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ success: false, message: "ยอดเงินในสลิปไม่ตรงกับยอดคำสั่งซื้อ กรุณาตรวจสอบใหม่" });
    }
    console.log("[SERVER] ยอดเงินตรงกัน");

    // 🔹 ตรวจสอบชื่อบัญชีผู้รับเงิน
    const receiver = data.receiver;
    const receivedDisplayName = receiver.displayName ? receiver.displayName.trim().normalize("NFC") : "";
    const receivedName = receiver.name ? receiver.name.trim().normalize("NFC") : "";

    console.log("[SERVER] ชื่อบัญชีในสลิป:", receivedDisplayName);

    const getOwnerNameSql = `
      SELECT a.name AS owner_name
      FROM restaurants r
      INNER JOIN accounts a ON r.account_id = a.account_id
      WHERE r.restaurant_id = ?
    `;

    try {
      const [results, fields] = await db.promise().query(getOwnerNameSql, [restaurantId]);

      if (results.length === 0) {
        fs.unlinkSync(filePath);
        return res.status(404).json({ success: false, message: "ไม่พบข้อมูลร้านค้า" });
      }

      const ownerFullName = results[0].owner_name.trim().normalize("NFC");
      const ownerNameParts = ownerFullName.split(" ");
      const ownerFirstName = ownerNameParts.slice(0, 2).join(" ");

      if (
        !(
          receivedDisplayName.includes(ownerFirstName) ||
          receivedName.includes(ownerFirstName)
        )
      ) {
        fs.unlinkSync(filePath);
        return res.status(400).json({ success: false, message: "ชื่อบัญชีในสลิปไม่ตรงกับร้านค้า!" });
      }

      console.log("[SERVER] ชื่อบัญชีตรงกับร้านค้า ดำเนินการต่อ...");

      const transactionReference = data.transRef;
      const checkSlipSql = `SELECT * FROM slip WHERE transaction_reference = ?`;  // เช็คว่ามีการใช้เลขสลิปซ้ำหรือไม่
      const [checkResults, checkFields] = await db.promise().query(checkSlipSql, [transactionReference]);

      if (checkResults.length > 0) {
        fs.unlinkSync(filePath);
        return res.status(400).json({ success: false, message: "สลิปนี้ถูกใช้ไปแล้ว!" });
      }

      console.log("[SERVER] สลิปนี้ยังไม่ถูกใช้ สามารถดำเนินการต่อได้");

      await db.promise().beginTransaction();

      // 🔹 บันทึกการชำระเงิน
      const insertPaymentSql = `
        INSERT INTO slip (account_id, restaurant_id, amount, transaction_reference, transaction_date, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'สำเร็จ', NOW())
      `;

      await db.promise().query(insertPaymentSql, [
        accountId,
        restaurantId,
        slipAmount,
        transactionReference,
        new Date(data.transTimestamp),
      ]);

      // 🔹 สร้างออเดอร์
      const insertOrderSql = `INSERT INTO orders (account_id, restaurant_id, total_price, order_status, note, created_at) VALUES (?, ?, ?, 'รอร้านค้ารับออเดอร์', ?, NOW())`;

      const [orderResult] = await db.promise().query(insertOrderSql, [
        accountId,
        restaurantId,
        slipAmount,
        note, // ส่งค่า note ที่ไม่เป็น null
      ]);

      const orderId = orderResult.insertId;

      // **รองรับทั้ง 1 เมนู และหลายเมนู**
      let items = Array.isArray(order.items) ? order.items : [order];

      const itemsData = await Promise.all(
        items.map(async (item) => {
          return new Promise((resolve, reject) => {
            const getOptionQuery = `SELECT menu_option_id FROM menu_options WHERE name = ? LIMIT 1`;

            db.query(getOptionQuery, [item.optionName], (err, optionResult) => {
              if (err) {
                console.error("[ERROR] Query menu_options:", err);
                return reject("เกิดข้อผิดพลาดในการตรวจสอบตัวเลือกเมนู");
              }

              const menuOptionId = optionResult.length > 0 ? optionResult[0].menu_option_id : null;

              resolve([
                orderId,
                item.menuItemId,
                menuOptionId,
                item.totalPrice / item.quantity,
                item.quantity,
                item.totalPrice,
                new Date(),
              ]);
            });
          });
        })
      );

      console.log("[SERVER] รายการอาหารที่กำลังบันทึก:", itemsData);

      const insertItemsSql = `
        INSERT INTO order_items (order_id, menu_item_id, menu_option_id, item_price, quantity, total_item_price, created_at)
        VALUES ?
      `;

      console.log("[SERVER] บันทึกคำสั่งซื้อ:", { accountId, restaurantId, slipAmount, note });

      await db.promise().query(insertItemsSql, [itemsData]);

      if (req.session.cart && req.session.cart[restaurantId]) {
        delete req.session.cart[restaurantId];
      }

      await db.promise().commit();

      req.session.order = null;
      console.log("[SERVER] บันทึกคำสั่งซื้อสำเร็จ!");
      return res.json({
        success: true,
        message: "สั่งซื้อสำเร็จ!",
        redirectUrl: "/order-success",
      });
    } catch (error) {
      await db.promise().rollback();
      fs.unlinkSync(filePath);
      console.error("[ERROR]", error);
      return res.status(500).json({ success: false, message: "เกิดข้อผิดพลาด โปรดลองใหม่" });
    }
  } catch (error) {
    return res.status(500).json({ success: false, message: "เกิดข้อผิดพลาด โปรดลองใหม่" });
  }
};
