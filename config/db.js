const mysql = require("mysql2");

const db = mysql.createConnection({
  host: "localhost", // เซิร์ฟเวอร์ของฐานข้อมูล
  user: "root", // ชื่อผู้ใช้ MySQL
  password: "", // รหัสผ่าน (กรณีไม่มี ให้เว้นว่าง)
  database: "food", // ชื่อฐานข้อมูล
});

db.connect((err) => {
  if (err) {
    console.error("Error Connecting to the database:", err);
    throw err;
  }
  console.log("Connected to MySQL database successfully.");
});

// ใช้ db.promise().query() เพื่อให้รองรับ Promise
db.promise().query('SELECT name, email FROM accounts')
  .then(([rows, fields]) => {
    console.log(rows);
  })
  .catch((err) => {
    console.error('Error executing query:', err);
  });

module.exports = db;
