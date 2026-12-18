// backend/server.js

const express = require("express");
// const router = express.Router();
const sql = require("mssql");
const mysql = require("mysql2/promise");
const cors = require("cors");
const multer = require("multer");
const { google } = require("googleapis");
const { Readable } = require("stream");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const axios = require("axios");
const cron = require("node-cron");
// const bodyParser = require("body-parser");
require("dotenv").config();

const app = express();

// Middleware
app.use(cors());
app.use(express.json());

const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB
    files: 10, // Tối đa 10 file
  },
  fileFilter: (req, file, cb) => {
    // Ép multer đọc tên file (originalname) bằng 'utf8' thay vì 'latin1'
    file.originalname = Buffer.from(file.originalname, "latin1").toString(
      "utf8"
    );
    cb(null, true);
  },
});

// 1. Khởi tạo OAuth2 client từ các biến .env
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

// 2. Set Refresh Token (Lấy từ file .env)
// Đây là bước quan trọng nhất. Server sẽ dùng token này để tự động lấy access token mới.
oauth2Client.setCredentials({
  refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
});

// 3. Lấy ID thư mục từ .env
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID;

// 4. Hàm upload file (sử dụng oauth2Client)
const uploadFileToDrive = async (fileObject) => {
  if (!fileObject) {
    console.warn("uploadFileToDrive: fileObject is null");
    return null;
  }
  try {
    const drive = google.drive({ version: "v3", auth: oauth2Client });
    const { buffer, originalname, mimetype } = fileObject;

    const bufferStream = new Readable();
    bufferStream.push(buffer);
    bufferStream.push(null);

    const fileMetadata = {
      name: originalname,
      parents: [GOOGLE_DRIVE_FOLDER_ID],
      mimeType: mimetype,
    };

    const media = {
      mimeType: mimetype,
      body: bufferStream,
    };

    const response = await drive.files.create({
      requestBody: fileMetadata,
      media: media,
      fields: "id",
    });

    // Cấp quyền xem cho mọi người (publicly viewable)
    await drive.permissions.create({
      fileId: response.data.id,
      requestBody: {
        role: "reader",
        type: "anyone",
      },
    });

    // Tạo link 'preview' (nhúng) thay vì 'view' (mở tab)
    const fileId = response.data.id;
    const embedLink = `https://drive.google.com/file/d/${fileId}/preview`;

    // Trả về object {name, link}
    return {
      name: originalname,
      id: fileId,
      link: embedLink,
    };
  } catch (err) {
    console.error("Error uploading file to Google Drive:", err.message);
    if (err.message.includes("invalid_grant")) {
      console.error(
        "LỖI NGHIÊM TRỌNG: GOOGLE_REFRESH_TOKEN có thể đã hết hạn hoặc bị thu hồi. Hãy chạy lại file token.js để lấy token mới."
      );
    }
    return null;
  }
};

// Trích fileId từ link Google Drive: hỗ trợ /file/d/{ID}/..., open?id={ID}, uc?id={ID}, thumbnail?id={ID}
const extractDriveFileId = (link) => {
  if (!link || typeof link !== "string") return null;
  const m =
    link.match(/\/file\/d\/([^/?]+)/) ||
    link.match(/[?&]id=([^&]+)/) ||
    link.match(/\/d\/([^/?]+)/);
  return m ? m[1] : null;
};

// Xoá 1 file trên Google Drive theo fileId. Yêu cầu scope drive.file (file do app tạo)
const deleteFileFromDrive = async (fileId) => {
  if (!fileId) return false;
  try {
    const drive = google.drive({ version: "v3", auth: oauth2Client });
    await drive.files.delete({ fileId });
    return true;
  } catch (err) {
    // 404 → file đã bị xoá trước đó, coi như thành công
    if (err.code === 404 || err.response?.status === 404) {
      console.warn(`deleteFileFromDrive: file ${fileId} không tồn tại (404).`);
      return true;
    }
    console.error(
      `Error deleting file ${fileId} from Google Drive:`,
      err.message
    );
    return false;
  }
};

// Xoá toàn bộ file từ chuỗi attached_file dạng "name|link; name|link; "
const deleteAttachedFilesFromDrive = async (attachedFileString) => {
  if (!attachedFileString) return { total: 0, deleted: 0 };
  const ids = attachedFileString
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("|");
      return idx === -1 ? pair : pair.slice(idx + 1).trim();
    })
    .map(extractDriveFileId)
    .filter(Boolean);

  const results = await Promise.allSettled(
    ids.map((id) => deleteFileFromDrive(id))
  );
  const deleted = results.filter(
    (r) => r.status === "fulfilled" && r.value === true
  ).length;
  return { total: ids.length, deleted };
};

// MySQL Configuration for main database
const tpmConnection = mysql.createPool({
  host: process.env.MYSQL_HOST,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.TPM_DATABASE,
  connectionLimit: 10,
  waitForConnections: true,
  queueLimit: 0,
  connectTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  idleTimeout: 60000,
  multipleStatements: true,
});

// MySQL Configuration for Data Hi Timesheet database
const dataHiTimesheetConnection = mysql.createPool({
  host: process.env.MYSQL_HOST,
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.DATA_HITIMESHEET_DATABASE,
  connectionLimit: 10,
  waitForConnections: true,
  queueLimit: 0,
  connectTimeout: 60000,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  idleTimeout: 60000,
  multipleStatements: true,
});

const mssqlHigmfConnection = {
  user: process.env.MSSQL_USER,
  password: process.env.MSSQL_PASSWORD,
  database: process.env.MSSQL_HIGMF,
  server: process.env.MSSQL_SERVER,
  port: parseInt(process.env.MSSQL_PORT),
  pool: {
    max: 10,
    min: 0,
    idleTimeoutMillis: 30000,
    acquireTimeoutMillis: 30000,
    createTimeoutMillis: 30000,
    destroyTimeoutMillis: 5000,
    reapIntervalMillis: 1000,
    createRetryIntervalMillis: 200,
  },
  options: {
    encrypt: false,
    trustServerCertificate: true,
    enableArithAbort: true,
    requestTimeout: 300000, // 5 minutes
    cancelTimeout: 5000, // 5 seconds
  },
};

const higmfConnection = new sql.ConnectionPool(mssqlHigmfConnection);

// Test database connections
async function testConnections() {
  try {
    const tpmTest = await tpmConnection.getConnection();
    console.log("Successfully connected to TPM MySQL database");
    tpmTest.release();
  } catch (err) {
    console.error("Error connecting to TPM MySQL database:", err);
  }

  try {
    const hiTimeSheetTest = await dataHiTimesheetConnection.getConnection();
    console.log("Successfully connected to Data Hi Timesheet MySQL database");
    hiTimeSheetTest.release();
  } catch (err) {
    console.error("Error connecting to Data Hi Timesheet MySQL database:", err);
  }

  higmfConnection
    .connect()
    .then(() => {
      console.log("Successfully connected to MSSQL HIGMF database");
    })
    .catch((err) => {
      console.error("Error connecting to MSSQL HIGMF database:", err);
    });
}

testConnections();

// MARK: MIDDLEWARE - JWT Authentication
const authenticateToken = (req, res, next) => {
  // Danh sách các endpoint không cần xác thực
  const publicEndpoints = [
    // Thêm các endpoint khác nếu cần
  ];

  // Kiểm tra nếu endpoint hiện tại nằm trong danh sách public
  if (publicEndpoints.includes(req.path)) {
    return next();
  }

  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return (
      res
        .status(401)
        // .json({ success: false, message: "No token provided" });
        .json({ success: false, message: "Access token is required" })
    );
  }

  jwt.verify(
    token,
    process.env.JWT_SECRET || "your-default-secret-key",
    (err, decoded) => {
      if (err) {
        return res
          .status(403)
          .json({ success: false, message: "Invalid token" });
      }
      req.user = decoded;
      next();
    }
  );
};

// MARK: SERVER START

app.listen(process.env.PORT || 8081, () => {
  console.log(`Server is running on port ${process.env.PORT || 8081}`);
});

// MARK: LOGIN

// POST /api/auth/login - Login with employee ID and password
app.post("/api/auth/login", async (req, res) => {
  try {
    const { ma_nv, password } = req.body;

    if (!ma_nv || !password) {
      return res.status(400).json({
        success: false,
        message: "Employee ID and password are required",
      });
    }

    let virtualUser = null;
    const testPassword = "123456"; // Mật khẩu chung cho tất cả tài khoản test

    // 1. Check for 'admin' test account
    if (ma_nv === "admin" && password === testPassword) {
      virtualUser = {
        id: 99999, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99999",
        ten_nv: "Quản Trị Viên (Test)",
        cong_viec_phu_trach: "Quản trị hệ thống",
        id_bo_phan: 93,
        ten_bo_phan: "Phòng IT (Test)",
        id_phong_ban: 15,
        ten_phong_ban: "Phòng IT (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-15",
      };
    }
    // 2. Check for 'edit' test account
    else if (ma_nv === "codien0" && password === testPassword) {
      virtualUser = {
        id: 99990, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99990",
        ten_nv: "Phòng Cơ Điện (Test)",
        cong_viec_phu_trach: "Chỉnh sửa dữ liệu",
        id_bo_phan: 117,
        ten_bo_phan: "Bộ phận Cơ Điện (Test)",
        id_phong_ban: 14,
        ten_phong_ban: "Bộ phận Cơ Điện (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-14",
      };
    } else if (ma_nv === "codien1" && password === testPassword) {
      virtualUser = {
        id: 99991, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99991",
        ten_nv: "Cơ Điện Xưởng 1 (Test)",
        cong_viec_phu_trach: "Chỉnh sửa dữ liệu",
        id_bo_phan: 50,
        ten_bo_phan: "Cơ Điện Xưởng 1 (Test)",
        id_phong_ban: 10,
        ten_phong_ban: "Xưởng 1 (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-10",
      };
    } else if (ma_nv === "codien2" && password === testPassword) {
      virtualUser = {
        id: 99992, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99992",
        ten_nv: "Cơ Điện Xưởng 2 (Test)",
        cong_viec_phu_trach: "Chỉnh sửa dữ liệu",
        id_bo_phan: 41,
        ten_bo_phan: "Cơ Điện Xưởng 2 (Test)",
        id_phong_ban: 30,
        ten_phong_ban: "Xưởng 2 (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-30",
      };
    } else if (ma_nv === "codien3" && password === testPassword) {
      virtualUser = {
        id: 99993, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99993",
        ten_nv: "Cơ Điện Xưởng 3 (Test)",
        cong_viec_phu_trach: "Chỉnh sửa dữ liệu",
        id_bo_phan: 22,
        ten_bo_phan: "Cơ Điện Xưởng 3 (Test)",
        id_phong_ban: 24,
        ten_phong_ban: "Xưởng 3 (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-24",
      };
    } else if (ma_nv === "codien4" && password === testPassword) {
      virtualUser = {
        id: 99994, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99994",
        ten_nv: "Cơ Điện Xưởng 4 (Test)",
        cong_viec_phu_trach: "Chỉnh sửa dữ liệu",
        id_bo_phan: 30,
        ten_bo_phan: "Cơ Điện Xưởng 4 (Test)",
        id_phong_ban: 31,
        ten_phong_ban: "Xưởng 4 (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-31",
      };
    }
    // 3. Check for 'view' test account
    else if (ma_nv === "view" && password === testPassword) {
      virtualUser = {
        id: 99995, // ID này PHẢI KHỚP với tb_user_permission
        ma_nv: "99995",
        ten_nv: "Viewer (Test)",
        cong_viec_phu_trach: "Xem dữ liệu",
        id_bo_phan: 117,
        ten_bo_phan: "Bộ phận Cơ Điện (Test)",
        id_phong_ban: 14,
        ten_phong_ban: "Bộ phận Cơ Điện (Test)",
        id_company: 1,
        ten_cong_ty: "Việt Long Hưng (Test)",
        id_department: "1-14",
      };
    }

    // If a virtual user was found, generate token and return
    if (virtualUser) {
      // Generate JWT token
      const token = jwt.sign(
        {
          id: virtualUser.id, // ID ảo
          ma_nv: virtualUser.ma_nv,
          phongban_id: virtualUser.id_phong_ban,
        },
        process.env.JWT_SECRET || "your-default-secret-key"
        // { expiresIn: "8h" }
      );

      // Trả về cấu trúc y hệt như đăng nhập thật
      return res.json({
        success: true,
        message: "Login successful (virtual user)",
        data: {
          token,
          user: {
            id: virtualUser.id,
            ma_nv: virtualUser.ma_nv,
            name: virtualUser.ten_nv,
            job: virtualUser.cong_viec_phu_trach,
            bophan_id: virtualUser.id_bo_phan,
            bophan_name: virtualUser.ten_bo_phan,
            phongban_id: virtualUser.id_phong_ban,
            phongban_name: virtualUser.ten_phong_ban,
            company_id: virtualUser.id_company,
            company_name: virtualUser.ten_cong_ty,
            id_department: virtualUser.id_department,
          },
        },
      });
    }

    // 1. Query user from dataHiTimesheetConnection
    const [users] = await dataHiTimesheetConnection.execute(
      `
      SELECT 
        nv.id, 
        nv.ma_nv, 
        nv.mat_khau, 
        nv.ten_nv, 
        nv.cong_viec_phu_trach, 
        bp.id AS id_bo_phan, 
        bp.ten_bo_phan, 
        pb.id AS id_phong_ban, 
        pb.ten_phong_ban, 
        com.id_company, 
        com.ten_cong_ty, 
        CONCAT(com.id_company, '-', pb.id) AS id_department -- LƯU Ý id sẽ gồm id_company+id_phong_ban
      FROM sync_nhan_vien nv
      LEFT JOIN sync_bo_phan bp ON bp.id = nv.id_bo_phan
      LEFT JOIN sync_phong_ban pb ON pb.id = bp.id_phong_ban
      LEFT JOIN sync_company com ON com.id_company = pb.id_company
      WHERE nv.ma_nv = ?
      `,
      [ma_nv]
    );

    if (users.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Sai Mã số thẻ hoặc Mật khẩu", // Thông báo chung
      });
    }

    const user = users[0];

    // 2. Compare password with bcrypt
    const isPasswordValid = await bcrypt.compare(password, user.mat_khau);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: "Sai Mã số thẻ hoặc Mật khẩu", // Thông báo chung
      });
    }

    // 3. Check if user has permissions in tb_user_permission (TPM database)
    try {
      const [permissionCheck] = await tpmConnection.query(
        `
    SELECT COUNT(*) as count 
    FROM tb_user_permission 
    WHERE id_nhan_vien = ?
    `,
        [user.id] // user.id lấy từ dataHiTimesheetConnection
      );

      // Nếu không tìm thấy quyền (count = 0), user không được phép vào
      if (permissionCheck[0].count === 0) {
        return res.status(403).json({
          // 403 Forbidden
          success: false,
          message: "Tài khoản này không có quyền truy cập hệ thống TPM.",
        });
      }
    } catch (permError) {
      console.error("Error checking user permissions:", permError);
      return res.status(500).json({
        success: false,
        message: "Lỗi khi kiểm tra quyền truy cập",
        error: permError.message,
      });
    }

    // 4. Generate JWT token (User is valid AND has permissions)
    const token = jwt.sign(
      {
        id: user.id,
        ma_nv: user.ma_nv,
        phongban_id: user.id_phong_ban,
      },
      process.env.JWT_SECRET || "your-default-secret-key"
      // { expiresIn: "8h" }
    );

    res.json({
      success: true,
      message: "Login successful",
      data: {
        token,
        user: {
          id: user.id,
          ma_nv: user.ma_nv,
          name: user.ten_nv,
          job: user.cong_viec_phu_trach,
          bophan_id: user.id_bo_phan,
          bophan_name: user.ten_bo_phan,
          phongban_id: user.id_phong_ban,
          phongban_name: user.ten_phong_ban,
          company_id: user.id_company,
          company_name: user.ten_cong_ty,
          id_department: user.id_department, // LƯU Ý id sẽ gồm id_company+id_phong_ban
        },
      },
    });
  } catch (error) {
    console.error("Error during login:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/auth/permissions - Get current user permissions
app.get("/api/auth/permissions", authenticateToken, async (req, res) => {
  try {
    // req.user.id chính là id_nhan_vien (nv.id) đã được gán vào token khi login
    const id_nhan_vien = req.user.id;

    if (!id_nhan_vien) {
      return res.status(400).json({
        success: false,
        message: "User ID not found in token",
      });
    }

    // Truy vấn để lấy tên các quyền từ tb_permission
    const [permissions] = await tpmConnection.query(
      `
      SELECT 
        p.name_permission
      FROM tb_user_permission up
      JOIN tb_permission p ON up.id_permission = p.id_permission
      WHERE up.id_nhan_vien = ?
      `,
      [id_nhan_vien]
    );

    // Trả về một mảng các tên quyền, ví dụ: ['admin', 'edit']
    const permissionNames = permissions.map((p) => p.name_permission);

    res.json({
      success: true,
      message: "Permissions retrieved successfully",
      data: permissionNames,
    });
  } catch (error) {
    console.error("Error fetching user permissions:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// MARK: MACHINE LIST

// GET /api/machines - Get all machines with pagination
app.get("/api/machines", authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const search = req.query.search || "";
    const offset = (page - 1) * limit;

    const {
      type_machines,
      model_machines,
      attribute_machines,
      manufacturers,
      suppliers,
      name_locations,
      current_status,
      is_borrowed_or_rented_or_borrowed_out,
      has_air_volume,
      name_categories,
      is_spare_part,
      sortBy,
      sortOrder,
    } = req.query;

    // Build search condition and params
    let whereConditions = []; // <<< CHANGED from string to array
    let countParams = [];
    let dataParams = [];

    // 0. Tạm thời ẩn các máy: tạm thời, thanh lý, trả mượn, trả thuê
    whereConditions.push(
      `m.current_status NOT IN ('temporary', 'liquidation')`
    );
    whereConditions.push(
      `(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))`
    );

    // 1. Search filter
    if (search) {
      const searchLower = search.toLowerCase().trim();
      let isSpecificSearch = false;
      let searchColumn = "";
      let searchTermRaw = "";

      // --- A. KIỂM TRA CÁC TAG (PREFIX) ---
      // Nếu khớp tag nào thì lấy cột tương ứng và cắt bỏ tag đi
      if (searchLower.startsWith("type:") || searchLower.startsWith("loai:")) {
        searchColumn = "m.type_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (
        searchLower.startsWith("model:") ||
        searchLower.startsWith("mo:")
      ) {
        //
        searchColumn = "m.model_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (
        searchLower.startsWith("rfid:") ||
        searchLower.startsWith("id:")
      ) {
        searchColumn = "m.RFID_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (searchLower.startsWith("nfc:")) {
        searchColumn = "m.NFC_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (
        searchLower.startsWith("seri:") ||
        searchLower.startsWith("serial:")
      ) {
        searchColumn = "m.serial_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (
        searchLower.startsWith("hsx:") ||
        searchLower.startsWith("hang:")
      ) {
        searchColumn = "m.manufacturer";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (searchLower.startsWith("ncc:")) {
        searchColumn = "m.supplier";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      } else if (
        searchLower.startsWith("ma:") ||
        searchLower.startsWith("code:")
      ) {
        searchColumn = "m.code_machine";
        searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
        isSpecificSearch = true;
      }

      // --- B. ÁP DỤNG ĐIỀU KIỆN ---

      if (isSpecificSearch && searchTermRaw.length > 0) {
        // TRƯỜNG HỢP 1: TÌM KIẾM CỤ THỂ (NẾU CÓ TAG)
        // Chỉ tìm đúng cột đã định nghĩa
        const searchPattern = `%${searchTermRaw}%`;
        whereConditions.push(`${searchColumn} LIKE ?`);
        countParams.push(searchPattern);
        dataParams.push(searchPattern);
      } else {
        // TRƯỜNG HỢP 2: TÌM KIẾM CŨ (MẶC ĐỊNH)
        // Giữ nguyên logic cũ của bạn: Tìm OR trên tất cả các trường
        const searchPattern = `%${search}%`;
        whereConditions.push(`
          (m.type_machine LIKE ?
          OR m.attribute_machine LIKE ?
          OR m.model_machine LIKE ?
          OR m.code_machine LIKE ? 
          OR m.serial_machine LIKE ? 
          OR m.manufacturer LIKE ?
          OR m.supplier LIKE ?
          OR tl.name_location LIKE ?
          OR m.RFID_machine LIKE ?
          OR m.NFC_machine LIKE ?)
        `);
        // Push params 10 lần cho 10 dấu ?
        for (let i = 0; i < 10; i++) {
          countParams.push(searchPattern);
          dataParams.push(searchPattern);
        }
      }
    }

    // 2. Type filter (Lưu ý: req.query sẽ tự động parse mảng nếu param được lặp lại)
    if (type_machines && type_machines.length > 0) {
      whereConditions.push(`m.type_machine IN (?)`);
      // Đảm bảo nó luôn là mảng khi push vào params
      const typeValues = Array.isArray(type_machines)
        ? type_machines
        : [type_machines];
      countParams.push(typeValues);
      dataParams.push(typeValues);
    }

    // 3. Attribute filter
    if (attribute_machines && attribute_machines.length > 0) {
      whereConditions.push(`m.attribute_machine IN (?)`);
      const attrValues = Array.isArray(attribute_machines)
        ? attribute_machines
        : [attribute_machines];
      countParams.push(attrValues);
      dataParams.push(attrValues);
    }

    // 4. Model filter
    if (model_machines && model_machines.length > 0) {
      whereConditions.push(`m.model_machine IN (?)`);
      const modelValues = Array.isArray(model_machines)
        ? model_machines
        : [model_machines];
      countParams.push(modelValues);
      dataParams.push(modelValues);
    }

    // 5. Manufacturer filter
    if (manufacturers && manufacturers.length > 0) {
      whereConditions.push(`m.manufacturer IN (?)`);
      const manuValues = Array.isArray(manufacturers)
        ? manufacturers
        : [manufacturers];
      countParams.push(manuValues);
      dataParams.push(manuValues);
    }

    // 6. Supplier filter
    if (suppliers && suppliers.length > 0) {
      whereConditions.push(`m.supplier IN (?)`);
      const supplierValues = Array.isArray(suppliers) ? suppliers : [suppliers];
      countParams.push(supplierValues);
      dataParams.push(supplierValues);
    }

    // 7. Location filter
    if (name_locations && name_locations.length > 0) {
      whereConditions.push(`tl.name_location IN (?)`);
      const locValues = Array.isArray(name_locations)
        ? name_locations
        : [name_locations];
      countParams.push(locValues);
      dataParams.push(locValues);
    }

    // 8. Current Status filter (Trạng thái chính)
    if (current_status && current_status.length > 0) {
      whereConditions.push(`m.current_status IN (?)`);
      const statusValues = Array.isArray(current_status)
        ? current_status
        : [current_status];
      countParams.push(statusValues);
      dataParams.push(statusValues);
    }

    // 9. Borrow Status filter (Trạng thái mượn/thuê)
    // (req.query param "is_borrowed_or_rented_or_borrowed_out" sẽ được map tới cột "is_borrowed_...")
    if (
      is_borrowed_or_rented_or_borrowed_out &&
      is_borrowed_or_rented_or_borrowed_out.length > 0
    ) {
      const borrowValues = Array.isArray(is_borrowed_or_rented_or_borrowed_out)
        ? is_borrowed_or_rented_or_borrowed_out
        : [is_borrowed_or_rented_or_borrowed_out];

      const hasInternal = borrowValues.includes("internal");
      const otherValues = borrowValues.filter((v) => v !== "internal");

      let conditionParts = [];

      // Xử lý các giá trị khác (rented, borrowed, ...)
      if (otherValues.length > 0) {
        // Tạo dấu hỏi động: ?,?,? tương ứng số lượng phần tử
        const placeholders = otherValues.map(() => "?").join(",");
        conditionParts.push(
          `m.is_borrowed_or_rented_or_borrowed_out IN (${placeholders})`
        );

        // Push từng giá trị vào params (spread operator) thay vì push cả mảng
        dataParams.push(...otherValues);
        countParams.push(...otherValues);
      }

      // Xử lý internal (NULL hoặc rỗng)
      if (hasInternal) {
        conditionParts.push(
          `(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out = '')`
        );
      }

      if (conditionParts.length > 0) {
        whereConditions.push(`(${conditionParts.join(" OR ")})`);
      }
    }

    // 10. Air volume / Air compressor filter
    if (has_air_volume === "true" || has_air_volume === true) {
      whereConditions.push(`(m.air_volume IS NOT NULL AND m.air_volume != '')`);
    }

    // 11. Category filter (Phân loại / Phụ tùng vật tư)
    if (name_categories && name_categories.length > 0) {
      whereConditions.push(`c.name_category IN (?)`);
      const catValues = Array.isArray(name_categories)
        ? name_categories
        : [name_categories];
      countParams.push(catValues);
      dataParams.push(catValues);
    } else if (is_spare_part === "true" || is_spare_part === true) {
      whereConditions.push(`c.name_category = 'Phụ tùng vật tư'`);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // Build ORDER BY clause
    let orderByClause = "";
    if (sortBy) {
      // Map frontend field names to database column names
      const columnMap = {
        code_machine: "m.code_machine",
        type_machine: "m.type_machine",
        attribute_machine: "m.attribute_machine",
        model_machine: "m.model_machine",
        manufacturer: "m.manufacturer",
        supplier: "m.supplier",
        serial_machine: "m.serial_machine",
        RFID_machine: "m.RFID_machine",
        NFC_machine: "m.NFC_machine",
        name_category: "c.name_category",
        name_location: "tl.name_location",
        current_status: "m.current_status",
        is_borrowed_or_rented_or_borrowed_out:
          "m.is_borrowed_or_rented_or_borrowed_out",
        is_borrowed_or_rented_or_borrowed_out_name:
          "m.is_borrowed_or_rented_or_borrowed_out_name",
        is_borrowed_or_rented_or_borrowed_out_date:
          "m.is_borrowed_or_rented_or_borrowed_out_date",
        is_borrowed_or_rented_or_borrowed_out_return_date:
          "m.is_borrowed_or_rented_or_borrowed_out_return_date",
        power: "m.power",
        pressure: "m.pressure",
        voltage: "m.voltage",
        air_volume: "m.air_volume",
        price: "m.price",
        lifespan: "m.lifespan",
        repair_cost: "m.repair_cost",
        date_of_use: "m.date_of_use",
        created_at: "m.created_at",
        updated_at: "m.updated_at",
      };

      const dbColumn = columnMap[sortBy];
      if (dbColumn) {
        const order = sortOrder === "desc" ? "DESC" : "ASC";
        orderByClause = `ORDER BY ${dbColumn} ${order}`;
      }
    }

    // Get total count
    const countQuery = `
      SELECT 
        COUNT(*) as real_total,
        COUNT(*) as display_total
      FROM tb_machine m
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      ${whereClause}
    `;

    const [countResult] = await tpmConnection.query(countQuery, countParams);

    const realTotal = countResult[0].real_total;
    const displayTotal = countResult[0].display_total;
    const totalPages = Math.ceil(realTotal / limit);

    // Get paginated data
    const dataQuery = `
      SELECT 
        m.uuid_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.manufacturer,
        m.price,
        m.date_of_use,
        m.lifespan,
        m.repair_cost,
        m.note,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.is_borrowed_or_rented_or_borrowed_out_name,
        m.is_borrowed_or_rented_or_borrowed_out_date,
        m.is_borrowed_or_rented_or_borrowed_out_return_date,
        m.attribute_machine,
        m.supplier,
        m.power,
        m.pressure,
        m.voltage,
        m.air_volume,
        m.created_at,
        m.updated_at,
        c.name_category,
        tl.name_location
      FROM tb_machine m
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      ${whereClause}
      ${orderByClause}
      LIMIT ? OFFSET ?
    `;

    dataParams.push(limit, offset);

    const [machines] = await tpmConnection.query(dataQuery, dataParams);

    res.json({
      success: true,
      message: "Machines retrieved successfully",
      data: machines,
      pagination: {
        page,
        limit,
        total: realTotal,
        displayTotal: displayTotal,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    console.error("Error fetching machines:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/distinct-values
app.get(
  "/api/machines/distinct-values",
  authenticateToken,
  async (req, res) => {
    try {
      const {
        field,
        department_uuid, // Context: Đơn vị đang chọn
        location_uuid, // Context: Vị trí đang chọn
        // Filters từ dropdown
        type_machines,
        attribute_machines,
        model_machines,
        manufacturers,
        suppliers,
        name_locations,
        name_categories,
        is_spare_part,
        has_air_volume,
      } = req.query;

      const toArray = (val) => (Array.isArray(val) ? val : [val]);
      const hasValue = (val) => val && val.length > 0;

      let query = "";
      let params = [];
      let whereConditions = [];
      let joins = [];

      // 1. Base Query
      if (field === "name_location") {
        query = `SELECT DISTINCT tl.name_location as value 
                 FROM tb_location tl 
                 LEFT JOIN tb_department td ON td.id_department = tl.id_department
                 LEFT JOIN tb_machine_location ml ON ml.id_location = tl.id_location
                 LEFT JOIN tb_machine m ON m.id_machine = ml.id_machine`;
        joins.push("LEFT JOIN tb_category c ON c.id_category = m.id_category");

        whereConditions.push(
          "tl.name_location IS NOT NULL AND tl.name_location != ''"
        );
        whereConditions.push(
          "m.current_status NOT IN ('temporary', 'liquidation')"
        );
        whereConditions.push(
          "(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))"
        );
      } else if (field === "name_category") {
        query = `SELECT DISTINCT c.name_category as value 
                 FROM tb_category c
                 JOIN tb_machine m ON m.id_category = c.id_category`;
        joins.push(
          "LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine"
        );
        joins.push(
          "LEFT JOIN tb_location tl ON tl.id_location = ml.id_location"
        );
        joins.push(
          "LEFT JOIN tb_department td ON td.id_department = tl.id_department"
        );

        whereConditions.push(
          "c.name_category IS NOT NULL AND c.name_category != ''"
        );
        whereConditions.push(
          "m.current_status NOT IN ('temporary', 'liquidation')"
        );
        whereConditions.push(
          "(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))"
        );
      } else {
        query = `SELECT DISTINCT m.${field} as value FROM tb_machine m`;
        joins.push(
          "LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine"
        );
        joins.push(
          "LEFT JOIN tb_location tl ON tl.id_location = ml.id_location"
        );
        joins.push(
          "LEFT JOIN tb_department td ON td.id_department = tl.id_department"
        );
        joins.push("LEFT JOIN tb_category c ON c.id_category = m.id_category");

        whereConditions.push(`m.${field} IS NOT NULL AND m.${field} != ''`);
        whereConditions.push(
          "m.current_status NOT IN ('temporary', 'liquidation')"
        );
        whereConditions.push(
          "(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))"
        );
      }

      // 2. CONTEXT FILTERS (Luôn áp dụng nếu có - Đây là sự khác biệt chính)
      // Nếu đang ở trang Theo dõi vị trí, ta phải luôn giới hạn trong Vị trí/Đơn vị đó
      if (location_uuid) {
        whereConditions.push(`tl.uuid_location = ?`);
        params.push(location_uuid);
      } else if (department_uuid) {
        whereConditions.push(`td.uuid_department = ?`);
        params.push(department_uuid);
      }

      // 3. CASCADING FILTERS (Áp dụng nếu không phải là field đang query)

      // -> Phân loại
      if (field !== "name_category" && hasValue(name_categories)) {
        whereConditions.push(`c.name_category IN (?)`);
        params.push(toArray(name_categories));
      } else if (
        field !== "name_category" &&
        (is_spare_part === "true" || is_spare_part === true)
      ) {
        whereConditions.push(`c.name_category = 'Phụ tùng vật tư'`);
      }

      // -> Loại máy
      if (field !== "type_machine" && hasValue(type_machines)) {
        whereConditions.push(`m.type_machine IN (?)`);
        params.push(toArray(type_machines));
      }

      // -> Đặc tính
      if (field !== "attribute_machine" && hasValue(attribute_machines)) {
        whereConditions.push(`m.attribute_machine IN (?)`);
        params.push(toArray(attribute_machines));
      }

      // -> Model
      if (field !== "model_machine" && hasValue(model_machines)) {
        whereConditions.push(`m.model_machine IN (?)`);
        params.push(toArray(model_machines));
      }

      // -> Hãng SX
      if (field !== "manufacturer" && hasValue(manufacturers)) {
        whereConditions.push(`m.manufacturer IN (?)`);
        params.push(toArray(manufacturers));
      }

      // -> Nhà cung cấp
      if (field !== "supplier" && hasValue(suppliers)) {
        whereConditions.push(`m.supplier IN (?)`);
        params.push(toArray(suppliers));
      }

      // -> Vị trí (Tên) - Chỉ dùng khi xem theo Đơn vị (để lọc các vị trí con)
      // Lưu ý: Nếu đã có location_uuid (context) thì cái này thường thừa, nhưng giữ logic chung
      if (field !== "name_location" && hasValue(name_locations)) {
        whereConditions.push(`tl.name_location IN (?)`);
        params.push(toArray(name_locations));
      }

      // Air volume / Air compressor
      if (has_air_volume === "true" || has_air_volume === true) {
        whereConditions.push(
          "(m.air_volume IS NOT NULL AND m.air_volume != '')"
        );
      }

      // 4. Execute
      if (joins.length > 0) query += " " + joins.join(" ");
      if (whereConditions.length > 0)
        query += " WHERE " + whereConditions.join(" AND ");

      if (field !== "name_location") {
        query += ` ORDER BY value ASC`;
      }

      const [rows] = await tpmConnection.query(query, params);
      res.json({ success: true, data: rows.map((r) => r.value) });
    } catch (error) {
      console.error("Error distinct values:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/machine-types - Get all machine types
app.get("/api/machine-types", authenticateToken, async (req, res) => {
  try {
    const [types] = await tpmConnection.query(
      `SELECT 
        uuid_machine_type as uuid,
        name_machine_type as name
      FROM tb_machine_type
      ORDER BY name_machine_type ASC`
    );
    res.json({
      success: true,
      data: types,
    });
  } catch (error) {
    console.error("Error fetching machine types:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machine-types/:uuid/attributes - Get attributes for a specific machine type
app.get(
  "/api/machine-types/:uuid/attributes",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const [attributes] = await tpmConnection.query(
        `SELECT 
          ma.uuid_machine_attribute as uuid,
          ma.name_machine_attribute as name
        FROM tb_machine_attribute ma
        INNER JOIN tb_machine_type_attribute mta ON mta.id_machine_attribute = ma.id_machine_attribute
        INNER JOIN tb_machine_type mt ON mt.id_machine_type = mta.id_machine_type
        WHERE mt.uuid_machine_type = ?
        ORDER BY ma.name_machine_attribute ASC`,
        [uuid]
      );
      res.json({
        success: true,
        data: attributes,
      });
    } catch (error) {
      console.error("Error fetching machine type attributes:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// GET /api/machine-manufacturers - Get all machine manufacturers
app.get("/api/machine-manufacturers", authenticateToken, async (req, res) => {
  try {
    const [manufacturers] = await tpmConnection.query(
      `SELECT 
          uuid_machine_manufacturer as uuid,
          name_machine_manufacturer as name
        FROM tb_machine_manufacturer
        ORDER BY name_machine_manufacturer ASC`
    );
    res.json({
      success: true,
      data: manufacturers,
    });
  } catch (error) {
    console.error("Error fetching machine manufacturers:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machine-suppliers - Get all machine suppliers
app.get("/api/machine-suppliers", authenticateToken, async (req, res) => {
  try {
    const [suppliers] = await tpmConnection.query(
      `SELECT 
        uuid_machine_supplier as uuid,
        name_machine_supplier as name
      FROM tb_machine_supplier
      ORDER BY name_machine_supplier ASC`
    );
    res.json({
      success: true,
      data: suppliers,
    });
  } catch (error) {
    console.error("Error fetching machine suppliers:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/categories - Get all categories
app.get("/api/categories", authenticateToken, async (req, res) => {
  try {
    const [categories] = await tpmConnection.query(
      `SELECT 
        uuid_category as uuid,
        name_category as name,
        id_category
      FROM tb_category
      ORDER BY id_category ASC`
    );
    res.json({
      success: true,
      data: categories,
    });
  } catch (error) {
    console.error("Error fetching categories:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/stats - Get machine statistics
app.get("/api/machines/stats", authenticateToken, async (req, res) => {
  try {
    const [stats] = await tpmConnection.execute(
      `
      SELECT 
        COUNT(*) - SUM(CASE WHEN current_status = 'temporary' THEN 1 ELSE 0 END) as total,
        SUM(CASE WHEN current_status = 'available' THEN 1 ELSE 0 END) as available,
        SUM(CASE WHEN current_status = 'in_use' THEN 1 ELSE 0 END) as in_use,
        SUM(CASE WHEN current_status = 'maintenance' THEN 1 ELSE 0 END) as maintenance,
        SUM(CASE WHEN current_status = 'liquidation' THEN 1 ELSE 0 END) as liquidation,
        SUM(CASE WHEN current_status = 'disabled' THEN 1 ELSE 0 END) as disabled,
        SUM(CASE WHEN current_status = 'broken' THEN 1 ELSE 0 END) as broken,
        SUM(CASE WHEN current_status = 'pending_liquidation' THEN 1 ELSE 0 END) as pending_liquidation,
        SUM(CASE WHEN is_borrowed_or_rented_or_borrowed_out = 'borrowed' THEN 1 ELSE 0 END) as borrowed,
        SUM(CASE WHEN is_borrowed_or_rented_or_borrowed_out = 'rented' THEN 1 ELSE 0 END) as rented,
        SUM(CASE WHEN is_borrowed_or_rented_or_borrowed_out = 'borrowed_out' THEN 1 ELSE 0 END) as borrowed_out,
        SUM(CASE WHEN is_borrowed_or_rented_or_borrowed_out = 'borrowed_return' THEN 1 ELSE 0 END) as borrowed_return,
        SUM(CASE WHEN is_borrowed_or_rented_or_borrowed_out = 'rented_return' THEN 1 ELSE 0 END) as rented_return
      FROM tb_machine
      `
    );

    res.json({
      success: true,
      message: "Statistics retrieved successfully",
      data: stats[0],
    });
  } catch (error) {
    console.error("Error fetching statistics:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/matrix-stats - Get detailed matrix statistics
app.get("/api/machines/matrix-stats", authenticateToken, async (req, res) => {
  try {
    // Query nhóm theo cả 2 trạng thái
    const query = `
      SELECT 
        current_status,
        COALESCE(is_borrowed_or_rented_or_borrowed_out, 'internal') as source_type,
        COUNT(*) as count
      FROM tb_machine
      GROUP BY current_status, is_borrowed_or_rented_or_borrowed_out
    `;

    const [rows] = await tpmConnection.query(query);

    // Khởi tạo cấu trúc dữ liệu trả về
    // Các dòng (Rows)
    const statuses = [
      "available",
      "in_use",
      "maintenance",
      "liquidation",
      "broken",
      "disabled",
      "pending_liquidation",
    ];
    // Các cột (Cols)
    const sources = [
      "internal",
      "borrowed",
      "rented",
      "borrowed_out",
      "borrowed_return",
      "rented_return",
    ];

    // Tạo object chứa dữ liệu mặc định là 0
    let matrix = {};
    statuses.forEach((status) => {
      matrix[status] = {};
      sources.forEach((source) => {
        matrix[status][source] = 0;
      });
    });

    // Điền dữ liệu từ DB vào matrix
    rows.forEach((row) => {
      const status = row.current_status;
      const source = row.source_type;

      if (matrix[status] && matrix[status][source] !== undefined) {
        matrix[status][source] = row.count;
      }
    });

    res.json({
      success: true,
      message: "Matrix statistics retrieved successfully",
      data: matrix,
    });
  } catch (error) {
    console.error("Error fetching matrix stats:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/locations/:uuid/matrix-stats - Get matrix stats for a specific location
app.get(
  "/api/locations/:uuid/matrix-stats",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;

      // 1. Lấy ID nội bộ
      const [locResult] = await tpmConnection.query(
        "SELECT id_location FROM tb_location WHERE uuid_location = ?",
        [uuid]
      );
      if (locResult.length === 0)
        return res
          .status(404)
          .json({ success: false, message: "Location not found" });
      const idLocation = locResult[0].id_location;

      // 2. Query Group By
      const query = `
      SELECT 
        m.current_status,
        COALESCE(m.is_borrowed_or_rented_or_borrowed_out, 'internal') as source_type,
        COUNT(*) as count
      FROM tb_machine m
      JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
      WHERE ml.id_location = ?
      GROUP BY m.current_status, m.is_borrowed_or_rented_or_borrowed_out
    `;
      const [rows] = await tpmConnection.query(query, [idLocation]);

      // 3. Format Matrix Data (Giống API matrix-stats chung)
      const statuses = [
        "available",
        "in_use",
        "maintenance",
        "liquidation",
        "broken",
        "disabled",
        "pending_liquidation",
      ];
      const sources = [
        "internal",
        "borrowed",
        "rented",
        "borrowed_out",
        "borrowed_return",
        "rented_return",
      ];
      let matrix = {};
      statuses.forEach((status) => {
        matrix[status] = {};
        sources.forEach((source) => {
          matrix[status][source] = 0;
        });
      });

      rows.forEach((row) => {
        const status = row.current_status;
        const source = row.source_type;
        if (matrix[status] && matrix[status][source] !== undefined) {
          matrix[status][source] = row.count;
        }
      });

      res.json({ success: true, data: matrix });
    } catch (error) {
      console.error("Error fetching location matrix stats:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/departments/:uuid/matrix-stats - Get matrix stats for a specific department
app.get(
  "/api/departments/:uuid/matrix-stats",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;

      // 1. Lấy ID nội bộ
      const [deptResult] = await tpmConnection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [uuid]
      );
      if (deptResult.length === 0)
        return res
          .status(404)
          .json({ success: false, message: "Department not found" });
      const idDepartment = deptResult[0].id_department;

      // 2. Query Group By (Join qua tb_location)
      const query = `
      SELECT 
        m.current_status,
        COALESCE(m.is_borrowed_or_rented_or_borrowed_out, 'internal') as source_type,
        COUNT(*) as count
      FROM tb_machine m
      JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
      JOIN tb_location tl ON ml.id_location = tl.id_location
      WHERE tl.id_department = ?
      GROUP BY m.current_status, m.is_borrowed_or_rented_or_borrowed_out
    `;
      const [rows] = await tpmConnection.query(query, [idDepartment]);

      // 3. Format Matrix Data
      const statuses = [
        "available",
        "in_use",
        "maintenance",
        "liquidation",
        "broken",
        "disabled",
        "pending_liquidation",
      ];
      const sources = [
        "internal",
        "borrowed",
        "rented",
        "borrowed_out",
        "borrowed_return",
        "rented_return",
      ];
      let matrix = {};
      statuses.forEach((status) => {
        matrix[status] = {};
        sources.forEach((source) => {
          matrix[status][source] = 0;
        });
      });

      rows.forEach((row) => {
        const status = row.current_status;
        const source = row.source_type;
        if (matrix[status] && matrix[status][source] !== undefined) {
          matrix[status][source] = row.count;
        }
      });

      res.json({ success: true, data: matrix });
    } catch (error) {
      console.error("Error fetching department matrix stats:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/machines/stats-by-type - Get machine counts by type
app.get("/api/machines/stats-by-type", authenticateToken, async (req, res) => {
  try {
    // Lấy 8 loại máy móc phổ biến nhất (trừ máy temporary, borrowed_return, rented_return)
    const [stats] = await tpmConnection.execute(
      `
      SELECT 
        type_machine,
        COUNT(*) as count
      FROM tb_machine
      WHERE type_machine IS NOT NULL 
        AND type_machine != '' 
        AND current_status NOT IN ('temporary', 'liquidation')
        AND (is_borrowed_or_rented_or_borrowed_out IS NULL 
             OR is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
      GROUP BY type_machine
      `
    );

    res.json({
      success: true,
      message: "Statistics by type retrieved successfully",
      data: stats, // Sẽ trả về mảng: [{ type_machine: 'Máy A', count: 10 }, { type_machine: 'Máy B', count: 5 }]
    });
  } catch (error) {
    console.error("Error fetching statistics by type:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

app.get("/api/machines/search", authenticateToken, async (req, res) => {
  try {
    const search = req.query.search || "";
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    const {
      ticket_type,
      filter_by_phongban_id,
      maintenance_year,
      maintenance_month,
    } = req.query;

    if (!search || search.trim().length === 0) {
      return res.json({
        success: true,
        message: "Vui lòng nhập từ khóa tìm kiếm.",
        data: [],
        pagination: { page: 1, limit: limit, total: 0, totalPages: 1 },
      });
    }

    let whereConditions = [];
    let searchParams = [];

    // --- 1. XỬ LÝ LOGIC TÌM KIẾM (TAGS) ---
    const searchLower = search.toLowerCase().trim();
    let isSpecificSearch = false;
    let searchColumn = "";
    let searchTermRaw = "";

    // Kiểm tra các tiền tố (prefix)
    if (searchLower.startsWith("type:") || searchLower.startsWith("loai:")) {
      searchColumn = "m.type_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (
      searchLower.startsWith("model:") ||
      searchLower.startsWith("mo:")
    ) {
      searchColumn = "m.model_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (
      searchLower.startsWith("rfid:") ||
      searchLower.startsWith("id:")
    ) {
      searchColumn = "m.RFID_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (searchLower.startsWith("nfc:")) {
      searchColumn = "m.NFC_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (
      searchLower.startsWith("seri:") ||
      searchLower.startsWith("serial:")
    ) {
      searchColumn = "m.serial_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (
      searchLower.startsWith("hsx:") ||
      searchLower.startsWith("hang:")
    ) {
      searchColumn = "m.manufacturer";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (searchLower.startsWith("ncc:")) {
      searchColumn = "m.supplier";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    } else if (
      searchLower.startsWith("ma:") ||
      searchLower.startsWith("code:")
    ) {
      searchColumn = "m.code_machine";
      searchTermRaw = search.substring(search.indexOf(":") + 1).trim();
      isSpecificSearch = true;
    }

    if (isSpecificSearch && searchTermRaw.length > 0) {
      // TRƯỜNG HỢP A: TÌM CỤ THỂ THEO CỘT
      whereConditions.push(`${searchColumn} LIKE ?`);
      searchParams.push(`%${searchTermRaw}%`);
    } else {
      // TRƯỜNG HỢP B: TÌM KIẾM CHUNG (Mặc định)
      // Nếu tìm chung thì yêu cầu tối thiểu 2 ký tự để tránh lag DB
      if (search.length < 2) {
        return res.json({
          success: true,
          message: "Cần tối thiểu 2 ký tự để tìm kiếm chung.",
          data: [],
          pagination: { page: 1, limit: limit, total: 0, totalPages: 1 },
        });
      }

      whereConditions.push(`
        (m.type_machine LIKE ? 
        OR m.attribute_machine LIKE ?
        OR m.model_machine LIKE ? 
        OR m.code_machine LIKE ? 
        OR m.serial_machine LIKE ? 
        OR m.RFID_machine LIKE ?
        OR m.NFC_machine LIKE ?)
      `);
      const pattern = `%${search}%`;
      // Push 7 lần cho 7 dấu ?
      searchParams.push(
        pattern,
        pattern,
        pattern,
        pattern,
        pattern,
        pattern,
        pattern
      );
    }

    // --- 2. XỬ LÝ LOGIC LỌC THEO LOẠI PHIẾU (Ticket Type) ---
    if (ticket_type) {
      const conditions = getMachineFilterConditions(ticket_type);
      if (conditions.where) {
        whereConditions.push(conditions.where);
      }
    }

    // --- 3. XÂY DỰNG CÂU TRUY VẤN ---
    let joins = [
      `LEFT JOIN tb_category c ON c.id_category = m.id_category`,
      `LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine`,
      `LEFT JOIN tb_location tl ON tl.id_location = ml.id_location`,
    ];

    if (maintenance_year && maintenance_month) {
      const monthNum = parseInt(maintenance_month);
      const MONTH_COLS = [
        "january",
        "february",
        "march",
        "april",
        "may",
        "june",
        "july",
        "august",
        "september",
        "october",
        "november",
        "december",
      ];
      const monthCol = MONTH_COLS[monthNum - 1] || "january";
      joins.push(
        `JOIN tb_maintenance_schedule_detail msd ON msd.id_machine = m.id_machine`,
        `LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine`,
        `LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')`,
        `LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
          ON mcata.id_machine_type = mt.id_machine_type 
          AND mcata.id_machine_attribute <=> ma.id_machine_attribute`,
        `LEFT JOIN tb_maintenance_schedule ms 
          ON ms.id_machine_type = mt.id_machine_type 
          AND ms.id_machine_attribute <=> ma.id_machine_attribute`
      );
      whereConditions.push(`msd.year = ?`);
      whereConditions.push(`msd.month = ?`);
      whereConditions.push(`(
        msd.status != 'pending'
        OR (
          ms.id_machine_type IS NOT NULL
          AND mcata.id_machine_type IS NOT NULL
          AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
          AND ms.${monthCol} = 1
        )
      )`);
      searchParams.push(parseInt(maintenance_year));
      searchParams.push(monthNum);
    }

    // Lọc theo phòng ban (nếu có - cho điều chuyển nội bộ)
    if (filter_by_phongban_id) {
      joins.push(
        `LEFT JOIN tb_department td ON td.id_department = tl.id_department`
      );
      whereConditions.push(`td.id_phong_ban = ?`);
      searchParams.push(filter_by_phongban_id);
    }

    const joinClause = joins.join(" \n ");
    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // --- 4. THỰC THI TRUY VẤN ---

    // A. Đếm tổng số kết quả
    const countQuery = `
      SELECT COUNT(*) as total
      FROM tb_machine m
      ${joinClause}
      ${whereClause} 
    `;
    const [countResult] = await tpmConnection.query(countQuery, searchParams);
    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    // B. Lấy dữ liệu phân trang
    const dataQuery = `
      SELECT 
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        c.name_category,
        tl.uuid_location,
        tl.name_location
      FROM tb_machine m
      ${joinClause}
      ${whereClause}
      LIMIT ? OFFSET ?
    `;

    // Thêm params cho LIMIT và OFFSET
    const dataParams = [...searchParams, limit, offset];

    const [machines] = await tpmConnection.query(dataQuery, dataParams);

    res.json({
      success: true,
      message: "Machines retrieved successfully",
      data: machines,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    console.error("Error fetching machines for search:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/next-code - Lấy mã máy tiếp theo dựa trên prefix (Hãng SX)
app.get("/api/machines/next-code", authenticateToken, async (req, res) => {
  try {
    const { prefix } = req.query;
    if (!prefix) return res.json({ success: true, nextCode: "" });

    const cleanPrefix = prefix
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");

    // Lấy tất cả mã để tìm số lớn nhất
    const [rows] = await tpmConnection.query(
      `SELECT code_machine FROM tb_machine WHERE code_machine LIKE CONCAT(?, '%')`,
      [cleanPrefix]
    );

    let maxSeq = 0;

    rows.forEach((row) => {
      const code = row.code_machine;
      if (code.startsWith(cleanPrefix)) {
        const numberPart = code.slice(cleanPrefix.length);
        // Chỉ lấy phần số để so sánh toán học
        if (/^\d+$/.test(numberPart)) {
          const num = parseInt(numberPart, 10);
          if (num > maxSeq) {
            maxSeq = num;
          }
        }
      }
    });

    const nextSeq = maxSeq + 1;

    // --- SỬA TẠI ĐÂY: CỐ ĐỊNH 5 SỐ ---
    // Luôn luôn padStart(5, "0") bất kể DB đang lưu 3 số hay 4 số
    const seqString = String(nextSeq).padStart(5, "0");
    const nextCode = `${cleanPrefix}${seqString}`;

    res.json({ success: true, message: "OK", data: { nextCode } });
  } catch (error) {
    console.error("Error generating next code:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/:uuid - Get single machine details by UUID
app.get("/api/machines/:uuid", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;

    const [machines] = await tpmConnection.query(
      `
      SELECT 
        m.uuid_machine,
        m.id_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.manufacturer,
        m.price,
        m.date_of_use,
        m.lifespan,
        m.repair_cost,
        m.note,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.is_borrowed_or_rented_or_borrowed_out_name,
        m.is_borrowed_or_rented_or_borrowed_out_date,
        m.is_borrowed_or_rented_or_borrowed_out_return_date,
        m.attribute_machine,
        m.supplier,
        m.power,
        m.pressure,
        m.voltage,
        m.air_volume,
        m.created_at,
        m.updated_at,
        c.name_category,
        c.uuid_category,
        tl.name_location,
        tl.uuid_location,
        mcata.maintenance_content AS maintenance_content,

        -- Thêm thông tin người tạo (creator)
        CASE
          WHEN m.created_by = 99999 THEN '99999'
          WHEN m.created_by = 99990 THEN '99990'
          WHEN m.created_by = 99900 THEN '99900'
          WHEN m.created_by = 99991 THEN '99991'
          WHEN m.created_by = 99992 THEN '99992'
          WHEN m.created_by = 99993 THEN '99993'
          WHEN m.created_by = 99994 THEN '99994'
          WHEN m.created_by = 99995 THEN '99995'
          ELSE creator.ma_nv
        END AS creator_ma_nv,
        CASE
          WHEN m.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.created_by = 99995 THEN 'Viewer (Test)'
          ELSE creator.ten_nv
        END AS creator_ten_nv,

        -- Thêm thông tin người cập nhật (updater)
        CASE
          WHEN m.updated_by = 99999 THEN '99999'
          WHEN m.updated_by = 99990 THEN '99990'
          WHEN m.updated_by = 99900 THEN '99900'
          WHEN m.updated_by = 99991 THEN '99991'
          WHEN m.updated_by = 99992 THEN '99992'
          WHEN m.updated_by = 99993 THEN '99993'
          WHEN m.updated_by = 99994 THEN '99994'
          WHEN m.updated_by = 99995 THEN '99995'
          ELSE updater.ma_nv
        END AS updater_ma_nv,
        CASE
          WHEN m.updated_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.updated_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.updated_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.updated_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.updated_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.updated_by = 99995 THEN 'Viewer (Test)'
          ELSE updater.ten_nv
        END AS updater_ten_nv

      FROM tb_machine m
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
      LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = m.attribute_machine
      LEFT JOIN tb_maintenance_content_machine_type_attribute mcata
        ON mcata.id_machine_type = mt.id_machine_type
        AND mcata.id_machine_attribute <=> ma.id_machine_attribute
      
      -- JOIN sang CSDL HiTimesheet 2 LẦN (cho người tạo và người cập nhật)
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien creator ON creator.id = m.created_by
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien updater ON updater.id = m.updated_by
      
      WHERE m.uuid_machine = ?
      `,
      [uuid]
    );

    if (machines.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Machine not found",
      });
    }

    // Parse maintenance_content (JSON) thành danh sách phẳng để FE dễ render.
    // Có 2 dạng dữ liệu khả dĩ (giữ khả năng tương thích ngược):
    //   1) Object dạng matrix do AdminPage lưu:
    //        { "<contentName>": 0 | 1, ... }
    //      → Chỉ lấy các content có value = 1
    //   2) Array dạng schedule_detail:
    //        [{ id, name, is_check, ... }, ...]
    //   3) Object dạng object-of-objects (legacy):
    //        { "<id>": { name, is_check } }
    const machineRow = machines[0];
    try {
      const rawMC = machineRow.maintenance_content;
      let contentArr = [];
      if (rawMC) {
        const parsed = typeof rawMC === "string" ? JSON.parse(rawMC) : rawMC;
        if (Array.isArray(parsed)) {
          contentArr = parsed
            .filter((it) => it && (it.name || it.id))
            .map((it) => ({
              id: it.id ?? null,
              name: it.name ?? "",
              is_check: !!it.is_check,
            }));
        } else if (parsed && typeof parsed === "object") {
          contentArr = Object.entries(parsed)
            .map(([key, v]) => {
              // Dạng (1): value là 0/1 (hoặc boolean/string)
              if (
                v === 0 ||
                v === 1 ||
                v === true ||
                v === false ||
                typeof v === "string" ||
                typeof v === "number"
              ) {
                const enabled = v === 1 || v === "1" || v === true;
                return enabled
                  ? { id: null, name: key, is_check: false }
                  : null;
              }
              // Dạng (3): value là object { name, is_check }
              if (v && typeof v === "object" && v.name) {
                return {
                  id: key,
                  name: v.name,
                  is_check: !!v.is_check,
                };
              }
              return null;
            })
            .filter(Boolean);
        }
      }
      machineRow.maintenance_content_list = contentArr;
    } catch (e) {
      console.error("Error parsing maintenance_content:", e);
      machineRow.maintenance_content_list = [];
    }

    res.json({
      success: true,
      message: "Machine details retrieved successfully",
      data: machineRow,
    });
  } catch (error) {
    console.error("Error fetching machine details:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/machines/by-serial/:serial - Get machine details by Serial Number
app.get(
  "/api/machines/by-serial/:serial",
  authenticateToken,
  async (req, res) => {
    try {
      const { serial } = req.params;
      const { ticket_type, filter_by_phongban_id } = req.query;

      if (!serial) {
        return res.status(400).json({
          success: false,
          message: "Serial number is required",
        });
      }

      let whereConditions = [`m.serial_machine = ?`];
      let queryParams = [serial];
      let notFoundMessage;

      const filterConditions = getMachineFilterConditions(ticket_type);

      if (filterConditions.where) {
        whereConditions.push(filterConditions.where);
      }

      let joins = [
        `LEFT JOIN tb_category c ON c.id_category = m.id_category`,
        `LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine`,
        `LEFT JOIN tb_location tl ON tl.id_location = ml.id_location`,
      ];

      if (filter_by_phongban_id) {
        joins.push(
          `LEFT JOIN tb_department td ON td.id_department = tl.id_department`
        );
        whereConditions.push(`td.id_phong_ban = ?`);
        queryParams.push(filter_by_phongban_id);
        // Cập nhật thông báo lỗi
        notFoundMessage =
          "Không tìm thấy máy trong phòng ban của bạn, hoặc máy không hợp lệ cho phiếu này.";
      }

      if (!notFoundMessage) {
        notFoundMessage = filterConditions.message;
      }

      const joinClause = joins.join(" \n ");
      const whereClause = `WHERE ${whereConditions.join(" AND ")}`;

      // Truy vấn máy móc, loại máy, và vị trí hiện tại của nó
      const dataQuery = `
      SELECT 
        m.id_machine,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.is_borrowed_or_rented_or_borrowed_out_name,
        m.is_borrowed_or_rented_or_borrowed_out_date,
        m.is_borrowed_or_rented_or_borrowed_out_return_date,
        c.name_category,
        tl.uuid_location,
        tl.name_location,
        tl.id_department as current_department_id
      FROM tb_machine m
      ${joinClause}
      ${whereClause}
      LIMIT 1
    `;

      const [machines] = await tpmConnection.query(dataQuery, queryParams);

      if (machines.length === 0) {
        return res.status(404).json({
          success: false,
          message: notFoundMessage,
        });
      }

      // If ticket_type is inventory and inventory_uuid is provided, resolve snapshot locations
      const { inventory_uuid } = req.query;
      if (ticket_type === "inventory" && inventory_uuid) {
        // 1. Get id_inventory_check and created_at
        const [invCheck] = await tpmConnection.query(
          "SELECT id_inventory_check, created_at FROM tb_inventory_check WHERE uuid_inventory_check = ?",
          [inventory_uuid]
        );
        if (invCheck.length > 0) {
          const idInventory = invCheck[0].id_inventory_check;
          const ticketCreatedAt = invCheck[0].created_at;

          // 2. Fetch snapshot details
          const [allDetails] = await tpmConnection.query(
            "SELECT id_department, list_before_scan FROM tb_inventory_check_detail WHERE id_inventory_check = ?",
            [idInventory]
          );

          const snapshotMachineMap = new Map();
          const inventoriedDeptIds = new Set();
          for (const row of allDetails) {
            inventoriedDeptIds.add(row.id_department);
            let listBeforeScan = [];
            try {
              listBeforeScan =
                typeof row.list_before_scan === "string"
                  ? JSON.parse(row.list_before_scan)
                  : row.list_before_scan || [];
            } catch (e) {
              listBeforeScan = [];
            }
            if (Array.isArray(listBeforeScan)) {
              for (const loc of listBeforeScan) {
                const locUuid = loc.location_uuid;
                const locName = loc.location_name;
                if (loc.machines && Array.isArray(loc.machines)) {
                  for (const m of loc.machines) {
                    if (m.uuid_machine) {
                      snapshotMachineMap.set(m.uuid_machine, {
                        location_uuid: locUuid,
                        location_name: locName,
                        id_department: row.id_department,
                      });
                    }
                  }
                }
              }
            }
          }

          // 3. Map machine with snapshot/history overrides
          const machine = machines[0];
          if (snapshotMachineMap.has(machine.uuid_machine)) {
            const snap = snapshotMachineMap.get(machine.uuid_machine);
            machine.uuid_location = snap.location_uuid;
            machine.name_location = snap.location_name;
          } else if (
            machine.id_machine &&
            machine.current_department_id &&
            inventoriedDeptIds.has(machine.current_department_id)
          ) {
            // Machine was transferred from an uninventoried department after 16:30.
            // Get its location at 16:30 from location history.
            const [historyRows] = await tpmConnection.query(
              `SELECT h.id_from_location, tl.name_location, tl.uuid_location
               FROM tb_machine_location_history h
               LEFT JOIN tb_location tl ON tl.id_location = h.id_from_location
               WHERE h.id_machine = ? AND h.created_at > ?
               ORDER BY h.created_at ASC LIMIT 1`,
              [machine.id_machine, ticketCreatedAt]
            );
            if (historyRows.length > 0) {
              machine.uuid_location = historyRows[0].uuid_location;
              machine.name_location = historyRows[0].name_location || "-";
            }
          }
        }
      }

      res.json({
        success: true,
        message: "Machine details retrieved successfully",
        data: machines[0],
      });
    } catch (error) {
      console.error("Error fetching machine by serial:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// POST /api/machines/batch-check-serials - Batch check serials
app.post(
  "/api/machines/batch-check-serials",
  authenticateToken,
  async (req, res) => {
    try {
      const { serials } = req.body; // ["serial1", "serial2", ...]

      if (!serials || !Array.isArray(serials) || serials.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "No serials provided" });
      }

      // Lọc ra các serial duy nhất
      const uniqueSerials = [...new Set(serials)];

      const [machines] = await tpmConnection.query(
        `
        SELECT 
          m.serial_machine,
          m.NFC_machine,
          m.type_machine,
          m.attribute_machine,
          m.model_machine,
          m.RFID_machine
        FROM tb_machine m
        WHERE m.serial_machine IN (?) OR m.NFC_machine IN (?)
        `,
        [uniqueSerials, uniqueSerials]
      );

      res.json({ success: true, data: machines });
    } catch (error) {
      console.error("Error batch checking serials:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// POST /api/machines/batch-update-rfid - Batch update RFID
app.post(
  "/api/machines/batch-update-rfid",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      const { updates } = req.body; // [{ serial: "s1", rfid: "r1" }, { serial: "s2", rfid: "r2" }]
      const userId = req.user.id;

      if (!updates || !Array.isArray(updates) || updates.length === 0) {
        return res
          .status(400)
          .json({ success: false, message: "No updates provided" });
      }

      await connection.beginTransaction();

      let successCount = 0;
      let errorCount = 0;
      const errors = [];

      // Dùng Promise.all để chạy các lệnh update song song
      const updatePromises = updates.map(async (update, index) => {
        if (!update.serial || !update.rfid) {
          errorCount++;
          errors.push(`Dòng ${index + 1}: Thiếu Serial hoặc RFID.`);
          return;
        }

        try {
          const serialTrimmed = String(update.serial).trim();
          const rfidTrimmed = String(update.rfid).trim();

          // Lấy id_machine & RFID hiện tại
          const [machineRows] = await connection.query(
            "SELECT id_machine, RFID_machine FROM tb_machine WHERE serial_machine = ? LIMIT 1",
            [serialTrimmed]
          );

          if (machineRows.length === 0) {
            errorCount++;
            errors.push(
              `Dòng ${
                index + 1
              }: Không tìm thấy Serial "${serialTrimmed}" để cập nhật.`
            );
            return;
          }

          const machineId = machineRows[0].id_machine;
          const currentRfid = machineRows[0].RFID_machine
            ? String(machineRows[0].RFID_machine).trim()
            : null;

          // Nếu RFID mới giống RFID hiện tại -> coi như thành công, không ghi lịch sử
          if (currentRfid && currentRfid === rfidTrimmed) {
            successCount++;
            return;
          }

          // Kiểm tra xem RFID mới có bị trùng không (trên máy khác)
          const [existingRfid] = await connection.query(
            "SELECT serial_machine FROM tb_machine WHERE RFID_machine = ? AND serial_machine != ?",
            [rfidTrimmed, serialTrimmed]
          );

          if (existingRfid.length > 0) {
            errorCount++;
            errors.push(
              `Dòng ${index + 1} (${
                update.serial
              }): RFID "${rfidTrimmed}" đã tồn tại trên máy "${
                existingRfid[0].serial_machine
              }".`
            );
            return;
          }

          // Thực hiện cập nhật
          const [result] = await connection.query(
            `
            UPDATE tb_machine 
            SET 
              RFID_machine = ?,
              updated_by = ?,
              updated_at = CURRENT_TIMESTAMP
            WHERE serial_machine = ?
            `,
            [rfidTrimmed, userId, serialTrimmed]
          );

          if (result.affectedRows > 0) {
            // Lưu lịch sử RFID sau khi update thành công
            if (rfidTrimmed) {
              await connection.query(
                `
                INSERT INTO tb_machine_rfid_history
                  (id_machine, RFID_machine, created_by, updated_by)
                VALUES (?, ?, ?, ?)
                `,
                [machineId, rfidTrimmed, userId, userId]
              );
              await ensureMachineRfidRegistry(connection, rfidTrimmed, userId);
            }
            if (currentRfid && currentRfid !== rfidTrimmed) {
              const [cntRows] = await connection.query(
                "SELECT COUNT(*) AS c FROM tb_machine WHERE RFID_machine = ?",
                [currentRfid]
              );
              if (cntRows[0].c === 0) {
                await deactivateMachineRfidRegistry(
                  connection,
                  currentRfid,
                  userId
                );
              }
            }
            successCount++;
          } else {
            errorCount++;
            errors.push(
              `Dòng ${index + 1}: Không tìm thấy Serial "${
                update.serial
              }" để cập nhật.`
            );
          }
        } catch (err) {
          errorCount++;
          errors.push(
            `Dòng ${index + 1} (${update.serial}): Lỗi DB - ${err.message}`
          );
        }
      });

      // Chờ tất cả các promise hoàn thành
      await Promise.all(updatePromises);

      // Nếu có bất kỳ lỗi nào, rollback
      if (errorCount > 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Đã xảy ra lỗi, không có máy nào được cập nhật.",
          data: { successCount, errorCount, errors },
        });
      }

      // Nếu không có lỗi, commit transaction
      await connection.commit();
      res.json({
        success: true,
        message: `Đã cập nhật thành công ${successCount} máy.`,
        data: { successCount, errorCount, errors },
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error batch updating RFID:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// POST /api/machines/by-rfid-list - Get multiple machines by a list of RFIDs
app.post("/api/machines/by-rfid-list", authenticateToken, async (req, res) => {
  try {
    const { rfid_list, ticket_type, filter_by_phongban_id } = req.body;

    if (!rfid_list || !Array.isArray(rfid_list) || rfid_list.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Danh sách mã là bắt buộc.",
      });
    }

    // 1. Lọc ra các mã duy nhất và hợp lệ (Input Codes)
    const uniqueCodes = [
      ...new Set(rfid_list.filter((code) => code && code.trim() !== "")),
    ];

    if (uniqueCodes.length === 0) {
      return res.json({
        success: true,
        data: {
          foundMachines: [],
          notFoundRfids: [],
        },
      });
    }

    // 2. Xây dựng điều kiện truy vấn: Tìm trong cả RFID HOẶC NFC
    // Lưu ý: Chúng ta truyền uniqueCodes vào 2 lần cho 2 dấu ?
    let whereConditions = [`(m.RFID_machine IN (?) OR m.NFC_machine IN (?))`];
    let queryParams = [uniqueCodes, uniqueCodes];

    let joins = [
      `LEFT JOIN tb_category c ON c.id_category = m.id_category`,
      `LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine`,
      `LEFT JOIN tb_location tl ON tl.id_location = ml.id_location`,
    ];

    // 3. Áp dụng bộ lọc trạng thái máy dựa trên loại phiếu
    const filterConditions = getMachineFilterConditions(ticket_type);
    if (filterConditions.where) {
      whereConditions.push(filterConditions.where);
    }

    // 4. Áp dụng bộ lọc theo phòng ban (nếu có)
    if (filter_by_phongban_id) {
      joins.push(
        `LEFT JOIN tb_department td ON td.id_department = tl.id_department`
      );
      whereConditions.push(`td.id_phong_ban = ?`);
      queryParams.push(filter_by_phongban_id);
    }

    const joinClause = joins.join(" \n ");
    const whereClause = `WHERE ${whereConditions.join(" AND ")}`;

    // 5. Truy vấn máy móc
    const dataQuery = `
      SELECT 
        m.id_machine,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.is_borrowed_or_rented_or_borrowed_out_name,
        m.is_borrowed_or_rented_or_borrowed_out_date,
        m.is_borrowed_or_rented_or_borrowed_out_return_date,
        c.name_category,
        tl.uuid_location,
        tl.name_location,
        tl.id_department as current_department_id
      FROM tb_machine m
      ${joinClause}
      ${whereClause}
    `;

    const [machines] = await tpmConnection.query(dataQuery, queryParams);

    // If ticket_type is inventory and inventory_uuid is provided, resolve snapshot locations
    const { inventory_uuid } = req.body;
    if (ticket_type === "inventory" && inventory_uuid) {
      // 1. Get id_inventory_check and created_at
      const [invCheck] = await tpmConnection.query(
        "SELECT id_inventory_check, created_at FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [inventory_uuid]
      );
      if (invCheck.length > 0) {
        const idInventory = invCheck[0].id_inventory_check;
        const ticketCreatedAt = invCheck[0].created_at;

        // 2. Fetch snapshot details
        const [allDetails] = await tpmConnection.query(
          "SELECT id_department, list_before_scan FROM tb_inventory_check_detail WHERE id_inventory_check = ?",
          [idInventory]
        );

        const snapshotMachineMap = new Map();
        const inventoriedDeptIds = new Set();
        for (const row of allDetails) {
          inventoriedDeptIds.add(row.id_department);
          let listBeforeScan = [];
          try {
            listBeforeScan =
              typeof row.list_before_scan === "string"
                ? JSON.parse(row.list_before_scan)
                : row.list_before_scan || [];
          } catch (e) {
            listBeforeScan = [];
          }
          if (Array.isArray(listBeforeScan)) {
            for (const loc of listBeforeScan) {
              const locUuid = loc.location_uuid;
              const locName = loc.location_name;
              if (loc.machines && Array.isArray(loc.machines)) {
                for (const m of loc.machines) {
                  if (m.uuid_machine) {
                    snapshotMachineMap.set(m.uuid_machine, {
                      location_uuid: locUuid,
                      location_name: locName,
                      id_department: row.id_department,
                    });
                  }
                }
              }
            }
          }
        }

        // 3. Map machines with snapshot/history overrides
        for (const machine of machines) {
          if (snapshotMachineMap.has(machine.uuid_machine)) {
            const snap = snapshotMachineMap.get(machine.uuid_machine);
            machine.uuid_location = snap.location_uuid;
            machine.name_location = snap.location_name;
          } else if (
            machine.id_machine &&
            machine.current_department_id &&
            inventoriedDeptIds.has(machine.current_department_id)
          ) {
            // Machine was transferred from an uninventoried department after 16:30.
            // Get its location at 16:30 from location history.
            const [historyRows] = await tpmConnection.query(
              `SELECT h.id_from_location, tl.name_location, tl.uuid_location
               FROM tb_machine_location_history h
               LEFT JOIN tb_location tl ON tl.id_location = h.id_from_location
               WHERE h.id_machine = ? AND h.created_at > ?
               ORDER BY h.created_at ASC LIMIT 1`,
              [machine.id_machine, ticketCreatedAt]
            );
            if (historyRows.length > 0) {
              machine.uuid_location = historyRows[0].uuid_location;
              machine.name_location = historyRows[0].name_location || "-";
            }
          }
        }
      }
    }

    // 6. Xác định các Mã không tìm thấy
    // Logic: Duyệt qua các máy tìm thấy, xem mã nào trong danh sách Input khớp với RFID hoặc NFC của máy đó
    const inputSet = new Set(uniqueCodes);
    const foundCodes = new Set();

    machines.forEach((m) => {
      // Nếu RFID của máy nằm trong danh sách input -> Đánh dấu đã tìm thấy
      if (m.RFID_machine && inputSet.has(m.RFID_machine)) {
        foundCodes.add(m.RFID_machine);
      }
      // Nếu NFC của máy nằm trong danh sách input -> Đánh dấu đã tìm thấy
      if (m.NFC_machine && inputSet.has(m.NFC_machine)) {
        foundCodes.add(m.NFC_machine);
      }
    });

    const notFoundCodes = uniqueCodes.filter((code) => !foundCodes.has(code));

    res.json({
      success: true,
      message: "Machine details retrieved successfully",
      data: {
        foundMachines: machines,
        notFoundRfids: notFoundCodes,
        filterMessage: filterConditions.message,
      },
    });
  } catch (error) {
    console.error("Error fetching machines by Code list:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

const getMachineFilterConditions = (ticket_type) => {
  let where = "";
  let message = "Không tìm thấy máy phù hợp với loại phiếu này.";

  // Bảng chú thích các Case:
  // Case 1: (status = 'available' AND is_... IS NULL)
  // Case 2: (status = 'in_use' AND is_... IS NULL)
  // Case 3: (status = 'maintenance' AND is_... IS NULL)
  // Case 5: (status = 'broken' AND is_... IS NULL)
  // Case 6: (status = 'disabled' AND is_... = 'borrowed_out')
  // Case 7,8,9: (status IN ('available', 'in_use', 'broken') AND is_... = 'borrowed')
  // Case 10,11,12: (status IN ('available', 'in_use', 'broken') AND is_... = 'rented')
  // Case 13: (status = 'disabled' AND is_... = 'borrowed_return')
  // Case 14: (status = 'disabled' AND is_... = 'rented_return')

  switch (ticket_type) {
    // a. nhập mua mới (chỉ hiện trường hợp 1)
    case "purchased":
      where = `(m.current_status = 'available' AND m.is_borrowed_or_rented_or_borrowed_out IS NULL)`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng' (không mượn/thuê/cho mượn).";
      break;

    // b. nhập sau bảo trì (chỉ hiện trường hợp 3)
    case "maintenance_return":
      where = `(m.current_status = 'maintenance' AND m.is_borrowed_or_rented_or_borrowed_out IS NULL)`;
      message = "Chỉ nhận những máy có trạng thái 'Bảo trì'.";
      break;

    // c. nhập thuê (chỉ hiện trường hợp 1,13,14)
    case "rented":
      where = `( 
        (m.current_status = 'available' AND m.is_borrowed_or_rented_or_borrowed_out IS NULL) OR 
        (m.current_status = 'disabled' AND m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_return') OR
        (m.current_status = 'disabled' AND m.is_borrowed_or_rented_or_borrowed_out = 'rented_return')
      )`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng' hoặc máy 'Đã trả' (mượn/thuê).";
      break;

    // d. nhập mượn (chỉ hiện trường hợp 1,13,14)
    case "borrowed":
      where = `( 
        (m.current_status = 'available' AND m.is_borrowed_or_rented_or_borrowed_out IS NULL) OR 
        (m.current_status = 'disabled' AND m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_return') OR
        (m.current_status = 'disabled' AND m.is_borrowed_or_rented_or_borrowed_out = 'rented_return')
      )`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng' hoặc máy 'Đã trả' (mượn/thuê).";
      break;

    // e. nhập trả (máy cho mượn) (chỉ hiện trường hợp 6)
    case "borrowed_out_return":
      where = `(m.current_status = 'disabled' AND m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_out')`;
      message = "Chỉ nhận những máy có trạng thái 'Cho mượn'.";
      break;

    // f. xuất thanh lý (chỉ hiện trường hợp 1,2,5)
    case "liquidation":
      where = `(m.current_status IN ('available', 'in_use', 'broken', 'pending_liquidation') AND m.is_borrowed_or_rented_or_borrowed_out IS NULL)`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng', 'Đang sử dụng', 'Máy hư', 'Chờ thanh lý' (không mượn/thuê).";
      break;

    // g. xuất bảo trì (chỉ hiện trường hợp 1,2,5)
    case "maintenance":
      where = `(m.current_status IN ('available', 'in_use', 'broken') AND m.is_borrowed_or_rented_or_borrowed_out IS NULL)`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng', 'Đang sử dụng', 'Máy hư' (không mượn/thuê).";
      break;

    // h. xuất cho mượn (chỉ hiện trường hợp 1,2)
    case "borrowed_out":
      where = `(m.current_status IN ('available', 'in_use') AND m.is_borrowed_or_rented_or_borrowed_out IS NULL)`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng', 'Đang sử dụng' (không mượn/thuê).";
      break;

    // i. xuất trả (máy thuê) (chỉ hiện trường hợp 10,11,12)
    case "rented_return":
      where = `(m.current_status IN ('available', 'in_use', 'broken') AND m.is_borrowed_or_rented_or_borrowed_out = 'rented')`;
      message =
        "Chỉ nhận những máy có trạng thái 'Đang thuê' (Sẵn sàng/Sử dụng/Hư).";
      break;

    // j. xuất trả (máy mượn) (chỉ hiện trường hợp 7,8,9)
    case "borrowed_return":
      where = `(m.current_status IN ('available', 'in_use', 'broken') AND m.is_borrowed_or_rented_or_borrowed_out = 'borrowed')`;
      message =
        "Chỉ nhận những máy có trạng thái 'Đang mượn' (Sẵn sàng/Sử dụng/Hư).";
      break;

    // k. điều chuyển nội bộ (chỉ hiện trường hợp 1,2,5,7,8,9,10,11,12)
    case "internal":
      where = `(
        m.current_status IN ('available', 'in_use', 'broken', 'pending_liquidation') AND 
        (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out IN ('borrowed', 'rented'))
      )`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng', 'Đang sử dụng', 'Máy hư', 'Chờ thanh lý' (bao gồm cả máy đang mượn/thuê).";
      break;

    // l. kiểm kê (chỉ hiện trường hợp 1,2,5)
    case "inventory":
      where = `m.current_status IN ('available', 'in_use', 'broken', 'pending_liquidation')`;
      message =
        "Chỉ nhận những máy có trạng thái 'Sẵn sàng', 'Đang sử dụng', 'Máy hư', 'Chờ thanh lý'.";
      break;

    // Mặc định (nếu ticket_type không xác định, ví dụ: scanner mở trước khi chọn loại phiếu)
    default:
      where = "";
      break;
  }

  return { where, message };
};

// Helper: Tra cứu thông số kỹ thuật mặc định từ tb_machine_type_attribute_specs
const getDefaultSpecsForMachineTypeAndAttribute = async (
  connection,
  type_machine,
  attribute_machine
) => {
  if (!type_machine || type_machine.toString().trim() === "") return null;

  const typeName = type_machine.toString().trim();
  const attrName = attribute_machine
    ? attribute_machine.toString().trim()
    : null;

  try {
    if (attrName) {
      const [rows] = await connection.query(
        `SELECT specs.power, specs.pressure, specs.voltage, specs.air_volume
         FROM tb_machine_type_attribute_specs specs
         JOIN tb_machine_type mt ON mt.id_machine_type = specs.id_machine_type
         JOIN tb_machine_attribute ma ON ma.id_machine_attribute = specs.id_machine_attribute
         WHERE mt.name_machine_type = ? AND ma.name_machine_attribute = ?
         LIMIT 1`,
        [typeName, attrName]
      );
      if (rows.length > 0) {
        return rows[0];
      }
    }

    const [fallbackRows] = await connection.query(
      `SELECT specs.power, specs.pressure, specs.voltage, specs.air_volume
       FROM tb_machine_type_attribute_specs specs
       JOIN tb_machine_type mt ON mt.id_machine_type = specs.id_machine_type
       WHERE mt.name_machine_type = ?
       ORDER BY (specs.id_machine_attribute IS NULL) DESC
       LIMIT 1`,
      [typeName]
    );

    if (fallbackRows.length > 0) {
      return fallbackRows[0];
    }
  } catch (err) {
    console.error("Error looking up default machine specs:", err);
  }

  return null;
};

// GET /api/machines/default-specs - Lấy thông số kỹ thuật mặc định từ loại máy & đặc tính
app.get("/api/machines/default-specs", authenticateToken, async (req, res) => {
  try {
    const { type_machine, attribute_machine } = req.query;
    if (!type_machine) {
      return res.status(400).json({
        success: false,
        message: "type_machine là bắt buộc",
      });
    }

    const defaultSpecs = await getDefaultSpecsForMachineTypeAndAttribute(
      tpmConnection,
      type_machine,
      attribute_machine
    );

    return res.json({
      success: true,
      data: defaultSpecs || {
        power: null,
        pressure: null,
        voltage: null,
        air_volume: null,
      },
    });
  } catch (error) {
    console.error("Error fetching default machine specs:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// POST /api/machines - Create new machine
app.post("/api/machines", authenticateToken, async (req, res) => {
  try {
    const {
      code_machine,
      serial_machine,
      RFID_machine,
      NFC_machine,
      type_machine,
      model_machine,
      manufacturer,
      price,
      date_of_use,
      lifespan,
      repair_cost,
      note,
      current_status,
      name_category,
      attribute_machine,
      supplier,
      power,
      pressure,
      voltage,
      air_volume,
    } = req.body;

    // Validate required fields
    if (!code_machine || !type_machine || !serial_machine || !name_category) {
      return res.status(400).json({
        success: false,
        message: "Mã máy, Loại máy, Serial máy và Phân loại là bắt buộc",
      });
    }

    // Check if code_machine already exists
    const [existingCode] = await tpmConnection.query(
      "SELECT code_machine FROM tb_machine WHERE code_machine = ?",
      [code_machine]
    );

    if (existingCode.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Mã máy đã tồn tại",
      });
    }

    // Check if serial_machine already exists (if provided)
    if (serial_machine) {
      const [existingSerial] = await tpmConnection.query(
        "SELECT serial_machine FROM tb_machine WHERE serial_machine = ?",
        [serial_machine]
      );

      if (existingSerial.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Serial đã tồn tại",
        });
      }
    }

    // Check if RFID_machine already exists (if provided)
    if (RFID_machine && String(RFID_machine).trim() !== "") {
      const rfidTrimmed = String(RFID_machine).trim();
      const [existingRfid] = await tpmConnection.query(
        "SELECT RFID_machine FROM tb_machine WHERE RFID_machine = ?",
        [rfidTrimmed]
      );

      if (existingRfid.length > 0) {
        return res.status(400).json({
          success: false,
          message: "RFID đã tồn tại",
        });
      }
    }

    // Format date to YYYY-MM-DD with timezone handling
    let formattedDate = date_of_use;
    if (date_of_use) {
      const dateObj = new Date(date_of_use);
      const year = dateObj.getFullYear();
      const month = String(dateObj.getMonth() + 1).padStart(2, "0");
      const day = String(dateObj.getDate()).padStart(2, "0");
      formattedDate = `${year}-${month}-${day}`;
    }

    let id_category = null;
    if (name_category) {
      const [cat] = await tpmConnection.query(
        "SELECT id_category FROM tb_category WHERE name_category = ? LIMIT 1",
        [name_category]
      );
      if (cat.length > 0) {
        id_category = cat[0].id_category;
      } else {
        // Nếu vì lý do nào đó không tìm thấy, trả lỗi
        return res.status(404).json({
          success: false,
          message: `Phân loại '${name_category}' không tồn tại.`,
        });
      }
    }

    // Get user ID from token
    const userId = req.user.id;

    // Fallback to default specs from tb_machine_type_attribute_specs if missing
    let finalPower = power;
    let finalPressure = pressure;
    let finalVoltage = voltage;
    let finalAirVolume = air_volume;

    const isMissingSpec = (val) =>
      val === null ||
      val === undefined ||
      val === "" ||
      String(val).trim() === "";

    if (
      isMissingSpec(finalPower) ||
      isMissingSpec(finalPressure) ||
      isMissingSpec(finalVoltage) ||
      isMissingSpec(finalAirVolume)
    ) {
      const defaultSpecs = await getDefaultSpecsForMachineTypeAndAttribute(
        tpmConnection,
        type_machine,
        attribute_machine
      );
      if (defaultSpecs) {
        if (isMissingSpec(finalPower) && defaultSpecs.power != null)
          finalPower = defaultSpecs.power;
        if (isMissingSpec(finalPressure) && defaultSpecs.pressure != null)
          finalPressure = defaultSpecs.pressure;
        if (isMissingSpec(finalVoltage) && defaultSpecs.voltage != null)
          finalVoltage = defaultSpecs.voltage;
        if (isMissingSpec(finalAirVolume) && defaultSpecs.air_volume != null)
          finalAirVolume = defaultSpecs.air_volume;
      }
    }

    // Insert new machine
    const [result] = await tpmConnection.query(
      `
      INSERT INTO tb_machine 
        (code_machine, serial_machine, RFID_machine, NFC_machine, type_machine, model_machine, manufacturer, 
         price, date_of_use, lifespan, repair_cost, note, current_status, id_category,
         attribute_machine, supplier, power, pressure, voltage, air_volume,
         created_by, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        code_machine,
        serial_machine,
        RFID_machine || null,
        NFC_machine || null,
        type_machine || null,
        model_machine || null,
        manufacturer || null,
        price || null,
        formattedDate || null,
        lifespan || null,
        repair_cost || null,
        note || null,
        current_status || "available",
        id_category,
        attribute_machine || null,
        supplier || null,
        finalPower || null,
        finalPressure || null,
        finalVoltage || null,
        finalAirVolume || null,
        userId, // created_by
        userId, // updated_by
      ]
    );

    // Lưu lịch sử RFID nếu có gán RFID lúc tạo
    const rfidToSave =
      RFID_machine && String(RFID_machine).trim() !== ""
        ? String(RFID_machine).trim()
        : null;
    if (rfidToSave) {
      await tpmConnection.query(
        `
        INSERT INTO tb_machine_rfid_history
          (id_machine, RFID_machine, created_by, updated_by)
        VALUES (?, ?, ?, ?)
        `,
        [result.insertId, rfidToSave, userId, userId]
      );
      await ensureMachineRfidRegistry(tpmConnection, rfidToSave, userId);
    }

    // Get the newly created machine
    const [newMachine] = await tpmConnection.query(
      `
      SELECT 
        m.uuid_machine,
        m.serial_machine,
        m.RFID_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.manufacturer,
        m.price,
        m.date_of_use,
        m.lifespan,
        m.repair_cost,
        m.note,
        m.current_status,
        m.attribute_machine,
        m.supplier,
        m.power,
        m.pressure,
        m.voltage,
        m.air_volume,
        m.created_at,
        m.updated_at,
        c.name_category,
        c.id_category,

        -- Thêm thông tin người tạo (creator)
        CASE
          WHEN m.created_by = 99999 THEN '99999'
          WHEN m.created_by = 99990 THEN '99990'
          WHEN m.created_by = 99900 THEN '99900'
          WHEN m.created_by = 99991 THEN '99991'
          WHEN m.created_by = 99992 THEN '99992'
          WHEN m.created_by = 99993 THEN '99993'
          WHEN m.created_by = 99994 THEN '99994'
          WHEN m.created_by = 99995 THEN '99995'
          ELSE creator.ma_nv
        END AS creator_ma_nv,
        CASE
          WHEN m.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.created_by = 99995 THEN 'Viewer (Test)'
          ELSE creator.ten_nv
        END AS creator_ten_nv,

        -- Thêm thông tin người cập nhật (updater)
        CASE
          WHEN m.updated_by = 99999 THEN '99999'
          WHEN m.updated_by = 99990 THEN '99990'
          WHEN m.updated_by = 99900 THEN '99900'
          WHEN m.updated_by = 99991 THEN '99991'
          WHEN m.updated_by = 99992 THEN '99992'
          WHEN m.updated_by = 99993 THEN '99993'
          WHEN m.updated_by = 99994 THEN '99994'
          WHEN m.updated_by = 99995 THEN '99995'
          ELSE updater.ma_nv
        END AS updater_ma_nv,
        CASE
          WHEN m.updated_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.updated_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.updated_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.updated_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.updated_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.updated_by = 99995 THEN 'Viewer (Test)'
          ELSE updater.ten_nv
        END AS updater_ten_nv

      FROM tb_machine m
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien creator ON creator.id = m.created_by
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien updater ON updater.id = m.updated_by
      WHERE m.id_machine = ?
      `,
      [result.insertId]
    );

    res.status(201).json({
      success: true,
      message: "Tạo máy móc thành công",
      data: newMachine[0],
    });
  } catch (error) {
    console.error("Error creating machine:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// PUT /api/machines/:uuid - Update machine by UUID
app.put("/api/machines/:uuid", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;
    const {
      code_machine,
      serial_machine,
      RFID_machine,
      NFC_machine,
      type_machine,
      model_machine,
      manufacturer,
      price,
      date_of_use,
      lifespan,
      repair_cost,
      note,
      current_status,
      is_borrowed_or_rented_or_borrowed_out,
      is_borrowed_or_rented_or_borrowed_out_name,
      is_borrowed_or_rented_or_borrowed_out_date,
      is_borrowed_or_rented_or_borrowed_out_return_date,
      attribute_machine,
      supplier,
      power,
      pressure,
      voltage,
      air_volume,
      name_category,
    } = req.body;

    // Check if machine exists + lấy id_machine & RFID hiện tại để ghi lịch sử khi đổi RFID
    const [existing] = await tpmConnection.query(
      "SELECT id_machine, uuid_machine, RFID_machine FROM tb_machine WHERE uuid_machine = ? LIMIT 1",
      [uuid]
    );

    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Machine not found",
      });
    }

    const machineId = existing[0].id_machine;
    const currentRfid = existing[0].RFID_machine
      ? String(existing[0].RFID_machine).trim()
      : null;

    // Check if code_machine already exists for another machine (if provided)
    if (code_machine) {
      const [existingCode] = await tpmConnection.query(
        "SELECT code_machine FROM tb_machine WHERE code_machine = ? AND uuid_machine != ?",
        [code_machine, uuid]
      );

      if (existingCode.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Mã máy đã tồn tại",
        });
      }
    }

    // Check if serial_machine already exists for another machine (if provided)
    if (serial_machine) {
      const [existingSerial] = await tpmConnection.query(
        "SELECT serial_machine FROM tb_machine WHERE serial_machine = ? AND uuid_machine != ?",
        [serial_machine, uuid]
      );

      if (existingSerial.length > 0) {
        return res.status(400).json({
          success: false,
          message: "Serial đã tồn tại",
        });
      }
    }

    // Check if RFID_machine already exists for another machine (if provided)
    if (RFID_machine && String(RFID_machine).trim() !== "") {
      const rfidTrimmed = String(RFID_machine).trim();
      const [existingRfid] = await tpmConnection.query(
        "SELECT RFID_machine FROM tb_machine WHERE RFID_machine = ? AND uuid_machine != ?",
        [rfidTrimmed, uuid]
      );

      if (existingRfid.length > 0) {
        return res.status(400).json({
          success: false,
          message: "RFID đã tồn tại",
        });
      }
    }

    // Format date to YYYY-MM-DD with timezone handling
    const toMysqlDate = (value) => {
      if (!value) return null;
      const dateObj = new Date(value);
      if (isNaN(dateObj.getTime())) return null;
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, "0");
      const d = String(dateObj.getDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    };

    const formattedDate = toMysqlDate(date_of_use);
    const formattedBorrowDate = toMysqlDate(
      is_borrowed_or_rented_or_borrowed_out_date
    );
    const formattedReturnDate = toMysqlDate(
      is_borrowed_or_rented_or_borrowed_out_return_date
    );

    // Get user ID from token
    const userId = req.user.id;

    // Tra cứu id_category nếu có truyền name_category
    let id_category = undefined;
    if (name_category !== undefined) {
      if (name_category && String(name_category).trim() !== "") {
        const [cat] = await tpmConnection.query(
          "SELECT id_category FROM tb_category WHERE name_category = ? LIMIT 1",
          [String(name_category).trim()]
        );
        if (cat.length > 0) {
          id_category = cat[0].id_category;
        } else {
          return res.status(404).json({
            success: false,
            message: `Phân loại '${name_category}' không tồn tại.`,
          });
        }
      } else {
        id_category = null;
      }
    }

    // Update machine
    await tpmConnection.query(
      `
      UPDATE tb_machine 
      SET 
        code_machine = ?,
        serial_machine = ?,
        RFID_machine = ?,
        NFC_machine = ?,
        type_machine = ?,
        model_machine = ?,
        manufacturer = ?,
        price = ?,
        date_of_use = ?,
        lifespan = ?,
        repair_cost = ?,
        note = ?,
        current_status = ?,
        is_borrowed_or_rented_or_borrowed_out = ?,
        is_borrowed_or_rented_or_borrowed_out_name = ?,
        is_borrowed_or_rented_or_borrowed_out_date = ?,
        is_borrowed_or_rented_or_borrowed_out_return_date = ?,
        attribute_machine = ?,
        supplier = ?,
        power = ?,
        pressure = ?,
        voltage = ?,
        air_volume = ?,
        id_category = CASE WHEN ? = 1 THEN ? ELSE id_category END,
        updated_by = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE uuid_machine = ?
      `,
      [
        code_machine,
        serial_machine,
        RFID_machine || null,
        NFC_machine || null,
        type_machine || null,
        model_machine || null,
        manufacturer || null,
        price || null,
        formattedDate,
        lifespan || null,
        repair_cost || null,
        note || null,
        current_status || "available",
        is_borrowed_or_rented_or_borrowed_out || null,
        is_borrowed_or_rented_or_borrowed_out_name || null,
        formattedBorrowDate,
        formattedReturnDate,
        attribute_machine || null,
        supplier || null,
        power || null,
        pressure || null,
        voltage || null,
        air_volume || null,
        id_category !== undefined ? 1 : 0,
        id_category !== undefined ? id_category : null,
        userId, // updated_by
        uuid,
      ]
    );

    // Lưu lịch sử RFID nếu có đổi RFID
    const newRfid =
      RFID_machine && String(RFID_machine).trim() !== ""
        ? String(RFID_machine).trim()
        : null;
    if (newRfid && newRfid !== currentRfid) {
      await tpmConnection.query(
        `
        INSERT INTO tb_machine_rfid_history
          (id_machine, RFID_machine, created_by, updated_by)
        VALUES (?, ?, ?, ?)
        `,
        [machineId, newRfid, userId, userId]
      );
      await ensureMachineRfidRegistry(tpmConnection, newRfid, userId);
    }
    if (currentRfid && currentRfid !== newRfid) {
      const [cntRows] = await tpmConnection.query(
        "SELECT COUNT(*) AS c FROM tb_machine WHERE RFID_machine = ?",
        [currentRfid]
      );
      if (cntRows[0].c === 0) {
        await deactivateMachineRfidRegistry(tpmConnection, currentRfid, userId);
      }
    }

    // Get updated machine
    const [updated] = await tpmConnection.query(
      `
      SELECT 
        m.uuid_machine,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.manufacturer,
        m.price,
        m.date_of_use,
        m.lifespan,
        m.repair_cost,
        m.note,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.is_borrowed_or_rented_or_borrowed_out_name,
        m.is_borrowed_or_rented_or_borrowed_out_date,
        m.is_borrowed_or_rented_or_borrowed_out_return_date,
        m.attribute_machine,
        m.supplier,
        m.power,
        m.pressure,
        m.voltage,
        m.air_volume,
        m.created_at,
        m.updated_at,
        c.name_category,
        tl.name_location,

        -- Thêm thông tin người tạo (creator)
        CASE
          WHEN m.created_by = 99999 THEN '99999'
          WHEN m.created_by = 99990 THEN '99990'
          WHEN m.created_by = 99900 THEN '99900'
          WHEN m.created_by = 99991 THEN '99991'
          WHEN m.created_by = 99992 THEN '99992'
          WHEN m.created_by = 99993 THEN '99993'
          WHEN m.created_by = 99994 THEN '99994'
          WHEN m.created_by = 99995 THEN '99995'
          ELSE creator.ma_nv
        END AS creator_ma_nv,
        CASE
          WHEN m.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.created_by = 99995 THEN 'Viewer (Test)'
          ELSE creator.ten_nv
        END AS creator_ten_nv,

        -- Thêm thông tin người cập nhật (updater)
        CASE
          WHEN m.updated_by = 99999 THEN '99999'
          WHEN m.updated_by = 99990 THEN '99990'
          WHEN m.updated_by = 99900 THEN '99900'
          WHEN m.updated_by = 99991 THEN '99991'
          WHEN m.updated_by = 99992 THEN '99992'
          WHEN m.updated_by = 99993 THEN '99993'
          WHEN m.updated_by = 99994 THEN '99994'
          WHEN m.updated_by = 99995 THEN '99995'
          ELSE updater.ma_nv
        END AS updater_ma_nv,
        CASE
          WHEN m.updated_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN m.updated_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN m.updated_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN m.updated_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN m.updated_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN m.updated_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN m.updated_by = 99995 THEN 'Viewer (Test)'
          ELSE updater.ten_nv
        END AS updater_ten_nv

      FROM tb_machine m
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien creator ON creator.id = m.created_by
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien updater ON updater.id = m.updated_by
      WHERE m.uuid_machine = ?
      `,
      [uuid]
    );

    res.json({
      success: true,
      message: "Machine updated successfully",
      data: updated[0],
    });
  } catch (error) {
    console.error("Error updating machine:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// POST /api/machines/batch-import - Import multiple machines from Excel
app.post("/api/machines/batch-import", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    const { machines } = req.body;
    const userId = req.user.id;

    if (!machines || !Array.isArray(machines) || machines.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No machine data provided" });
    }

    await connection.beginTransaction();

    const errors = [];
    const successes = [];
    const machinesToInsert = [];

    // --- BƯỚC 0: TIỀN XỬ LÝ DỮ LIỆU (TỰ ĐỘNG TRA CỨU PHÂN LOẠI TỪ CSDL NẾU THIẾU) ---
    const typesNeedingCategory = [
      ...new Set(
        machines
          .filter((m) => !m.name_category || !m.name_category.toString().trim())
          .map((m) => (m.type_machine ? String(m.type_machine).trim() : null))
          .filter(Boolean)
      ),
    ];

    const typeToCategoryMap = new Map();
    if (typesNeedingCategory.length > 0) {
      const [typeCatRows] = await connection.query(
        `SELECT 
          m.type_machine, 
          c.name_category, 
          COUNT(*) as cnt
        FROM tb_machine m
        JOIN tb_category c ON m.id_category = c.id_category
        WHERE m.type_machine IN (?)
        GROUP BY m.type_machine, c.name_category
        ORDER BY cnt DESC`,
        [typesNeedingCategory]
      );

      typeCatRows.forEach((row) => {
        if (!typeToCategoryMap.has(row.type_machine)) {
          typeToCategoryMap.set(row.type_machine, row.name_category);
        }
      });
    }

    // Gán phân loại:
    // 1. Ưu tiên giá trị đọc từ file Excel
    // 2. Nếu để trống, tự động tra cứu từ dữ liệu thực tế trong CSDL
    // 3. Nếu là loại máy mới chưa có trong CSDL: nếu tên bắt đầu bằng "Bộ " thì gán "Phụ tùng vật tư", ngược lại mặc định "Máy móc thiết bị"
    machines.forEach((m) => {
      const type = m.type_machine ? String(m.type_machine).trim() : "";
      if (m.name_category && m.name_category.toString().trim() !== "") {
        m.name_category = m.name_category.toString().trim();
      } else if (type && typeToCategoryMap.has(type)) {
        m.name_category = typeToCategoryMap.get(type);
      } else if (type && type.startsWith("Bộ ")) {
        m.name_category = "Phụ tùng vật tư";
      } else {
        m.name_category = "Máy móc thiết bị";
      }
    });

    // --- BƯỚC 1: KIỂM TRA TRÙNG LẶP SERIAL TRONG NỘI BỘ FILE EXCEL ---
    const serialSeenMap = new Map();
    const duplicateIndices = new Set();

    for (let i = 0; i < machines.length; i++) {
      const line = i + 2;
      const serial = machines[i].serial_machine
        ? String(machines[i].serial_machine).trim()
        : null;

      if (serial) {
        if (serialSeenMap.has(serial)) {
          duplicateIndices.add(i);
          errors.push({
            line,
            serial: serial,
            message: `Serial trùng lặp với dòng ${serialSeenMap.get(
              serial
            )} trong cùng file Excel`,
          });
        } else {
          serialSeenMap.set(serial, line);
        }
      }
    }

    // --- BƯỚC 2: KIỂM TRA TRÙNG LẶP SERIAL VỚI DATABASE ---
    const allUniqueSerials = Array.from(serialSeenMap.keys());
    const existingSerialsSet = new Set();
    if (allUniqueSerials.length > 0) {
      const [rows] = await connection.query(
        "SELECT serial_machine FROM tb_machine WHERE serial_machine IN (?)",
        [allUniqueSerials]
      );
      rows.forEach((r) => existingSerialsSet.add(r.serial_machine));
    }

    // --- BƯỚC 3: CHUẨN BỊ DỮ LIỆU (LOOKUP CATEGORY & SEQUENCE) ---

    // 3.1 Lookup Category (Lúc này tất cả máy đều đã có name_category rồi)
    const categoryNamesInFile = [
      ...new Set(machines.map((m) => m.name_category).filter(Boolean)),
    ];

    let categoryMap = new Map();
    if (categoryNamesInFile.length > 0) {
      const [categories] = await connection.query(
        "SELECT id_category, name_category FROM tb_category WHERE name_category IN (?)",
        [categoryNamesInFile]
      );
      categoryMap = new Map(
        categories.map((c) => [c.name_category, c.id_category])
      );
    }

    const sequenceCache = new Map();

    // --- BƯỚC 4: XỬ LÝ TỪNG DÒNG ---
    for (let i = 0; i < machines.length; i++) {
      if (duplicateIndices.has(i)) continue;

      const machine = machines[i];
      const line = i + 2;
      const serial = machine.serial_machine
        ? String(machine.serial_machine).trim()
        : "";

      // A. Validate dữ liệu cơ bản (Đã bỏ check name_category vì đã gán default)
      if (!serial || !machine.type_machine) {
        errors.push({
          line,
          code: machine.code_machine,
          serial: serial,
          message: "Thiếu thông tin bắt buộc (Serial, Loại máy)",
        });
        continue;
      }

      // B. Check trùng DB
      if (existingSerialsSet.has(serial)) {
        errors.push({
          line,
          code: machine.code_machine,
          serial: serial,
          message: `Serial "${serial}" đã tồn tại trên hệ thống`,
        });
        continue;
      }

      // C. Check Category (Tìm ID từ Tên)
      const id_category = categoryMap.get(machine.name_category);
      if (!id_category) {
        // Trường hợp hãn hữu: DB chưa có loại "Máy móc thiết bị"
        errors.push({
          line,
          code: machine.code_machine,
          serial: serial,
          message: `Phân loại "${machine.name_category}" không tồn tại trong hệ thống. Vui lòng tạo trước.`,
        });
        continue;
      }
      machine.id_category_looked_up = id_category;

      // D. XỬ LÝ SINH MÃ MÁY TỰ ĐỘNG
      if (
        !machine.code_machine ||
        machine.code_machine.toString().trim() === ""
      ) {
        if (!machine.manufacturer) {
          errors.push({
            line,
            serial: serial,
            message:
              "Không có Mã máy và cũng không có Hãng SX để tạo mã tự động",
          });
          continue;
        }

        const prefix = machine.manufacturer
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, "");

        let nextSeq = 1;
        // 1. Lấy số thứ tự tiếp theo
        if (sequenceCache.has(prefix)) {
          nextSeq = sequenceCache.get(prefix); // Lấy trực tiếp số tiếp theo từ cache
        } else {
          // Query DB tìm max
          const [rows] = await connection.query(
            `SELECT code_machine FROM tb_machine WHERE code_machine LIKE CONCAT(?, '%')`,
            [prefix]
          );

          let maxSeqInDb = 0;
          rows.forEach((row) => {
            const code = row.code_machine;
            if (code.startsWith(prefix)) {
              const numberPart = code.slice(prefix.length);
              if (/^\d+$/.test(numberPart)) {
                const num = parseInt(numberPart, 10);
                if (num > maxSeqInDb) {
                  maxSeqInDb = num;
                }
              }
            }
          });
          nextSeq = maxSeqInDb + 1;
        }

        // 2. Format mã: CỐ ĐỊNH 5 SỐ
        const seqString = String(nextSeq).padStart(5, "0");
        machine.code_machine = `${prefix}${seqString}`;

        // 3. Cập nhật cache: Chỉ cần lưu số tiếp theo (đã +1) cho vòng lặp sau
        sequenceCache.set(prefix, nextSeq + 1);
      } else {
        const providedCode = machine.code_machine.toString().trim();
        machine.code_machine = providedCode;

        if (machine.manufacturer) {
          const prefix = machine.manufacturer
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, "");
          if (providedCode.startsWith(prefix)) {
            const numberPart = providedCode.replace(prefix, "");
            if (/^\d+$/.test(numberPart)) {
              const manualSeq = parseInt(numberPart, 10);

              // Lấy giá trị cache hiện tại (nếu có)
              let currentNextSeq = 1;
              if (sequenceCache.has(prefix)) {
                currentNextSeq = sequenceCache.get(prefix);
              }

              // Nếu mã tay nhập (manualSeq) >= số dự kiến tiếp theo
              // Thì cập nhật số tiếp theo phải là manualSeq + 1
              if (manualSeq >= currentNextSeq) {
                sequenceCache.set(prefix, manualSeq + 1);
              }
            }
          }
        }

        const [codeExist] = await connection.query(
          "SELECT id_machine FROM tb_machine WHERE code_machine = ?",
          [providedCode]
        );
        if (codeExist.length > 0) {
          errors.push({
            line,
            serial: serial,
            code: providedCode,
            message: `Mã máy "${providedCode}" đã tồn tại trên hệ thống`,
          });
          continue;
        }
      }

      // E. Xử lý Date
      let formattedDate = null;
      if (machine.date_of_use) {
        if (typeof machine.date_of_use === "number") {
          const jsDate = new Date(
            Math.round((machine.date_of_use - 25569) * 86400 * 1000)
          );
          formattedDate = jsDate.toISOString().split("T")[0];
        } else {
          const dateObj = new Date(machine.date_of_use);
          if (!isNaN(dateObj.getTime())) {
            const year = dateObj.getFullYear();
            const month = String(dateObj.getMonth() + 1).padStart(2, "0");
            const day = String(dateObj.getDate()).padStart(2, "0");
            formattedDate = `${year}-${month}-${day}`;
          }
        }
      }
      machine.formattedDate = formattedDate;

      // F. Xử lý thông số kỹ thuật mặc định nếu trong file Excel để trống
      let finalPower = machine.power;
      let finalPressure = machine.pressure;
      let finalVoltage = machine.voltage;
      let finalAirVolume = machine.air_volume;

      const isMissingSpec = (val) =>
        val === null ||
        val === undefined ||
        val === "" ||
        val === 0 ||
        String(val).trim() === "";

      if (
        isMissingSpec(finalPower) ||
        isMissingSpec(finalPressure) ||
        isMissingSpec(finalVoltage) ||
        isMissingSpec(finalAirVolume)
      ) {
        const specCacheKey = `SPEC_${machine.type_machine}_${machine.attribute_machine || ""}`;
        let defaultSpecs = null;
        if (sequenceCache.has(specCacheKey)) {
          defaultSpecs = sequenceCache.get(specCacheKey);
        } else {
          defaultSpecs = await getDefaultSpecsForMachineTypeAndAttribute(
            connection,
            machine.type_machine,
            machine.attribute_machine
          );
          sequenceCache.set(specCacheKey, defaultSpecs);
        }

        if (defaultSpecs) {
          if (isMissingSpec(finalPower) && defaultSpecs.power != null)
            finalPower = defaultSpecs.power;
          if (isMissingSpec(finalPressure) && defaultSpecs.pressure != null)
            finalPressure = defaultSpecs.pressure;
          if (isMissingSpec(finalVoltage) && defaultSpecs.voltage != null)
            finalVoltage = defaultSpecs.voltage;
          if (isMissingSpec(finalAirVolume) && defaultSpecs.air_volume != null)
            finalAirVolume = defaultSpecs.air_volume;
        }
      }

      machine.power = finalPower;
      machine.pressure = finalPressure;
      machine.voltage = finalVoltage;
      machine.air_volume = finalAirVolume;

      machinesToInsert.push(machine);
    }

    // --- BƯỚC 5: INSERT VÀO DATABASE ---
    for (const m of machinesToInsert) {
      const [insertResult] = await connection.query(
        `INSERT INTO tb_machine 
          (code_machine, serial_machine, RFID_machine, NFC_machine, type_machine, model_machine, manufacturer, 
           price, date_of_use, lifespan, repair_cost, note, current_status, id_category,
           attribute_machine, supplier, power, pressure, voltage, air_volume,
           created_by, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          m.code_machine,
          m.serial_machine,
          m.RFID_machine || null,
          m.NFC_machine || null,
          m.type_machine || null,
          m.model_machine || null,
          m.manufacturer || null,
          m.price || null,
          m.formattedDate || null,
          m.lifespan || null,
          m.repair_cost || null,
          m.note || null,
          "available",
          m.id_category_looked_up,
          m.attribute_machine || null,
          m.supplier || null,
          m.power || null,
          m.pressure || null,
          m.voltage || null,
          m.air_volume || null,
          userId,
          userId,
        ]
      );

      // Lưu lịch sử RFID nếu file excel có RFID_machine
      const rfidToSave =
        m.RFID_machine && String(m.RFID_machine).trim() !== ""
          ? String(m.RFID_machine).trim()
          : null;
      if (rfidToSave) {
        await connection.query(
          `
          INSERT INTO tb_machine_rfid_history
            (id_machine, RFID_machine, created_by, updated_by)
          VALUES (?, ?, ?, ?)
          `,
          [insertResult.insertId, rfidToSave, userId, userId]
        );
        await ensureMachineRfidRegistry(connection, rfidToSave, userId);
      }

      successes.push({
        code: m.code_machine,
        serial: m.serial_machine,
        type: m.type_machine,
        attribute: m.attribute_machine,
        model: m.model_machine,
      });
    }

    await connection.commit();

    res.status(201).json({
      success: true,
      message: "Import processing complete",
      data: {
        successCount: successes.length,
        errorCount: errors.length,
        successes,
        errors,
      },
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error during batch import:", error);
    res.status(500).json({
      success: false,
      message: "Lỗi nhập file",
      error: error.message,
    });
  } finally {
    connection.release();
  }
});

// POST /api/machines/resolve-target - Xác định mục tiêu cần tìm
app.post(
  "/api/machines/resolve-target",
  authenticateToken,
  async (req, res) => {
    try {
      const { keyword, keywords } = req.body; // Hỗ trợ cả keyword đơn và keywords mảng

      // Xử lý cả hai trường hợp: keyword đơn hoặc keywords mảng
      let keywordList = [];
      if (keywords && Array.isArray(keywords)) {
        keywordList = keywords;
      } else if (keyword) {
        keywordList = [keyword];
      } else {
        return res.status(400).json({
          success: false,
          message: "Vui lòng nhập thông tin tìm kiếm.",
        });
      }

      // Làm sạch và loại bỏ trùng lặp
      const cleanKeywords = [
        ...new Set(keywordList.map((k) => k.trim()).filter((k) => k)),
      ];

      if (cleanKeywords.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Vui lòng nhập ít nhất một thông tin tìm kiếm hợp lệ.",
        });
      }

      // Tìm tất cả máy khớp với danh sách keywords
      const targets = [];
      const errors = [];

      for (const cleanKey of cleanKeywords) {
        try {
          const [machines] = await tpmConnection.query(
            `SELECT * FROM tb_machine 
           WHERE serial_machine = ? 
           OR code_machine = ? 
           OR NFC_machine = ? 
           OR RFID_machine = ? 
           LIMIT 1`,
            [cleanKey, cleanKey, cleanKey, cleanKey]
          );

          if (machines.length === 0) {
            errors.push({
              keyword: cleanKey,
              message: `Không tìm thấy máy nào khớp với "${cleanKey}".`,
            });
            continue;
          }

          const machine = machines[0];

          // Kiểm tra xem máy có RFID để dò không
          if (!machine.RFID_machine || machine.RFID_machine.trim() === "") {
            errors.push({
              keyword: cleanKey,
              message: `Máy "${machine.type_machine} ${machine.attribute_machine || ""} ${machine.model_machine ? `- ${machine.model_machine}` : ""}" (Serial: ${machine.serial_machine}) chưa được gán thẻ RFID.`,
            });
            continue;
          }

          targets.push({
            targetRfid: machine.RFID_machine,
            info: {
              name: `${machine.type_machine} ${machine.attribute_machine || ""} ${machine.model_machine ? `- ${machine.model_machine}` : ""}`,
              serial: machine.serial_machine,
              code: machine.code_machine,
              status: machine.current_status,
            },
          });
        } catch (err) {
          errors.push({
            keyword: cleanKey,
            message: `Lỗi khi xử lý "${cleanKey}": ${err.message}`,
          });
        }
      }

      // Nếu không có target nào hợp lệ
      if (targets.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Không có máy nào hợp lệ để dò tìm.",
          errors: errors,
        });
      }

      // Trả về kết quả (có thể có một số lỗi nhưng vẫn có targets hợp lệ)
      res.json({
        success: true,
        data: targets.length === 1 ? targets[0] : targets, // Giữ backward compatibility
        targets: targets, // Luôn trả về mảng
        errors: errors.length > 0 ? errors : undefined,
      });
    } catch (error) {
      console.error("Error resolving target:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// MARK: DEPARTMENTS

// GET /api/departments - Get all departments
app.get("/api/departments", authenticateToken, async (req, res) => {
  try {
    const [departments] = await tpmConnection.query(
      `
      SELECT 
        td.uuid_department, 
        td.name_department,
        COUNT(CASE 
          WHEN m.id_machine IS NOT NULL 
               AND m.current_status != 'liquidation'
               AND m.current_status != 'temporary'
               AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
          THEN 1 
          ELSE NULL 
        END) AS machine_count
      FROM tb_department td
      LEFT JOIN tb_location tl ON tl.id_department = td.id_department
      LEFT JOIN tb_machine_location ml ON ml.id_location = tl.id_location
      LEFT JOIN tb_machine m ON m.id_machine = ml.id_machine
      GROUP BY td.id_department, td.name_department, td.uuid_department
      ORDER BY td.id_department ASC
      `
    );

    res.json({
      success: true,
      message: "Departments retrieved successfully",
      data: departments,
    });
  } catch (error) {
    console.error("Error fetching departments:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// MARK: LOCATIONS

// GET /api/locations - Get all locations for dropdowns
app.get("/api/locations", authenticateToken, async (req, res) => {
  try {
    const { filter_type, department_uuid, id_department } = req.query;

    let query = `
      SELECT 
        tl.uuid_location, 
        tl.name_location,
        td.name_department,
        td.uuid_department,
        COUNT(CASE 
          WHEN m.id_machine IS NOT NULL 
               AND m.current_status != 'liquidation'
               AND m.current_status != 'temporary'
               AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
          THEN 1 
          ELSE NULL 
        END) AS machine_count
      FROM tb_location tl
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      LEFT JOIN tb_machine_location ml ON ml.id_location = tl.id_location
      LEFT JOIN tb_machine m ON m.id_machine = ml.id_machine
    `;
    let params = [];
    let whereConditions = [];

    if (department_uuid) {
      whereConditions.push(`td.uuid_department = ?`);
      params.push(department_uuid);
    }

    if (id_department) {
      whereConditions.push(`tl.id_department = ?`);
      params.push(id_department);
    }

    if (filter_type === "internal") {
      whereConditions.push(
        `(td.name_department NOT LIKE '%Đơn vị bên ngoài%' OR td.name_department IS NULL)`
      );
    } else if (filter_type === "warehouse_only") {
      whereConditions.push(`tl.name_location LIKE '%Kho%'`);
    } else if (filter_type === "external_only") {
      whereConditions.push(`td.name_department LIKE '%Đơn vị bên ngoài%'`);
    }

    if (whereConditions.length > 0) {
      query += ` WHERE ${whereConditions.join(" AND ")}`;
    }

    query += ` GROUP BY tl.id_location, tl.name_location, td.name_department, td.uuid_department`;

    const [locations] = await tpmConnection.query(query, params);

    res.json({
      success: true,
      message: "Locations retrieved successfully",
      data: locations,
    });
  } catch (error) {
    console.error("Error fetching locations:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// MARK: IMPORT OPERATIONS

// POST /api/imports - Create new import slip
app.post(
  "/api/imports",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const {
        to_location_uuid,
        import_type,
        import_date,
        note,
        is_borrowed_or_rented_or_borrowed_out_name,
        is_borrowed_or_rented_or_borrowed_out_date,
        is_borrowed_or_rented_or_borrowed_out_return_date,
      } = req.body;
      const machines = JSON.parse(req.body.machines || "[]");

      // Validate required fields
      if (!to_location_uuid || !import_type || !import_date) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Vị trí nhập, loại nhập và ngày nhập là bắt buộc",
        });
      }

      let to_location_id = null;
      if (to_location_uuid) {
        const [toLoc] = await connection.query(
          "SELECT id_location FROM tb_location WHERE uuid_location = ?",
          [to_location_uuid]
        );
        if (toLoc.length === 0) {
          await connection.rollback();
          return res
            .status(404)
            .json({ success: false, message: "Không tìm thấy vị trí nhập." });
        }
        to_location_id = toLoc[0].id_location;
      }

      const isBorrowOrRent = ["borrowed", "rented"].includes(import_type);
      if (
        isBorrowOrRent &&
        (!is_borrowed_or_rented_or_borrowed_out_name ||
          !is_borrowed_or_rented_or_borrowed_out_date)
      ) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Tên người/đơn vị và Ngày mượn/thuê là bắt buộc.",
        });
      }

      let attachedFileString = null;
      if (req.files && req.files.length > 0) {
        // 1. Tạo một mảng các "promise" upload
        const uploadPromises = req.files.map((file) => uploadFileToDrive(file));

        // 2. Chờ tất cả upload hoàn thành song song
        const fileInfos = await Promise.all(uploadPromises);

        // 3. Lọc kết quả và tạo chuỗi
        const attachedFilePairs = fileInfos
          .filter((fileInfo) => fileInfo && fileInfo.link) // Lọc ra các file upload lỗi (null)
          .map((fileInfo) => `${fileInfo.name}|${fileInfo.link}`); // Định dạng: TenFile.pdf|LinkCuaFile

        attachedFileString = attachedFilePairs.join("; ");
      }

      // Format date
      const dateObj = new Date(import_date);
      const formattedDate = `${dateObj.getFullYear()}-${String(
        dateObj.getMonth() + 1
      ).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;

      const userId = req.user.id;

      // Insert import slip
      const [importResult] = await connection.query(
        `
      INSERT INTO tb_machine_import 
        (to_location_id, import_type, import_date, status, note, created_by, updated_by,
         is_borrowed_or_rented_or_borrowed_out_name,
         is_borrowed_or_rented_or_borrowed_out_date,
         is_borrowed_or_rented_or_borrowed_out_return_date,
         attached_file) 
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          to_location_id,
          import_type,
          formattedDate,
          note || null,
          userId,
          userId,
          isBorrowOrRent ? is_borrowed_or_rented_or_borrowed_out_name : null,
          isBorrowOrRent ? is_borrowed_or_rented_or_borrowed_out_date : null,
          isBorrowOrRent
            ? is_borrowed_or_rented_or_borrowed_out_return_date || null
            : null,
          attachedFileString || null,
        ]
      );

      const importId = importResult.insertId;

      // Insert import details if machines provided
      if (machines && Array.isArray(machines) && machines.length > 0) {
        for (const machine of machines) {
          if (!machine.uuid_machine) continue; // Bỏ qua nếu không có uuid

          // 1. Tra cứu id_machine, trạng thái và vị trí hiện tại
          const [machineResult] = await connection.query(
            `SELECT m.id_machine, m.current_status, m.is_borrowed_or_rented_or_borrowed_out, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [machine.uuid_machine]
          );

          if (machineResult.length === 0) {
            await connection.rollback();
            return res.status(404).json({
              success: false,
              message: `Máy có UUID ${machine.uuid_machine} không tồn tại.`,
            });
          }

          const {
            id_machine,
            current_status,
            is_borrowed_or_rented_or_borrowed_out,
            id_location,
          } = machineResult[0];

          // 2. Kiểm tra trạng thái máy (chỉ cho phép nhập máy không phải 'liquidation' hoặc 'disabled')
          let isValid = false;
          let errorMessage = `Máy ${machine.uuid_machine} (Trạng thái: ${
            current_status || "NULL"
          }, Mượn/Thuê: ${
            is_borrowed_or_rented_or_borrowed_out || "NULL"
          }) không hợp lệ cho loại phiếu '${import_type}'.`;

          switch (import_type) {
            // a. nhập mua mới (case 1)
            case "purchased":
              if (
                current_status === "available" &&
                is_borrowed_or_rented_or_borrowed_out === null
              ) {
                isValid = true;
              }
              break;

            // b. nhập sau bảo trì (case 3)
            case "maintenance_return":
              if (
                current_status === "maintenance" &&
                is_borrowed_or_rented_or_borrowed_out === null
              ) {
                isValid = true;
              }
              break;

            // c. nhập thuê (case 1, 13, 14)
            case "rented":
            // d. nhập mượn (case 1, 13, 14)
            case "borrowed":
              if (
                (current_status === "available" &&
                  is_borrowed_or_rented_or_borrowed_out === null) ||
                (current_status === "disabled" &&
                  is_borrowed_or_rented_or_borrowed_out ===
                    "borrowed_return") ||
                (current_status === "disabled" &&
                  is_borrowed_or_rented_or_borrowed_out === "rented_return")
              ) {
                isValid = true;
              }
              break;

            // e. nhập trả (máy cho mượn) (case 6)
            case "borrowed_out_return":
              if (
                current_status === "disabled" &&
                is_borrowed_or_rented_or_borrowed_out === "borrowed_out"
              ) {
                isValid = true;
              }
              break;

            default:
              isValid = false;
              errorMessage = `Loại phiếu nhập '${import_type}' không có quy tắc kiểm tra hợp lệ.`;
          }

          if (!isValid) {
            await connection.rollback();
            return res.status(400).json({
              success: false,
              message: errorMessage,
            });
          }

          // 3. Chèn chi tiết phiếu nhập (sử dụng idMachine đã tra cứu, ghi nhận vị trí)
          await connection.query(
            `
          INSERT INTO tb_machine_import_detail 
            (id_machine_import, id_machine, note, created_by, updated_by, from_location_id, to_location_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
            [
              importId,
              id_machine,
              machine.note || null,
              userId,
              userId,
              id_location,
              to_location_id,
            ]
          );
        }
      }

      await connection.commit();

      // Get created import with details
      const [importData] = await connection.query(
        `
      SELECT 
        i.uuid_machine_import,
        i.import_type,
        i.import_date,
        i.status,
        i.note,
        i.created_at,
        i.updated_at,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name
      FROM tb_machine_import i
      LEFT JOIN tb_location tl ON tl.id_location = i.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      WHERE i.id_machine_import = ?
      `,
        [importId]
      );

      const [details] = await connection.query(
        `
      SELECT 
        d.note,
        d.created_at,
        d.updated_at,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.serial_machine
      FROM tb_machine_import_detail d
      LEFT JOIN tb_machine m ON m.id_machine = d.id_machine
      WHERE d.id_machine_import = ?
      `,
        [importId]
      );

      res
        .status(201)
        .json({ success: true, message: "Tạo phiếu nhập thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error creating import:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// GET /api/imports - Get all import slips with pagination
app.get("/api/imports", authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const search = req.query.search || "";
    const status = req.query.status || "";
    const import_type = req.query.import_type || "";
    const date_from = req.query.date_from || "";
    const date_to = req.query.date_to || "";
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let params = [];

    if (search) {
      whereConditions.push(`(i.note LIKE ? OR tl.name_location LIKE ?)`);
      params.push(`%${search}%`, `%${search}%`);
    }

    if (status) {
      whereConditions.push(`i.status = ?`);
      params.push(status);
    }

    if (import_type) {
      whereConditions.push(`i.import_type = ?`);
      params.push(import_type);
    }

    if (date_from) {
      whereConditions.push(`DATE(i.import_date) >= ?`);
      params.push(date_from);
    }

    if (date_to) {
      whereConditions.push(`DATE(i.import_date) <= ?`);
      params.push(date_to);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // Get total count
    const [countResult] = await tpmConnection.query(
      `
      SELECT COUNT(*) as total
      FROM tb_machine_import i
      LEFT JOIN tb_location tl ON tl.id_location = i.to_location_id
      ${whereClause}
      `,
      params
    );

    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    // Get paginated data
    const [imports] = await tpmConnection.query(
      `
      SELECT 
        i.uuid_machine_import,
        i.import_type,
        i.import_date,
        i.status,
        i.note,
        MAX(i.quantity) as quantity,
        i.created_at,
        i.updated_at,
        i.approval_flow,
        i.is_borrowed_or_rented_or_borrowed_out_name,
        i.is_borrowed_or_rented_or_borrowed_out_date,
        i.is_borrowed_or_rented_or_borrowed_out_return_date,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name,
        COUNT(d.id_machine) as machine_count,
        COALESCE(MAX(i.quantity), COUNT(d.id_machine)) as quantity_display
      FROM tb_machine_import i
      LEFT JOIN tb_location tl ON tl.id_location = i.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      LEFT JOIN tb_machine_import_detail d ON d.id_machine_import = i.id_machine_import
      ${whereClause}
      GROUP BY i.id_machine_import
      ORDER BY i.import_date DESC, i.created_at DESC
      LIMIT ? OFFSET ?
      `,
      [...params, limit, offset]
    );

    const enrichedImports = await Promise.all(
      imports.map(async (item) => {
        if (item.approval_flow) {
          item.approval_flow = await enrichApprovalFlowWithNames(
            item.approval_flow
          );
        }
        return item;
      })
    );

    res.json({
      success: true,
      message: "Imports retrieved successfully",
      data: enrichedImports,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    console.error("Error fetching imports:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/imports/stats - Get import ticket statistics
app.get("/api/imports/stats", authenticateToken, async (req, res) => {
  try {
    // Get counts by status
    const [statusStats] = await tpmConnection.query(
      `
      SELECT 
        status,
        COUNT(*) as count
      FROM tb_machine_import
      GROUP BY status
      `
    );

    // Get counts by import_type
    const [typeStats] = await tpmConnection.query(
      `
      SELECT 
        import_type,
        COUNT(*) as count
      FROM tb_machine_import
      GROUP BY import_type
      `
    );

    // Transform to object format
    const stats = {
      byStatus: {
        draft: 0,
        pending: 0,
        completed: 0,
        cancelled: 0,
      },
      byType: {
        purchased: 0,
        maintenance_return: 0,
        rented: 0,
        borrowed: 0,
        borrowed_out_return: 0,
      },
    };

    statusStats.forEach((row) => {
      if (row.status === "draft") {
        stats.byStatus.draft += row.count;
      } else if (
        row.status === "pending" ||
        row.status === "pending_approval"
      ) {
        stats.byStatus.pending += row.count;
      } else if (row.status === "completed") {
        stats.byStatus.completed += row.count;
      } else if (row.status === "cancelled") {
        stats.byStatus.cancelled += row.count;
      }
    });

    typeStats.forEach((row) => {
      if (row.import_type === "purchased") {
        stats.byType.purchased = row.count;
      } else if (row.import_type === "maintenance_return") {
        stats.byType.maintenance_return = row.count;
      } else if (row.import_type === "rented") {
        stats.byType.rented = row.count;
      } else if (row.import_type === "borrowed") {
        stats.byType.borrowed = row.count;
      } else if (row.import_type === "borrowed_out_return") {
        stats.byType.borrowed_out_return = row.count;
      }
    });

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    console.error("Error fetching import stats:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/imports/:uuid - Get import details by UUID
app.get("/api/imports/:uuid", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;
    const currentUserId = req.user.id;

    // 1. Truy vấn ID nội bộ và kiểm tra sự tồn tại
    const [idResult] = await tpmConnection.query(
      "SELECT id_machine_import FROM tb_machine_import WHERE uuid_machine_import = ?",
      [uuid]
    );

    if (idResult.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Import not found",
      });
    }

    const importId = idResult[0].id_machine_import;

    // 2. Truy vấn chi tiết phiếu (không bao gồm ID nội bộ)
    const [imports] = await tpmConnection.query(
      `
      SELECT 
        i.uuid_machine_import,
        i.import_type,
        i.import_date,
        i.status,
        i.note,
        i.quantity,
        i.attached_file,
        i.approval_flow,
        i.expansion_field,
        i.created_at,
        i.updated_at,
        i.created_by,
        i.is_borrowed_or_rented_or_borrowed_out_name,
        i.is_borrowed_or_rented_or_borrowed_out_date,
        i.is_borrowed_or_rented_or_borrowed_out_return_date,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name,
        
        -- Dùng CASE để điền thông tin user ảo (test users)
        CASE
          WHEN i.created_by = 99999 THEN '99999'
          WHEN i.created_by = 99990 THEN '99990'
          WHEN i.created_by = 99900 THEN '99900'
          WHEN i.created_by = 99991 THEN '99991'
          WHEN i.created_by = 99992 THEN '99992'
          WHEN i.created_by = 99993 THEN '99993'
          WHEN i.created_by = 99994 THEN '99994'
          WHEN i.created_by = 99995 THEN '99995'
          ELSE nv.ma_nv
        END AS creator_ma_nv, -- Đặt tên mới

        CASE
          WHEN i.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN i.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN i.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN i.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN i.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN i.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN i.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN i.created_by = 99995 THEN 'Viewer (Test)'
          ELSE nv.ten_nv
        END AS creator_ten_nv -- Đặt tên mới

      FROM tb_machine_import i
      LEFT JOIN tb_location tl ON tl.id_location = i.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      
      -- JOIN sang CSDL thứ 2 (dataHiTimesheet_database)
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien nv ON nv.id = i.created_by
      
      WHERE i.uuid_machine_import = ?
      `,
      [uuid]
    );

    if (imports.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Import not found",
      });
    }

    // 3. Truy vấn chi tiết máy móc (sử dụng ID nội bộ đã lấy)
    const [details] = await tpmConnection.query(
      `
      SELECT 
        d.note,
        d.created_at,
        d.updated_at,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.serial_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        c.uuid_category,
        c.name_category,
        tl.name_location
      FROM tb_machine_import_detail d
      LEFT JOIN tb_machine m ON m.id_machine = d.id_machine
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      WHERE d.id_machine_import = ?
      `,
      [importId]
    );

    const ticketData = imports[0];

    if (ticketData.approval_flow) {
      ticketData.approval_flow = await enrichApprovalFlowWithNames(
        ticketData.approval_flow
      );
    }

    // Tính toán cờ is_creator
    const isCreator = ticketData.created_by === currentUserId;
    delete ticketData.created_by;

    res.json({
      success: true,
      message: "Import details retrieved successfully",
      data: {
        import: {
          ...ticketData,
          is_creator: isCreator,
        },
        details: details,
      },
    });
  } catch (error) {
    console.error("Error fetching import details:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// PUT /api/imports/:uuid/status - Update import status
app.put("/api/imports/:uuid/status", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    await connection.beginTransaction();

    const { uuid } = req.params;
    const { status } = req.body;

    if (
      !status ||
      !["draft", "pending", "completed", "cancelled"].includes(status)
    ) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Invalid status",
      });
    }

    const userId = req.user.id;

    // MODIFIED: Fetch more data from ticket
    const [existing] = await connection.query(
      `
      SELECT 
        i.id_machine_import, 
        i.to_location_id, 
        i.import_type,
        i.created_by,
        i.is_borrowed_or_rented_or_borrowed_out_name,
        i.is_borrowed_or_rented_or_borrowed_out_date,
        i.is_borrowed_or_rented_or_borrowed_out_return_date,
        l.name_location
      FROM tb_machine_import i
      LEFT JOIN tb_location l ON l.id_location = i.to_location_id
      WHERE i.uuid_machine_import = ?
      `,
      [uuid]
    );

    if (existing.length === 0) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Import not found",
      });
    }

    const {
      id_machine_import,
      to_location_id,
      import_type,
      created_by,
      name_location, // NEW
      is_borrowed_or_rented_or_borrowed_out_name, // NEW
      is_borrowed_or_rented_or_borrowed_out_date, // NEW
      is_borrowed_or_rented_or_borrowed_out_return_date, // NEW
    } = existing[0];

    if (status === "cancelled") {
      // Kiểm tra quyền (Admin hoặc Người tạo)
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      if (!isAdmin && created_by !== userId) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền hủy phiếu này",
        });
      }
    } else if (status === "completed") {
      // Chỉ Admin mới được DUYỆT
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      if (!isAdmin) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền duyệt phiếu này",
        });
      }
    }

    // 1. Update ticket status
    await connection.query(
      `
      UPDATE tb_machine_import 
      SET status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE uuid_machine_import = ?
      `,
      [status, userId, uuid]
    );

    // 2. UNCOMMENTED AND UPDATED
    if (status === "completed") {
      const ticketBorrowInfo = {
        name: is_borrowed_or_rented_or_borrowed_out_name,
        date: is_borrowed_or_rented_or_borrowed_out_date,
        return_date: is_borrowed_or_rented_or_borrowed_out_return_date,
      };

      await updateMachineLocationAndStatus(
        connection,
        "import",
        id_machine_import,
        to_location_id,
        name_location,
        status,
        import_type,
        ticketBorrowInfo,
        created_by
      );
    }

    await connection.commit();

    res.json({
      success: true,
      message: "Import status updated successfully",
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error updating import status:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  } finally {
    connection.release();
  }
});

// PUT /api/imports/:uuid - Update draft import ticket
app.put(
  "/api/imports/:uuid",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { uuid } = req.params;
      const {
        to_location_uuid,
        import_type,
        import_date,
        note,
        machines: machinesJson,
        is_borrowed_or_rented_or_borrowed_out_name,
        is_borrowed_or_rented_or_borrowed_out_date,
        is_borrowed_or_rented_or_borrowed_out_return_date,
      } = req.body;

      const machines = JSON.parse(machinesJson || "[]");
      const userId = req.user.id;

      // Kiểm tra quyền: chỉ admin hoặc phòng cơ điện
      let user_phongban_id = null;
      if (userId >= 90000) {
        user_phongban_id = req.user.phongban_id;
      } else {
        const [userInfo] = await dataHiTimesheetConnection.query(
          `SELECT pb.id AS id_phong_ban 
           FROM sync_nhan_vien nv 
           LEFT JOIN sync_bo_phan bp ON bp.id = nv.id_bo_phan 
           LEFT JOIN sync_phong_ban pb ON pb.id = bp.id_phong_ban 
           WHERE nv.id = ?`,
          [userId]
        );
        user_phongban_id = userInfo[0]?.id_phong_ban;
      }

      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");
      const isPhongCoDien = Number(user_phongban_id) === 14;

      if (!isAdmin && !isPhongCoDien) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền chỉnh sửa phiếu này",
        });
      }

      // Kiểm tra phiếu tồn tại và ở trạng thái draft
      const [existing] = await connection.query(
        "SELECT id_machine_import, status, attached_file FROM tb_machine_import WHERE uuid_machine_import = ?",
        [uuid]
      );

      if (existing.length === 0) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "Không tìm thấy phiếu nhập",
        });
      }

      if (existing[0].status !== "draft") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Chỉ có thể chỉnh sửa phiếu ở trạng thái nháp",
        });
      }

      const id_machine_import = existing[0].id_machine_import;
      const oldAttachedFile = existing[0].attached_file;

      // Xử lý location
      let to_location_id = null;
      if (to_location_uuid) {
        const [locRes] = await connection.query(
          "SELECT id_location FROM tb_location WHERE uuid_location = ?",
          [to_location_uuid]
        );
        if (locRes.length === 0) {
          await connection.rollback();
          return res.status(404).json({
            success: false,
            message: "Không tìm thấy vị trí nhập",
          });
        }
        to_location_id = locRes[0].id_location;
      }

      // Xử lý file đính kèm mới
      let attachedFileString = oldAttachedFile;
      if (req.files && req.files.length > 0) {
        const uploadPromises = req.files.map((file) => uploadFileToDrive(file));
        const fileInfos = await Promise.all(uploadPromises);
        const validFiles = fileInfos.filter((f) => f && f.link);
        const newFilesString = validFiles
          .map((f) => `${f.name}|${f.link}`)
          .join("; ");

        // Merge với file cũ
        if (oldAttachedFile && newFilesString) {
          attachedFileString = `${oldAttachedFile}; ${newFilesString}`;
        } else if (newFilesString) {
          attachedFileString = newFilesString;
        }
      }

      const isBorrowOrRent = ["borrowed", "rented"].includes(import_type);

      // Cập nhật thông tin phiếu (location, type, note, file, created_by - KHÔNG cập nhật date)
      await connection.query(
        `UPDATE tb_machine_import 
         SET to_location_id = ?, 
             import_type = ?, 
             note = ?,
             created_by = ?,
             updated_by = ?, 
             updated_at = CURRENT_TIMESTAMP,
             attached_file = ?,
             is_borrowed_or_rented_or_borrowed_out_name = ?,
             is_borrowed_or_rented_or_borrowed_out_date = ?,
             is_borrowed_or_rented_or_borrowed_out_return_date = ?
         WHERE uuid_machine_import = ?`,
        [
          to_location_id,
          import_type || null,
          note || null,
          userId,
          userId,
          attachedFileString,
          isBorrowOrRent ? is_borrowed_or_rented_or_borrowed_out_name : null,
          isBorrowOrRent ? is_borrowed_or_rented_or_borrowed_out_date : null,
          isBorrowOrRent
            ? is_borrowed_or_rented_or_borrowed_out_return_date || null
            : null,
          uuid,
        ]
      );

      // Xóa các máy móc cũ
      await connection.query(
        "DELETE FROM tb_machine_import_detail WHERE id_machine_import = ?",
        [id_machine_import]
      );

      // Thêm máy móc mới
      if (machines && machines.length > 0) {
        for (const machine of machines) {
          if (!machine.uuid_machine) continue;

          const [machineResult] = await connection.query(
            `SELECT m.id_machine, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [machine.uuid_machine]
          );

          if (machineResult.length > 0) {
            const { id_machine, id_location } = machineResult[0];
            await connection.query(
              `INSERT INTO tb_machine_import_detail (id_machine_import, id_machine, note, created_by, updated_by, from_location_id, to_location_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                id_machine_import,
                id_machine,
                machine.note || null,
                userId,
                userId,
                id_location,
                to_location_id,
              ]
            );
          }
        }
      }

      await connection.commit();
      res.json({
        success: true,
        message: "Cập nhật phiếu nháp thành công",
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error updating draft import:", error);
      res.status(500).json({
        success: false,
        message: "Lỗi khi cập nhật phiếu",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// PUT /api/imports/:uuid/complete - Complete draft and send to Fastwork
app.put("/api/imports/:uuid/complete", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    await connection.beginTransaction();

    const { uuid } = req.params;
    const userId = req.user.id;
    const ma_nv_login = req.user.ma_nv;

    // Kiểm tra quyền: chỉ admin hoặc phòng cơ điện
    let user_phongban_id = null;
    let id_department_str = "1-14";
    if (userId >= 90000) {
      user_phongban_id = req.user.phongban_id;
      id_department_str = `1-${user_phongban_id}`;
    } else {
      const [userInfo] = await dataHiTimesheetConnection.query(
        `SELECT CONCAT(com.id_company, '-', pb.id) AS id_department_str, pb.id AS id_phong_ban 
         FROM sync_nhan_vien nv 
         LEFT JOIN sync_bo_phan bp ON bp.id = nv.id_bo_phan 
         LEFT JOIN sync_phong_ban pb ON pb.id = bp.id_phong_ban 
         LEFT JOIN sync_company com ON com.id_company = pb.id_company 
         WHERE nv.id = ?`,
        [userId]
      );
      user_phongban_id = userInfo[0]?.id_phong_ban;
      id_department_str = userInfo[0]?.id_department_str || "1-14";
    }

    const [perms] = await connection.query(
      "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
      [userId]
    );
    const isAdmin = perms.map((p) => p.name_permission).includes("admin");
    const isPhongCoDien = Number(user_phongban_id) === 14;

    if (!isAdmin && !isPhongCoDien) {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền hoàn thiện phiếu này",
      });
    }

    // Lấy thông tin phiếu
    const [importTicket] = await connection.query(
      `SELECT i.id_machine_import, i.status, i.to_location_id, i.import_type, i.import_date, i.note, i.attached_file, i.quantity,
              i.is_borrowed_or_rented_or_borrowed_out_name, i.is_borrowed_or_rented_or_borrowed_out_date, i.is_borrowed_or_rented_or_borrowed_out_return_date,
              l.name_location, l.uuid_location
       FROM tb_machine_import i
       LEFT JOIN tb_location l ON l.id_location = i.to_location_id
       WHERE i.uuid_machine_import = ?`,
      [uuid]
    );

    if (importTicket.length === 0) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy phiếu nhập",
      });
    }

    const ticket = importTicket[0];

    if (ticket.status !== "draft") {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Chỉ có thể hoàn thiện phiếu ở trạng thái nháp",
      });
    }

    // Validate thông tin đầy đủ
    if (!ticket.to_location_id || !ticket.import_type || !ticket.import_date) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Phiếu chưa đầy đủ thông tin (vị trí nhập, loại phiếu, ngày)",
      });
    }

    // Lấy danh sách máy móc
    const [machineDetails] = await connection.query(
      `SELECT d.id_machine, d.note, m.uuid_machine, m.type_machine, m.attribute_machine, m.model_machine, m.serial_machine
       FROM tb_machine_import_detail d
       JOIN tb_machine m ON m.id_machine = d.id_machine
       WHERE d.id_machine_import = ?`,
      [ticket.id_machine_import]
    );

    if (machineDetails.length === 0) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Phiếu chưa có máy móc nào",
      });
    }

    // Nếu phiếu có quantity (tạo từ Bảo vệ), bắt buộc số máy đúng bằng quantity
    const quantityNum = Number(ticket.quantity);
    if (
      Number.isFinite(quantityNum) &&
      quantityNum > 0 &&
      machineDetails.length !== quantityNum
    ) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: `Số lượng máy trong phiếu phải đúng bằng ${quantityNum}. Hiện tại đang có ${machineDetails.length} máy.`,
      });
    }

    // Tạo approval flow cho phiếu nhập
    const approvalFlowForDB = [
      {
        // ma_nv: "06264",
        ma_nv: "09802",
        step_flow: 0,
        isFinalFlow: 1,
        status_text: "Đang chờ duyệt",
        is_forward: 0,
        display_name: "Trưởng phòng Cơ điện",
        is_flow: 1,
        indexOf: 1,
      },
    ];

    const approvalFlowForExternal = approvalFlowForDB.map(
      ({ status_text, is_forward, ...rest }) => rest
    );
    const approvalFlowJson = JSON.stringify(approvalFlowForDB);

    // Nhóm máy móc theo Type + Attribute + Model
    const groupedMachines = {};
    machineDetails.forEach((m) => {
      const typeMachine = m.type_machine || "";
      const attributeMachine = m.attribute_machine || "";
      const modelMachine = m.model_machine || "";
      const serialMachine = m.serial_machine || "";

      const key = `${typeMachine}|${attributeMachine}|${modelMachine}`;

      if (!groupedMachines[key]) {
        let deviceName = typeMachine;
        if (attributeMachine) {
          deviceName = `${deviceName} ${attributeMachine}`;
        }

        groupedMachines[key] = {
          name: deviceName.trim() || "",
          model: modelMachine,
          unit: "Máy",
          count: 0,
          serials: [],
          notes: [],
        };
      }

      groupedMachines[key].count += 1;
      if (serialMachine) {
        groupedMachines[key].serials.push(serialMachine);
      }
      if (m.note) {
        groupedMachines[key].notes.push(m.note);
      }
    });

    // Tạo table rows
    const tableRows = Object.values(groupedMachines).map((group, index) => {
      const serialsString = group.serials.join(", ");
      const notesString = [...new Set(group.notes)].join("; ");

      return [
        index + 1,
        group.name,
        group.model,
        serialsString,
        group.unit,
        group.count,
        group.count,
        notesString,
      ];
    });

    const totalMachines = machineDetails.length;
    tableRows.push([
      "",
      "Tổng",
      "",
      "",
      "Máy",
      totalMachines,
      totalMachines,
      "",
    ]);

    // Parse attached files
    let attachedLinksForExternal = [];
    if (ticket.attached_file) {
      const filePairs = ticket.attached_file.split("; ");
      attachedLinksForExternal = filePairs
        .map((pair) => {
          const [name, link] = pair.split("|");
          if (name && link) {
            return { url: link, id: "", filename: name };
          }
          return null;
        })
        .filter((f) => f !== null);
    }

    // Tạo expansion field
    const expansionField = [
      { "Từ đơn vị": ticket.is_borrowed_or_rented_or_borrowed_out_name || "" },
      { "Đến đơn vị": "Việt Long Hưng" },
      {
        "Thời hạn":
          ticket.is_borrowed_or_rented_or_borrowed_out_return_date || "",
      },
    ];

    const proposalName = `Phiếu nhập ${
      ticket.import_type === "purchased"
        ? "mua mới"
        : ticket.import_type === "borrowed"
          ? "mượn"
          : ticket.import_type === "rented"
            ? "thuê"
            : ticket.import_type === "maintenance_return"
              ? "sau bảo trì"
              : "trả (máy cho mượn)"
    } - ${new Date(ticket.import_date).toLocaleDateString("vi-VN")}`;

    // Tạo payload Fastwork
    const externalPayload = {
      uid_proposal_type: "188b0afe-fc1d-4b19-b030-e437a846aec6",
      ma_nv: ma_nv_login,
      name_proposal_reality: proposalName,
      id_department: id_department_str,
      uid_reference_success:
        // "https://sveffmachine.vietlonghung.com.vn/api/tpm/api/test-proposals/callback",
        "http://192.168.1.149:8081/api/test-proposals/callback",
      id_reference_outside: uuid,
      group_people_flow: approvalFlowForExternal,
      attacted_file:
        attachedLinksForExternal.length > 0 ? attachedLinksForExternal : null,
      table: {
        columns: [
          "STT",
          "Tên thiết bị",
          "Số hiệu/Model",
          "Số máy/Serial",
          "ĐVT",
          "SL Yêu cầu",
          "SL Thực xuất",
          "Ghi chú",
        ],
        columnWidths: [2.0, 3.0, 4.0, 4.0, 2.0, 2.0, 2.0, 5.0],
        rows: tableRows,
      },
      expansion_field: expansionField,
    };

    // Gửi sang Fastwork
    try {
      console.log(
        "Sending to External API:",
        JSON.stringify(externalPayload, null, 2)
      );
      const externalResponse = await axios.post(
        // "https://servertienich.vietlonghung.com.vn/api/fw/create-proposal-reality-outdoor",
        "http://192.168.1.80:16002/api/fw/create-proposal-reality-outdoor",
        externalPayload
      );
      console.log("External API Response:", externalResponse.data);
    } catch (extError) {
      console.error("Error calling External API:", extError.message);
      await connection.rollback();
      return res.status(500).json({
        success: false,
        message: "Lỗi khi gửi phiếu sang hệ thống Fastwork, vui lòng thử lại.",
        error: extError.message,
      });
    }

    // Cập nhật phiếu: chuyển từ draft sang pending, thêm approval_flow
    await connection.query(
      `UPDATE tb_machine_import 
       SET status = 'pending', approval_flow = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE uuid_machine_import = ?`,
      [approvalFlowJson, userId, uuid]
    );

    await connection.commit();
    res.json({
      success: true,
      message: "Hoàn thiện phiếu và gửi duyệt thành công",
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error completing draft import:", error);
    res.status(500).json({
      success: false,
      message: "Lỗi khi hoàn thiện phiếu",
      error: error.message,
    });
  } finally {
    connection.release();
  }
});

// MARK: EXPORT OPERATIONS

// POST /api/exports - Create new export slip
app.post(
  "/api/exports",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const {
        to_location_uuid,
        export_type,
        export_date,
        note,
        is_borrowed_or_rented_or_borrowed_out_name,
        is_borrowed_or_rented_or_borrowed_out_date,
        is_borrowed_or_rented_or_borrowed_out_return_date,
      } = req.body;
      const machines = JSON.parse(req.body.machines || "[]");

      // Validate required fields
      if (!to_location_uuid || !export_type || !export_date) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Vị trí xuất, loại xuất và ngày xuất là bắt buộc",
        });
      }

      let to_location_id = null;
      if (to_location_uuid) {
        const [toLoc] = await connection.query(
          "SELECT id_location FROM tb_location WHERE uuid_location = ?",
          [to_location_uuid]
        );
        if (toLoc.length === 0) {
          await connection.rollback();
          return res
            .status(404)
            .json({ success: false, message: "Không tìm thấy vị trí xuất." });
        }
        to_location_id = toLoc[0].id_location;
      }

      const isBorrowOut = export_type === "borrowed_out";
      if (
        isBorrowOut &&
        (!is_borrowed_or_rented_or_borrowed_out_name ||
          !is_borrowed_or_rented_or_borrowed_out_date)
      ) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Tên người/đơn vị và Ngày cho mượn là bắt buộc.",
        });
      }

      let attachedFileString = null;
      if (req.files && req.files.length > 0) {
        // 1. Tạo một mảng các "promise" upload
        const uploadPromises = req.files.map((file) => uploadFileToDrive(file));

        // 2. Chờ tất cả upload hoàn thành song song
        const fileInfos = await Promise.all(uploadPromises);

        // 3. Lọc kết quả và tạo chuỗi
        const attachedFilePairs = fileInfos
          .filter((fileInfo) => fileInfo && fileInfo.link) // Lọc ra các file upload lỗi (null)
          .map((fileInfo) => `${fileInfo.name}|${fileInfo.link}`); // Định dạng: TenFile.pdf|LinkCuaFile

        attachedFileString = attachedFilePairs.join("; ");
      }

      // Format date
      const dateObj = new Date(export_date);
      const formattedDate = `${dateObj.getFullYear()}-${String(
        dateObj.getMonth() + 1
      ).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;

      const userId = req.user.id;

      // Insert export slip
      const [exportResult] = await connection.query(
        `
      INSERT INTO tb_machine_export 
          (to_location_id, export_type, export_date, status, note, created_by, updated_by,
           is_borrowed_or_rented_or_borrowed_out_name,
           is_borrowed_or_rented_or_borrowed_out_date,
           is_borrowed_or_rented_or_borrowed_out_return_date,
           attached_file)
        VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          to_location_id,
          export_type,
          formattedDate,
          note || null,
          userId,
          userId,
          isBorrowOut ? is_borrowed_or_rented_or_borrowed_out_name : null,
          isBorrowOut ? is_borrowed_or_rented_or_borrowed_out_date : null,
          isBorrowOut
            ? is_borrowed_or_rented_or_borrowed_out_return_date || null
            : null,
          attachedFileString || null,
        ]
      );

      const exportId = exportResult.insertId;

      // Insert export details if machines provided
      if (machines && Array.isArray(machines) && machines.length > 0) {
        for (const machine of machines) {
          if (!machine.uuid_machine) continue; // Bỏ qua nếu không có uuid

          // 1. Tra cứu id_machine, trạng thái và vị trí hiện tại
          const [machineResult] = await connection.query(
            `SELECT m.id_machine, m.current_status, m.is_borrowed_or_rented_or_borrowed_out, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [machine.uuid_machine]
          );

          if (machineResult.length === 0) {
            await connection.rollback();
            return res.status(404).json({
              success: false,
              message: `Máy có UUID ${machine.uuid_machine} không tồn tại.`,
            });
          }

          const {
            id_machine,
            current_status,
            is_borrowed_or_rented_or_borrowed_out,
            id_location,
          } = machineResult[0];

          // 2. Kiểm tra trạng thái máy: chỉ cho phép xuất máy đang 'available' hoặc 'maintenance' (nếu xuất bảo trì)
          let isValid = false;
          let errorMessage = `Máy ${machine.uuid_machine} (Trạng thái: ${
            current_status || "NULL"
          }, Mượn/Thuê: ${
            is_borrowed_or_rented_or_borrowed_out || "NULL"
          }) không hợp lệ cho loại phiếu '${export_type}'.`;

          switch (export_type) {
            // f. xuất thanh lý (case 1, 2, 5)
            case "liquidation":
              if (
                ["available", "in_use", "broken"].includes(current_status) &&
                is_borrowed_or_rented_or_borrowed_out === null
              ) {
                isValid = true;
              }
              break;

            // g. xuất bảo trì (case 1, 2, 5)
            case "maintenance":
              if (
                ["available", "in_use", "broken"].includes(current_status) &&
                is_borrowed_or_rented_or_borrowed_out === null
              ) {
                isValid = true;
              }
              break;

            // h. xuất cho mượn (case 1, 2)
            case "borrowed_out":
              if (
                ["available", "in_use"].includes(current_status) &&
                is_borrowed_or_rented_or_borrowed_out === null
              ) {
                isValid = true;
              }
              break;

            // i. xuất trả (máy thuê) (case 10, 11, 12)
            case "rented_return":
              if (
                ["available", "in_use", "broken"].includes(current_status) &&
                is_borrowed_or_rented_or_borrowed_out === "rented"
              ) {
                isValid = true;
              }
              break;

            // j. xuất trả (máy mượn) (case 7, 8, 9)
            case "borrowed_return":
              if (
                ["available", "in_use", "broken"].includes(current_status) &&
                is_borrowed_or_rented_or_borrowed_out === "borrowed"
              ) {
                isValid = true;
              }
              break;

            default:
              isValid = false;
              errorMessage = `Loại phiếu xuất '${export_type}' không có quy tắc kiểm tra hợp lệ.`;
          }

          if (!isValid) {
            await connection.rollback();
            return res.status(400).json({
              success: false,
              message: errorMessage,
            });
          }

          // 3. Chèn chi tiết phiếu xuất (sử dụng idMachine đã tra cứu, ghi nhận vị trí)
          await connection.query(
            `
          INSERT INTO tb_machine_export_detail 
            (id_machine_export, id_machine, note, created_by, updated_by, from_location_id, to_location_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
            [
              exportId,
              id_machine,
              machine.note || null,
              userId,
              userId,
              id_location,
              to_location_id,
            ]
          );
        }
      }

      await connection.commit();

      // Get created export with details
      const [exportData] = await connection.query(
        `
      SELECT 
        e.uuid_machine_export,
        e.export_type,
        e.export_date,
        e.status,
        e.note,
        e.created_at,
        e.updated_at,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name
      FROM tb_machine_export e
      LEFT JOIN tb_location tl ON tl.id_location = e.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      WHERE e.id_machine_export = ?
      `,
        [exportId]
      );

      const [details] = await connection.query(
        `
      SELECT 
        d.note,
        d.created_at,
        d.updated_at,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.model_machine,
        m.serial_machine
      FROM tb_machine_export_detail d
      LEFT JOIN tb_machine m ON m.id_machine = d.id_machine
      WHERE d.id_machine_export = ?
      `,
        [exportId]
      );

      res
        .status(201)
        .json({ success: true, message: "Tạo phiếu xuất thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error creating export:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// GET /api/exports - Get all export slips with pagination
app.get("/api/exports", authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const search = req.query.search || "";
    const status = req.query.status || "";
    const export_type = req.query.export_type || "";
    const date_from = req.query.date_from || "";
    const date_to = req.query.date_to || "";
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let params = [];

    if (search) {
      whereConditions.push(`(e.note LIKE ? OR tl.name_location LIKE ?)`);
      params.push(`%${search}%`, `%${search}%`);
    }

    if (status) {
      whereConditions.push(`e.status = ?`);
      params.push(status);
    }

    if (export_type) {
      whereConditions.push(`e.export_type = ?`);
      params.push(export_type);
    }

    if (date_from) {
      whereConditions.push(`DATE(e.export_date) >= ?`);
      params.push(date_from);
    }

    if (date_to) {
      whereConditions.push(`DATE(e.export_date) <= ?`);
      params.push(date_to);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // Get total count
    const [countResult] = await tpmConnection.query(
      `
      SELECT COUNT(*) as total
      FROM tb_machine_export e
      LEFT JOIN tb_location tl ON tl.id_location = e.to_location_id
      ${whereClause}
      `,
      params
    );

    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    // Get paginated data
    const [exports] = await tpmConnection.query(
      `
      SELECT 
        e.uuid_machine_export,
        e.export_type,
        e.export_date,
        e.status,
        e.note,
        e.created_at,
        e.updated_at,
        e.confirm,
        e.approval_flow,
        e.is_borrowed_or_rented_or_borrowed_out_name,
        e.is_borrowed_or_rented_or_borrowed_out_date,
        e.is_borrowed_or_rented_or_borrowed_out_return_date,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name,
        COUNT(d.id_machine) as machine_count
      FROM tb_machine_export e
      LEFT JOIN tb_location tl ON tl.id_location = e.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      LEFT JOIN tb_machine_export_detail d ON d.id_machine_export = e.id_machine_export
      ${whereClause}
      GROUP BY e.id_machine_export
      ORDER BY e.export_date DESC, e.created_at DESC
      LIMIT ? OFFSET ?
      `,
      [...params, limit, offset]
    );

    const enrichedExports = await Promise.all(
      exports.map(async (item) => {
        if (item.approval_flow) {
          item.approval_flow = await enrichApprovalFlowWithNames(
            item.approval_flow
          );
        }
        return item;
      })
    );

    res.json({
      success: true,
      message: "Exports retrieved successfully",
      data: enrichedExports,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    console.error("Error fetching exports:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/exports/stats - Get export ticket statistics
app.get("/api/exports/stats", authenticateToken, async (req, res) => {
  try {
    // Get counts by status
    const [statusStats] = await tpmConnection.query(
      `
      SELECT 
        status,
        COUNT(*) as count
      FROM tb_machine_export
      GROUP BY status
      `
    );

    // Get counts by export_type
    const [typeStats] = await tpmConnection.query(
      `
      SELECT 
        export_type,
        COUNT(*) as count
      FROM tb_machine_export
      GROUP BY export_type
      `
    );

    // Transform to object format
    const stats = {
      byStatus: {
        pending: 0,
        completed: 0,
        cancelled: 0,
      },
      byType: {
        liquidation: 0,
        maintenance: 0,
        borrowed_out: 0,
        rented_return: 0,
        borrowed_return: 0,
      },
    };

    statusStats.forEach((row) => {
      if (row.status === "pending" || row.status === "pending_approval") {
        stats.byStatus.pending += row.count;
      } else if (row.status === "completed") {
        stats.byStatus.completed += row.count;
      } else if (row.status === "cancelled") {
        stats.byStatus.cancelled += row.count;
      }
    });

    typeStats.forEach((row) => {
      if (row.export_type === "liquidation") {
        stats.byType.liquidation = row.count;
      } else if (row.export_type === "maintenance") {
        stats.byType.maintenance = row.count;
      } else if (row.export_type === "borrowed_out") {
        stats.byType.borrowed_out = row.count;
      } else if (row.export_type === "rented_return") {
        stats.byType.rented_return = row.count;
      } else if (row.export_type === "borrowed_return") {
        stats.byType.borrowed_return = row.count;
      }
    });

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    console.error("Error fetching export stats:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/exports/:uuid - Get export details by UUID
app.get("/api/exports/:uuid", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;
    const currentUserId = req.user.id;

    // 1. Truy vấn ID nội bộ và kiểm tra sự tồn tại
    const [idResult] = await tpmConnection.query(
      "SELECT id_machine_export FROM tb_machine_export WHERE uuid_machine_export = ?",
      [uuid]
    );

    if (idResult.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Export not found",
      });
    }

    const exportId = idResult[0].id_machine_export; // Lưu lại ID nội bộ

    // 2. Truy vấn chi tiết phiếu (không bao gồm ID nội bộ)
    const [exports] = await tpmConnection.query(
      `
      SELECT 
        e.uuid_machine_export,
        e.export_type,
        e.export_date,
        e.status,
        e.note,
        e.attached_file,
        e.approval_flow,
        e.expansion_field,
        e.created_at,
        e.updated_at,
        e.created_by,
        e.confirm,
        e.is_borrowed_or_rented_or_borrowed_out_name,
        e.is_borrowed_or_rented_or_borrowed_out_date,
        e.is_borrowed_or_rented_or_borrowed_out_return_date,
        tl.uuid_location as to_location_uuid,
        tl.name_location as to_location_name,
        td.uuid_department as to_department_uuid,
        td.name_department as to_department_name,
        
        -- Dùng CASE để điền thông tin user ảo (test users)
        CASE
          WHEN e.created_by = 99999 THEN '99999'
          WHEN e.created_by = 99990 THEN '99990'
          WHEN e.created_by = 99900 THEN '99900'
          WHEN e.created_by = 99991 THEN '99991'
          WHEN e.created_by = 99992 THEN '99992'
          WHEN e.created_by = 99993 THEN '99993'
          WHEN e.created_by = 99994 THEN '99994'
          WHEN e.created_by = 99995 THEN '99995'
          ELSE nv.ma_nv
        END AS creator_ma_nv, -- Đặt tên mới

        CASE
          WHEN e.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN e.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN e.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN e.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN e.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN e.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN e.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN e.created_by = 99995 THEN 'Viewer (Test)'
          ELSE nv.ten_nv
        END AS creator_ten_nv -- Đặt tên mới

      FROM tb_machine_export e
      LEFT JOIN tb_location tl ON tl.id_location = e.to_location_id
      LEFT JOIN tb_department td ON td.id_department = tl.id_department
      
      -- JOIN sang CSDL thứ 2 (dataHiTimesheet_database)
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien nv ON nv.id = e.created_by
      
      WHERE e.uuid_machine_export = ?
      `,
      [uuid]
    );

    if (exports.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Export not found",
      });
    }

    // 3. Truy vấn chi tiết máy móc (sử dụng ID nội bộ đã lấy)
    const [details] = await tpmConnection.query(
      `
      SELECT 
        d.note,
        d.created_at,
        d.updated_at,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.serial_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        c.uuid_category,
        c.name_category,
        tl.name_location
      FROM tb_machine_export_detail d
      LEFT JOIN tb_machine m ON m.id_machine = d.id_machine
      LEFT JOIN tb_category c ON c.id_category = m.id_category
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
      WHERE d.id_machine_export = ?
      `,
      [exportId]
    );

    const ticketData = exports[0];

    if (ticketData.approval_flow) {
      ticketData.approval_flow = await enrichApprovalFlowWithNames(
        ticketData.approval_flow
      );
    }

    // Tính toán cờ is_creator
    const isCreator = ticketData.created_by === currentUserId;
    delete ticketData.created_by;

    res.json({
      success: true,
      message: "Export details retrieved successfully",
      data: {
        export: {
          ...ticketData,
          is_creator: isCreator,
        },
        details: details,
      },
    });
  } catch (error) {
    console.error("Error fetching export details:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// PUT /api/exports/:uuid/status - Update export status
app.put("/api/exports/:uuid/status", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    await connection.beginTransaction();

    const { uuid } = req.params;
    const { status } = req.body;

    if (!status || !["pending", "completed", "cancelled"].includes(status)) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Invalid status",
      });
    }

    const userId = req.user.id;

    // MODIFIED: Fetch more data from ticket
    const [existing] = await connection.query(
      `
      SELECT 
        e.id_machine_export, 
        e.to_location_id, 
        e.export_type,
        e.created_by,
        e.is_borrowed_or_rented_or_borrowed_out_name,
        e.is_borrowed_or_rented_or_borrowed_out_date,
        e.is_borrowed_or_rented_or_borrowed_out_return_date,
        l.name_location
      FROM tb_machine_export e
      LEFT JOIN tb_location l ON l.id_location = e.to_location_id
      WHERE e.uuid_machine_export = ?
      `,
      [uuid]
    );

    if (existing.length === 0) {
      await connection.rollback();
      return res.status(404).json({
        success: false,
        message: "Export not found",
      });
    }

    const {
      id_machine_export,
      to_location_id,
      export_type,
      created_by,
      name_location, // NEW
      is_borrowed_or_rented_or_borrowed_out_name, // NEW
      is_borrowed_or_rented_or_borrowed_out_date, // NEW
      is_borrowed_or_rented_or_borrowed_out_return_date, // NEW
    } = existing[0];

    if (status === "cancelled") {
      // Kiểm tra quyền (Admin hoặc Người tạo)
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      if (!isAdmin && created_by !== userId) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền hủy phiếu này",
        });
      }
    } else if (status === "completed") {
      // Chỉ Admin mới được DUYỆT
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      if (!isAdmin) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền duyệt phiếu này",
        });
      }
    }

    // 1. Update ticket status
    await connection.query(
      `
      UPDATE tb_machine_export 
      SET status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE uuid_machine_export = ?
      `,
      [status, userId, uuid]
    );

    // 2. UNCOMMENTED AND UPDATED
    if (status === "completed") {
      const ticketBorrowInfo = {
        name: is_borrowed_or_rented_or_borrowed_out_name,
        date: is_borrowed_or_rented_or_borrowed_out_date,
        return_date: is_borrowed_or_rented_or_borrowed_out_return_date,
      };

      await updateMachineLocationAndStatus(
        connection,
        "export",
        id_machine_export,
        to_location_id,
        name_location,
        status,
        export_type,
        ticketBorrowInfo,
        created_by
      );
    }

    await connection.commit();

    res.json({
      success: true,
      message: "Export status updated successfully",
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error updating export status:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  } finally {
    connection.release();
  }
});

// PUT /api/exports/:uuid/confirm - (BAO VE) Confirm export slip to gate
// Cập nhật Số xe cho phiếu xuất (có thể bổ sung sau khi đã tạo phiếu)
app.put(
  "/api/exports/:uuid/vehicle-number",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const vehicleNumber = String(req.body?.vehicle_number ?? "").trim();
      const userId = req.user.id;

      if (vehicleNumber.length > 50) {
        return res.status(400).json({
          success: false,
          message: "Số xe tối đa 50 ký tự",
        });
      }

      const [existing] = await tpmConnection.query(
        "SELECT id_machine_export, status, created_by, expansion_field FROM tb_machine_export WHERE uuid_machine_export = ?",
        [uuid]
      );
      if (existing.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Không tìm thấy phiếu xuất" });
      }
      const ticket = existing[0];

      // Quyền: Admin, Phòng Cơ điện, hoặc người tạo phiếu
      const [perms] = await tpmConnection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");
      const isPhongCoDien = Number(req.user.phongban_id) === 14;
      if (!isAdmin && !isPhongCoDien && ticket.created_by !== userId) {
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền sửa số xe của phiếu này",
        });
      }

      if (ticket.status === "cancelled") {
        return res.status(400).json({
          success: false,
          message: "Không thể sửa số xe của phiếu đã hủy",
        });
      }

      let expansion = [];
      if (typeof ticket.expansion_field === "string") {
        try {
          expansion = JSON.parse(ticket.expansion_field) || [];
        } catch (e) {
          expansion = [];
        }
      } else if (Array.isArray(ticket.expansion_field)) {
        expansion = ticket.expansion_field;
      }
      if (!Array.isArray(expansion)) expansion = [];

      const idx = expansion.findIndex(
        (item) =>
          item &&
          typeof item === "object" &&
          Object.keys(item)[0]?.toLowerCase().includes("số xe")
      );
      if (idx >= 0) {
        const key = Object.keys(expansion[idx])[0];
        expansion[idx] = { [key]: vehicleNumber };
      } else {
        expansion.push({ "Số xe": vehicleNumber });
      }

      await tpmConnection.query(
        "UPDATE tb_machine_export SET expansion_field = ?, updated_by = ?, updated_at = NOW() WHERE id_machine_export = ?",
        [JSON.stringify(expansion), userId, ticket.id_machine_export]
      );

      res.json({
        success: true,
        message: "Đã cập nhật số xe",
        data: { vehicle_number: vehicleNumber },
      });
    } catch (error) {
      console.error("Error updating vehicle number:", error);
      res.status(500).json({
        success: false,
        message: "Lỗi khi cập nhật số xe",
        error: error.message,
      });
    }
  }
);

app.put("/api/exports/:uuid/confirm", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    await connection.beginTransaction();

    const { uuid } = req.params;
    const userId = req.user.id;
    const userPhongBanId = req.user.phongban_id;
    const baoVeId = 11;

    if (Number(userPhongBanId) !== baoVeId) {
      await connection.rollback();
      return res.status(403).json({
        success: false,
        message: "Không đủ quyền xác nhận phiếu này",
      });
    }

    const [existing] = await connection.query(
      `
        SELECT
          id_machine_export,
          status,
          confirm
        FROM tb_machine_export
        WHERE uuid_machine_export = ?
      `,
      [uuid]
    );

    if (existing.length === 0) {
      await connection.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Export not found" });
    }

    const ticket = existing[0];

    if (ticket.status !== "completed") {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        message: "Chỉ được xác nhận khi phiếu ở trạng thái completed",
      });
    }

    // Idempotent: confirm = 1 (không phụ thuộc đã confirm trước đó hay chưa)
    await connection.query(
      `
        UPDATE tb_machine_export
        SET
        confirm = 1,
          updated_by = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id_machine_export = ?
      `,
      [userId, ticket.id_machine_export]
    );

    await connection.commit();
    return res.json({
      success: true,
      message: "Xác nhận ra cổng thành công",
    });
  } catch (error) {
    await connection.rollback();
    console.error("Error confirming export:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  } finally {
    connection.release();
  }
});

// Đồng bộ danh mục thẻ RFID (tb_machine_rfid): tạo mới hoặc kích hoạt lại active=1
const normalizeRfid = (v) => {
  if (v == null || String(v).trim() === "") return null;
  return String(v).trim();
};

const ensureMachineRfidRegistry = async (connection, rfidValue, userId) => {
  const rfid = normalizeRfid(rfidValue);
  if (!rfid) return;

  const [rows] = await connection.query(
    "SELECT id_machine_rfid, active FROM tb_machine_rfid WHERE RFID_machine = ? LIMIT 1",
    [rfid]
  );
  if (rows.length === 0) {
    await connection.query(
      `INSERT INTO tb_machine_rfid (RFID_machine, active, created_by, updated_by)
       VALUES (?, 1, ?, ?)`,
      [rfid, userId, userId]
    );
  } else if (Number(rows[0].active) === 0) {
    await connection.query(
      `UPDATE tb_machine_rfid SET active = 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id_machine_rfid = ?`,
      [userId, rows[0].id_machine_rfid]
    );
  }
};

const deactivateMachineRfidRegistry = async (connection, rfidValue, userId) => {
  const rfid = normalizeRfid(rfidValue);
  if (!rfid) return;

  await connection.query(
    `UPDATE tb_machine_rfid SET active = 0, updated_by = ?, updated_at = CURRENT_TIMESTAMP
     WHERE RFID_machine = ?`,
    [userId, rfid]
  );
};

// Helper to check if a parallel/out-of-order slip is valid for location transition
const checkParallelSlipValid = async (
  connection,
  idMachine,
  ticketCreatedAt,
  expectedFromLocationId,
  currentTicketType,
  currentTicketId
) => {
  // 1. Check if there exists any completed import/export/transfer/inventory check created_at > ticketCreatedAt
  let isOutdated = false;

  // Check import
  const [importRows] = await connection.query(
    `SELECT i.created_at FROM tb_machine_import i
     JOIN tb_machine_import_detail d ON i.id_machine_import = d.id_machine_import
     WHERE d.id_machine = ? AND i.status = 'completed' AND i.created_at > ? AND NOT (i.id_machine_import = ? AND ? = 'import')
     LIMIT 1`,
    [idMachine, ticketCreatedAt, currentTicketId, currentTicketType]
  );
  if (importRows.length > 0) isOutdated = true;

  // Check export
  if (!isOutdated) {
    const [exportRows] = await connection.query(
      `SELECT e.created_at FROM tb_machine_export e
       JOIN tb_machine_export_detail d ON e.id_machine_export = d.id_machine_export
       WHERE d.id_machine = ? AND e.status = 'completed' AND e.created_at > ? AND NOT (e.id_machine_export = ? AND ? = 'export')
       LIMIT 1`,
      [idMachine, ticketCreatedAt, currentTicketId, currentTicketType]
    );
    if (exportRows.length > 0) isOutdated = true;
  }

  // Check internal transfer
  if (!isOutdated) {
    const [transferRows] = await connection.query(
      `SELECT t.created_at FROM tb_machine_internal_transfer t
       JOIN tb_machine_internal_transfer_detail d ON t.id_machine_internal_transfer = d.id_machine_internal_transfer
       WHERE d.id_machine = ? AND t.status = 'completed' AND t.created_at > ? AND NOT (t.id_machine_internal_transfer = ? AND ? = 'transfer')
       LIMIT 1`,
      [idMachine, ticketCreatedAt, currentTicketId, currentTicketType]
    );
    if (transferRows.length > 0) isOutdated = true;
  }

  // Check inventory check
  if (!isOutdated) {
    const [inventoryRows] = await connection.query(
      `SELECT i.created_at, d.scanned_result FROM tb_inventory_check i
       JOIN tb_inventory_check_detail d ON i.id_inventory_check = d.id_inventory_check
       WHERE i.status = 'completed' AND i.created_at > ? AND NOT (i.id_inventory_check = ? AND ? = 'inventory')`,
      [ticketCreatedAt, currentTicketId, currentTicketType]
    );
    const [machineUuidRes] = await connection.query(
      `SELECT uuid_machine FROM tb_machine WHERE id_machine = ?`,
      [idMachine]
    );
    if (machineUuidRes.length > 0) {
      const uuidMachine = machineUuidRes[0].uuid_machine;
      for (const row of inventoryRows) {
        if (!row.scanned_result) continue;
        let locationsArr = [];
        try {
          locationsArr =
            typeof row.scanned_result === "string"
              ? JSON.parse(row.scanned_result)
              : row.scanned_result;
          if (
            !Array.isArray(locationsArr) &&
            locationsArr &&
            locationsArr.locations
          ) {
            locationsArr = locationsArr.locations;
          }
        } catch (e) {}
        if (Array.isArray(locationsArr)) {
          for (const loc of locationsArr) {
            if (loc.scanned_machine && Array.isArray(loc.scanned_machine)) {
              for (const m of loc.scanned_machine) {
                const mUuid = m.uuid || m.uuid_machine;
                if (mUuid === uuidMachine && m.mislocation === "1") {
                  isOutdated = true;
                  break;
                }
              }
            }
            if (isOutdated) break;
          }
        }
        if (isOutdated) break;
      }
    }
  }

  if (isOutdated) {
    return false;
  }

  // 2. Not outdated. Find the most recently completed slip for this machine to check its starting location.
  const normalizedExpectedFrom =
    expectedFromLocationId === null ? null : Number(expectedFromLocationId);
  let latestSlip = null;

  // Check import
  const [latestImport] = await connection.query(
    `SELECT i.created_at, d.from_location_id FROM tb_machine_import i
     JOIN tb_machine_import_detail d ON i.id_machine_import = d.id_machine_import
     WHERE d.id_machine = ? AND i.status = 'completed' AND NOT (i.id_machine_import = ? AND ? = 'import')
     ORDER BY i.created_at DESC LIMIT 1`,
    [idMachine, currentTicketId, currentTicketType]
  );
  if (latestImport.length > 0) latestSlip = latestImport[0];

  // Check export
  const [latestExport] = await connection.query(
    `SELECT e.created_at, d.from_location_id FROM tb_machine_export e
     JOIN tb_machine_export_detail d ON e.id_machine_export = d.id_machine_export
     WHERE d.id_machine = ? AND e.status = 'completed' AND NOT (e.id_machine_export = ? AND ? = 'export')
     ORDER BY e.created_at DESC LIMIT 1`,
    [idMachine, currentTicketId, currentTicketType]
  );
  if (latestExport.length > 0) {
    if (
      !latestSlip ||
      new Date(latestExport[0].created_at) > new Date(latestSlip.created_at)
    ) {
      latestSlip = latestExport[0];
    }
  }

  // Check internal transfer
  const [latestTransfer] = await connection.query(
    `SELECT t.created_at, d.from_location_id FROM tb_machine_internal_transfer t
     JOIN tb_machine_internal_transfer_detail d ON t.id_machine_internal_transfer = d.id_machine_internal_transfer
     WHERE d.id_machine = ? AND t.status = 'completed' AND NOT (t.id_machine_internal_transfer = ? AND ? = 'transfer')
     ORDER BY t.created_at DESC LIMIT 1`,
    [idMachine, currentTicketId, currentTicketType]
  );
  if (latestTransfer.length > 0) {
    if (
      !latestSlip ||
      new Date(latestTransfer[0].created_at) > new Date(latestSlip.created_at)
    ) {
      latestSlip = latestTransfer[0];
    }
  }

  // Check inventory check
  const [latestInventoryList] = await connection.query(
    `SELECT i.created_at, d.scanned_result FROM tb_inventory_check i
     JOIN tb_inventory_check_detail d ON i.id_inventory_check = d.id_inventory_check
     WHERE i.status = 'completed' AND NOT (i.id_inventory_check = ? AND ? = 'inventory')
     ORDER BY i.created_at DESC`,
    [currentTicketId, currentTicketType]
  );
  const [mUuidRes2] = await connection.query(
    `SELECT uuid_machine FROM tb_machine WHERE id_machine = ?`,
    [idMachine]
  );
  if (mUuidRes2.length > 0) {
    const uuidMachine = mUuidRes2[0].uuid_machine;
    for (const row of latestInventoryList) {
      if (!row.scanned_result) continue;
      let locationsArr = [];
      try {
        locationsArr =
          typeof row.scanned_result === "string"
            ? JSON.parse(row.scanned_result)
            : row.scanned_result;
        if (
          !Array.isArray(locationsArr) &&
          locationsArr &&
          locationsArr.locations
        ) {
          locationsArr = locationsArr.locations;
        }
      } catch (e) {}
      if (Array.isArray(locationsArr)) {
        let found = false;
        let from_loc_id = null;
        for (const loc of locationsArr) {
          if (loc.scanned_machine && Array.isArray(loc.scanned_machine)) {
            for (const m of loc.scanned_machine) {
              const mUuid = m.uuid || m.uuid_machine;
              if (mUuid === uuidMachine && m.mislocation === "1") {
                found = true;
                const scannedLocName = (m.current_location || "").trim();
                if (scannedLocName !== "" && scannedLocName !== "-") {
                  const [fromLocResult] = await connection.query(
                    "SELECT id_location FROM tb_location WHERE name_location = ?",
                    [scannedLocName]
                  );
                  if (fromLocResult.length > 0) {
                    from_loc_id = fromLocResult[0].id_location;
                  }
                }
                break;
              }
            }
          }
          if (found) break;
        }
        if (found) {
          if (
            !latestSlip ||
            new Date(row.created_at) > new Date(latestSlip.created_at)
          ) {
            latestSlip = {
              created_at: row.created_at,
              from_location_id: from_loc_id,
            };
          }
          break;
        }
      }
    }
  }

  if (latestSlip) {
    const normalizedLatestFrom =
      latestSlip.from_location_id === null
        ? null
        : Number(latestSlip.from_location_id);
    return normalizedLatestFrom === normalizedExpectedFrom;
  }

  return false;
};

// Function to handle location and status updates in a transaction
// Requires an active connection from a pool
const updateMachineLocationAndStatus = async (
  connection,
  ticketType, // "import" or "export"
  ticketId, // id_machine_import or id_machine_export
  toLocationId,
  toLocationName, // NEW: Needed for warehouse check
  ticketStatus,
  ticketTypeDetail, // import_type or export_type
  ticketBorrowInfo, // NEW: Object { name, date, return_date }
  creatorId // id người tạo phiếu -> tb_machine_location, tb_machine_location_history, tb_machine.updated_by
) => {
  if (ticketStatus !== "completed") {
    return; // Chỉ xử lý khi phiếu được duyệt
  }

  // 1. Get all machines related to this ticket
  const detailTable =
    ticketType === "import"
      ? "tb_machine_import_detail"
      : "tb_machine_export_detail";
  const ticketIdField =
    ticketType === "import" ? "id_machine_import" : "id_machine_export";

  const [details] = await connection.query(
    `SELECT id_machine, from_location_id FROM ${detailTable} WHERE ${ticketIdField} = ?`,
    [ticketId]
  );
  if (details.length === 0) {
    console.warn(`No machines found for ${ticketType} ID: ${ticketId}`);
    return;
  }

  // Variables to hold NEW status and borrow info
  let newMachineStatus = "available";
  let shouldUpdateBorrowInfo = false; // Flag to control borrow info update
  let newBorrowStatus = null;
  let newBorrowName = null;
  let newBorrowDate = null;
  let newBorrowReturnDate = null;

  if (ticketType === "import") {
    switch (ticketTypeDetail) {
      case "purchased":
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = null;
        newBorrowName = null;
        newBorrowDate = null;
        newBorrowReturnDate = null;
        break;
      case "maintenance_return":
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = false;
        break;
      case "borrowed_out_return":
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = null;
        newBorrowName = null;
        newBorrowDate = null;
        newBorrowReturnDate = null;
        break;
      case "borrowed":
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = "borrowed";
        newBorrowName = ticketBorrowInfo.name;
        newBorrowDate = ticketBorrowInfo.date;
        newBorrowReturnDate = ticketBorrowInfo.return_date;
        break;
      case "rented":
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = "rented";
        newBorrowName = ticketBorrowInfo.name;
        newBorrowDate = ticketBorrowInfo.date;
        newBorrowReturnDate = ticketBorrowInfo.return_date;
        break;
      default:
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = null;
    }
  } else {
    // ticketType === 'export'
    switch (ticketTypeDetail) {
      case "maintenance":
        newMachineStatus = "maintenance";
        shouldUpdateBorrowInfo = false;
        break;
      case "liquidation":
        newMachineStatus = "liquidation";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = null;
        newBorrowName = null;
        newBorrowDate = null;
        newBorrowReturnDate = null;
        break;
      case "borrowed_out":
        newMachineStatus = "disabled";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = "borrowed_out";
        newBorrowName = ticketBorrowInfo.name;
        newBorrowDate = ticketBorrowInfo.date;
        newBorrowReturnDate = ticketBorrowInfo.return_date;
        break;

      case "borrowed_return":
        newMachineStatus = "disabled";
        shouldUpdateBorrowInfo = false;
        newBorrowStatus = "borrowed_return";
        break;
      case "rented_return":
        newMachineStatus = "disabled";
        shouldUpdateBorrowInfo = false;
        newBorrowStatus = "rented_return";
        break;

      default:
        newMachineStatus = "available";
        shouldUpdateBorrowInfo = true;
        newBorrowStatus = null;
    }
  }

  // 2. Loop through each machine for updates
  for (const detail of details) {
    const idMachine = detail.id_machine;
    const expectedFromLocationId = detail.from_location_id;
    // a. Get current status and location (id_from_location)
    const [machineLocAndStatus] = await connection.query(
      `SELECT m.current_status, ml.id_location, ml.id_machine AS location_machine_id 
       FROM tb_machine m 
       LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
       WHERE m.id_machine = ?`,
      [idMachine]
    );

    if (machineLocAndStatus.length === 0) continue;
    const {
      current_status,
      id_location: idFromLocation,
      location_machine_id,
    } = machineLocAndStatus[0];

    // Bỏ qua nếu máy ở trạng thái test (temporary)
    if (current_status === "temporary") {
      continue;
    }

    // Guard: nếu vị trí hiện tại của máy khác với vị trí khi tạo phiếu (from_location_id) thì bỏ qua.
    const normalizedExpectedFrom =
      expectedFromLocationId === null ? null : Number(expectedFromLocationId);
    const normalizedCurrentFrom =
      idFromLocation === null ? null : Number(idFromLocation);

    if (normalizedExpectedFrom !== normalizedCurrentFrom) {
      let ticketCreatedAt = new Date();
      if (ticketType === "import") {
        const [tRow] = await connection.query(
          "SELECT created_at FROM tb_machine_import WHERE id_machine_import = ?",
          [ticketId]
        );
        if (tRow.length > 0) ticketCreatedAt = tRow[0].created_at;
      } else {
        const [tRow] = await connection.query(
          "SELECT created_at FROM tb_machine_export WHERE id_machine_export = ?",
          [ticketId]
        );
        if (tRow.length > 0) ticketCreatedAt = tRow[0].created_at;
      }

      const isValid = await checkParallelSlipValid(
        connection,
        idMachine,
        ticketCreatedAt,
        expectedFromLocationId,
        ticketType,
        ticketId
      );
      if (!isValid) {
        continue;
      }
    }

    // b. Insert into tb_machine_location_history (created_by, updated_by = người tạo phiếu)
    if (idFromLocation !== toLocationId) {
      // Only insert if location changes
      await connection.query(
        `
        INSERT INTO tb_machine_location_history
          (id_machine, id_from_location, id_to_location, move_date, created_by, updated_by)
        VALUES (?, ?, ?, CURDATE(), ?, ?)
        `,
        [idMachine, idFromLocation, toLocationId, creatorId, creatorId]
      );
    }

    // c. Update/Insert into tb_machine_location (created_by, updated_by = người tạo phiếu)
    if (location_machine_id === null) {
      // Insert
      await connection.query(
        `
        INSERT INTO tb_machine_location
          (id_machine, id_location, created_by, updated_by)
        VALUES (?, ?, ?, ?)
        `,
        [idMachine, toLocationId, creatorId, creatorId]
      );
    } else if (idFromLocation !== toLocationId) {
      // Update
      await connection.query(
        `
        UPDATE tb_machine_location
        SET id_location = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id_machine = ?
        `,
        [toLocationId, creatorId, idMachine]
      );
    } else {
      // No change, just touch updated_at
      await connection.query(
        `
        UPDATE tb_machine_location
        SET updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id_machine = ?
        `,
        [creatorId, idMachine]
      );
    }

    const [machBefore] = await connection.query(
      "SELECT RFID_machine FROM tb_machine WHERE id_machine = ? LIMIT 1",
      [idMachine]
    );
    const prevRfid = machBefore[0]?.RFID_machine
      ? String(machBefore[0].RFID_machine).trim()
      : null;

    const clearsRfidFromExport =
      ticketType === "export" &&
      (ticketTypeDetail === "borrowed_return" ||
        ticketTypeDetail === "rented_return" ||
        ticketTypeDetail === "liquidation");

    // d. Update tb_machine status (updated_by = người tạo phiếu)
    let updateQuery = `
      UPDATE tb_machine
      SET current_status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP`;
    let updateParams = [newMachineStatus, creatorId];

    if (
      ticketTypeDetail === "borrowed_return" ||
      ticketTypeDetail === "rented_return"
    ) {
      updateQuery += `, is_borrowed_or_rented_or_borrowed_out = ?, RFID_machine = NULL`;
      updateParams.push(newBorrowStatus); // newBorrowStatus đã được set trong switch case
    } else if (ticketTypeDetail === "liquidation") {
      updateQuery += `, 
        RFID_machine = NULL,
        is_borrowed_or_rented_or_borrowed_out = ?,
        is_borrowed_or_rented_or_borrowed_out_name = ?,
        is_borrowed_or_rented_or_borrowed_out_date = ?,
        is_borrowed_or_rented_or_borrowed_out_return_date = ?`;
      updateParams.push(null, null, null, null);
    }
    // Xử lý cho các trường hợp XÓA hoặc CẬP NHẬT MỚI toàn bộ
    else if (shouldUpdateBorrowInfo) {
      updateQuery += `, 
        is_borrowed_or_rented_or_borrowed_out = ?,
        is_borrowed_or_rented_or_borrowed_out_name = ?,
        is_borrowed_or_rented_or_borrowed_out_date = ?,
        is_borrowed_or_rented_or_borrowed_out_return_date = ?`;
      updateParams.push(
        newBorrowStatus,
        newBorrowName,
        newBorrowDate,
        newBorrowReturnDate
      );
    }

    updateQuery += ` WHERE id_machine = ?`;
    updateParams.push(idMachine);

    await connection.query(updateQuery, updateParams);

    if (clearsRfidFromExport && prevRfid) {
      await deactivateMachineRfidRegistry(connection, prevRfid, creatorId);
    }
  }
};

// MARK: MACHINE INTERNAL TRANSFER

// GET /api/internal-transfers - Get all internal transfer slips
app.get("/api/internal-transfers", authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const status = req.query.status || "";
    const to_location_uuid = req.query.to_location_uuid || "";
    const to_department_uuid = req.query.to_department_uuid || "";
    const date_from = req.query.date_from || "";
    const date_to = req.query.date_to || "";
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let params = [];

    if (status) {
      whereConditions.push(`t.status = ?`);
      params.push(status);
    }

    if (to_location_uuid) {
      whereConditions.push(`loc_to.uuid_location = ?`);
      params.push(to_location_uuid);
    }

    if (to_department_uuid) {
      whereConditions.push(`td.uuid_department = ?`);
      params.push(to_department_uuid);
    }

    if (date_from) {
      whereConditions.push(`DATE(t.transfer_date) >= ?`);
      params.push(date_from);
    }

    if (date_to) {
      whereConditions.push(`DATE(t.transfer_date) <= ?`);
      params.push(date_to);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // Get total count
    const [countResult] = await tpmConnection.query(
      `SELECT COUNT(DISTINCT t.id_machine_internal_transfer) as total 
       FROM tb_machine_internal_transfer t
       LEFT JOIN tb_location loc_to ON loc_to.id_location = t.to_location_id
       LEFT JOIN tb_department td ON td.id_department = loc_to.id_department
       ${whereClause}`,
      params
    );
    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    // Get paginated data
    const [transfers] = await tpmConnection.query(
      `
        SELECT 
          t.uuid_machine_internal_transfer,
          t.transfer_date,
          t.status,
          t.note,
          t.created_at,
          t.updated_at,
          t.approval_flow,
          loc_to.name_location as to_location_name,
          td.uuid_department AS to_location_department_uuid,
          COUNT(d.id_machine) as machine_count
        FROM tb_machine_internal_transfer t
        LEFT JOIN tb_location loc_to ON loc_to.id_location = t.to_location_id
        LEFT JOIN tb_department td ON td.id_department = loc_to.id_department
        LEFT JOIN tb_machine_internal_transfer_detail d ON d.id_machine_internal_transfer = t.id_machine_internal_transfer
        ${whereClause}
        GROUP BY t.id_machine_internal_transfer, td.uuid_department
        ORDER BY t.transfer_date DESC, t.created_at DESC
        LIMIT ? OFFSET ?
        `,
      [...params, limit, offset]
    );

    const userPhongBanId = req.user.phongban_id;
    const userId = req.user.id;

    // 1. Lấy danh sách UUID phòng ban đích
    const deptUuids = [
      ...new Set(
        transfers.map((t) => t.to_location_department_uuid).filter(Boolean)
      ),
    ];

    // 2. Tra cứu ID phòng ban từ UUID
    let deptMap = new Map();
    if (deptUuids.length > 0) {
      const [deptInfo] = await tpmConnection.query(
        "SELECT uuid_department, id_phong_ban FROM tb_department WHERE uuid_department IN (?)",
        [deptUuids]
      );
      deptMap = new Map(
        deptInfo.map((d) => [d.uuid_department, d.id_phong_ban])
      );
    }

    const finalData = await Promise.all(
      transfers.map(async (t) => {
        const toLocationPhongBanId = deptMap.get(t.to_location_department_uuid);

        // Logic xác định quyền confirm:
        // 1. Phiếu phải ở trạng thái 'pending_confirmation'
        // 2. User phải thuộc phòng ban đích (toLocationPhongBanId)
        // 3. User KHÔNG phải là người tạo phiếu (tùy chọn, nhưng thường là vậy để đảm bảo quy trình 2 người)
        let canConfirm = false;
        if (
          t.status === "pending_confirmation" &&
          userPhongBanId === toLocationPhongBanId &&
          userId !== t.created_by
        ) {
          canConfirm = true;
        }

        let enrichedFlow = t.approval_flow;
        if (enrichedFlow) {
          enrichedFlow = await enrichApprovalFlowWithNames(enrichedFlow);
        }

        return {
          uuid_machine_internal_transfer: t.uuid_machine_internal_transfer,
          transfer_date: t.transfer_date,
          status: t.status,
          note: t.note,
          created_at: t.created_at,
          updated_at: t.updated_at,
          to_location_name: t.to_location_name,
          machine_count: t.machine_count,
          can_confirm: canConfirm,
          approval_flow: enrichedFlow,
        };
      })
    );

    res.json({
      success: true,
      message: "Transfers retrieved successfully",
      data: finalData,
      pagination: { page, limit, total, totalPages },
    });
  } catch (error) {
    console.error("Error fetching internal transfers:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/internal-transfers/stats - Get transfer ticket statistics
app.get(
  "/api/internal-transfers/stats",
  authenticateToken,
  async (req, res) => {
    try {
      // Get counts by status
      const [statusStats] = await tpmConnection.query(
        `
      SELECT 
        status,
        COUNT(*) as count
      FROM tb_machine_internal_transfer
      GROUP BY status
      `
      );

      // Transform to object format
      const stats = {
        pending_confirmation: 0,
        pending_approval: 0,
        completed: 0,
        cancelled: 0,
      };

      statusStats.forEach((row) => {
        if (row.status === "pending_confirmation") {
          stats.pending_confirmation = row.count;
        } else if (row.status === "pending_approval") {
          stats.pending_approval = row.count;
        } else if (row.status === "completed") {
          stats.completed = row.count;
        } else if (row.status === "cancelled") {
          stats.cancelled = row.count;
        }
      });

      res.json({
        success: true,
        data: stats,
      });
    } catch (error) {
      console.error("Error fetching transfer stats:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// GET /api/internal-transfers/:uuid - Get single internal transfer details
app.get(
  "/api/internal-transfers/:uuid",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const userId = req.user.id;

      const [idResult] = await tpmConnection.query(
        "SELECT id_machine_internal_transfer FROM tb_machine_internal_transfer WHERE uuid_machine_internal_transfer = ?",
        [uuid]
      );
      if (idResult.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Transfer not found" });
      }
      const transferId = idResult[0].id_machine_internal_transfer;

      // Get ticket details
      const [transferData] = await tpmConnection.query(
        `
        SELECT 
          t.uuid_machine_internal_transfer,
          t.transfer_date,
          t.status,
          t.note,
          t.attached_file,
          t.approval_flow,
          t.expansion_field,
          t.created_at,
          t.updated_at,
          t.created_by,
          t.confirmed_at,
          t.target_status,
          loc_to.uuid_location as to_location_uuid,
          loc_to.name_location as to_location_name,
          td.uuid_department AS to_location_department_uuid,
          
          -- Dùng CASE để điền thông tin user ảo (test users)
          CASE
            WHEN t.created_by = 99999 THEN '99999'
            WHEN t.created_by = 99990 THEN '99990'
            WHEN t.created_by = 99900 THEN '99900'
            WHEN t.created_by = 99991 THEN '99991'
            WHEN t.created_by = 99992 THEN '99992'
            WHEN t.created_by = 99993 THEN '99993'
            WHEN t.created_by = 99994 THEN '99994'
            WHEN t.created_by = 99995 THEN '99995'
            ELSE nv.ma_nv
          END AS creator_ma_nv,

          CASE
            WHEN t.created_by = 99999 THEN 'Quản Trị Viên (Test)'
            WHEN t.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
            WHEN t.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
            WHEN t.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
            WHEN t.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
            WHEN t.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
            WHEN t.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
            WHEN t.created_by = 99995 THEN 'Viewer (Test)'
            ELSE nv.ten_nv
          END AS creator_ten_nv
          
        FROM tb_machine_internal_transfer t
        LEFT JOIN tb_location loc_to ON loc_to.id_location = t.to_location_id
        LEFT JOIN tb_department td ON td.id_department = loc_to.id_department
        
        -- JOIN sang CSDL thứ 2 (dataHiTimesheet_database)
        LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien nv ON nv.id = t.created_by
        
        WHERE t.id_machine_internal_transfer = ?
        `,
        [transferId]
      );

      // Get machine details
      const [details] = await tpmConnection.query(
        `
        SELECT 
          d.note,
          m.uuid_machine,
          m.code_machine,
          m.type_machine,
          m.attribute_machine,
          m.model_machine,
          m.serial_machine,
          m.current_status,
          m.is_borrowed_or_rented_or_borrowed_out,
          c.name_category,
          tl.name_location
        FROM tb_machine_internal_transfer_detail d
        LEFT JOIN tb_machine m ON m.id_machine = d.id_machine
        LEFT JOIN tb_category c ON c.id_category = m.id_category
        LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
        LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
        WHERE d.id_machine_internal_transfer = ?
        `,
        [transferId]
      );

      let transferInfo = transferData[0];

      if (transferInfo.approval_flow) {
        transferInfo.approval_flow = await enrichApprovalFlowWithNames(
          transferInfo.approval_flow
        );
      }

      let canConfirm = false;
      const isCreator = transferInfo.created_by === userId;

      if (transferInfo.to_location_department_uuid) {
        const [dept] = await tpmConnection.query(
          "SELECT id_phong_ban FROM tb_department WHERE uuid_department = ?",
          [transferInfo.to_location_department_uuid]
        );

        if (dept.length > 0) {
          const toLocationPhongBanId = dept[0].id_phong_ban;
          const userPhongBanId = req.user.phongban_id;

          if (
            transferInfo.status === "pending_confirmation" &&
            userPhongBanId === toLocationPhongBanId &&
            userId !== transferInfo.created_by
          ) {
            canConfirm = true;
          }
        }
      }
      delete transferInfo.created_by;

      res.json({
        success: true,
        message: "Transfer details retrieved successfully",
        data: {
          transfer: {
            ...transferInfo,
            can_confirm: canConfirm,
            is_creator: isCreator,
          },
          details: details,
        },
      });
    } catch (error) {
      console.error("Error fetching internal transfer details:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// POST /api/internal-transfers - Create new internal transfer slip
app.post(
  "/api/internal-transfers",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { to_location_uuid, transfer_date, note, target_status } = req.body;
      const machines = JSON.parse(req.body.machines || "[]");
      const userPhongBanId = req.user.phongban_id; // Lấy phòng ban của User 1
      const userId = req.user.id;

      if (!to_location_uuid || !transfer_date) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Vị trí đến và ngày là bắt buộc",
        });
      }

      // SỬA: Chỉ lấy id_location và id_department (để liên kết)
      // Không Join để lấy id_phong_ban ở đây
      const [toLoc] = await connection.query(
        `SELECT id_location, id_department FROM tb_location WHERE uuid_location = ?`,
        [to_location_uuid]
      );

      if (toLoc.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Không tìm thấy vị trí đến." });
      }
      const to_location_id = toLoc[0].id_location;
      const id_department = toLoc[0].id_department;

      // Query riêng để lấy id_phong_ban từ id_department
      let to_location_phongban_id = null;
      if (id_department) {
        const [dept] = await connection.query(
          "SELECT id_phong_ban FROM tb_department WHERE id_department = ?",
          [id_department]
        );
        if (dept.length > 0) {
          to_location_phongban_id = dept[0].id_phong_ban;
        }
      }

      let attachedFileString = null;
      if (req.files && req.files.length > 0) {
        // 1. Tạo một mảng các "promise" upload
        const uploadPromises = req.files.map((file) => uploadFileToDrive(file));

        // 2. Chờ tất cả upload hoàn thành song song
        const fileInfos = await Promise.all(uploadPromises);

        // 3. Lọc kết quả và tạo chuỗi
        const attachedFilePairs = fileInfos
          .filter((fileInfo) => fileInfo && fileInfo.link) // Lọc ra các file upload lỗi (null)
          .map((fileInfo) => `${fileInfo.name}|${fileInfo.link}`); // Định dạng: TenFile.pdf|LinkCuaFile

        attachedFileString = attachedFilePairs.join("; ");
      }

      let initialStatus;
      if (userPhongBanId === to_location_phongban_id) {
        // Kịch bản A: Cập nhật vị trí (Cùng phòng ban)
        // User 1 -> Admin
        initialStatus = "pending_approval";
      } else {
        // Kịch bản B: Điều chuyển nội bộ (Khác phòng ban)
        // User 1 -> User 2 (Confirm) -> Admin (Approve)
        initialStatus = "pending_confirmation";
      }

      const dateObj = new Date(transfer_date);
      const formattedDate = `${dateObj.getFullYear()}-${String(
        dateObj.getMonth() + 1
      ).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;

      // 1. Insert phiếu với trạng thái (status) đã được quyết định
      const [transferResult] = await connection.query(
        `
        INSERT INTO tb_machine_internal_transfer
          (to_location_id, transfer_date, status, note, created_by, updated_by, attached_file, target_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          to_location_id,
          formattedDate,
          initialStatus,
          note || null,
          userId,
          userId,
          attachedFileString || null,
          target_status || null,
        ]
      );
      const transferId = transferResult.insertId;

      // 2. Insert chi tiết máy (Giữ nguyên logic này)
      if (machines && Array.isArray(machines) && machines.length > 0) {
        for (const machine of machines) {
          const [machineResult] = await connection.query(
            `SELECT m.id_machine, m.current_status, m.is_borrowed_or_rented_or_borrowed_out, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [machine.uuid_machine]
          );
          if (machineResult.length === 0) {
            await connection.rollback();
            return res.status(404).json({
              success: false,
              message: `Máy có UUID ${machine.uuid_machine} không tồn tại.`,
            });
          }

          const {
            id_machine,
            current_status,
            is_borrowed_or_rented_or_borrowed_out,
            id_location,
          } = machineResult[0];

          const isStatusValid = ["available", "in_use", "broken"].includes(
            current_status
          );
          const isBorrowValid =
            is_borrowed_or_rented_or_borrowed_out === null ||
            ["borrowed", "rented"].includes(
              is_borrowed_or_rented_or_borrowed_out
            );

          if (!(isStatusValid && isBorrowValid)) {
            await connection.rollback();
            return res.status(400).json({
              success: false,
              message: `Máy ${machine.uuid_machine} (Trạng thái: ${
                current_status || "NULL"
              }, Mượn/Thuê: ${
                is_borrowed_or_rented_or_borrowed_out || "NULL"
              }) không hợp lệ để điều chuyển nội bộ.`,
            });
          }

          await connection.query(
            `
          INSERT INTO tb_machine_internal_transfer_detail 
            (id_machine_internal_transfer, id_machine, note, created_by, updated_by, from_location_id, to_location_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
            [
              transferId,
              id_machine,
              machine.note || null,
              userId,
              userId,
              id_location,
              to_location_id,
            ]
          );
        }
      }

      await connection.commit();
      res
        .status(201)
        .json({ success: true, message: "Tạo phiếu điều chuyển thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error creating internal transfer:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// PUT /api/internal-transfers/:uuid/confirm - (USER 2) Confirm ticket
app.put(
  "/api/internal-transfers/:uuid/confirm",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();
      const { uuid } = req.params;
      const userId = req.user.id;
      const userPhongBanId = req.user.phongban_id;

      // 1. Lấy thông tin phiếu
      const [existing] = await connection.query(
        `
        SELECT 
          t.id_machine_internal_transfer, 
          t.status,
          t.created_by,
          l_to.id_department -- Lấy id_department thay vì id_phong_ban
        FROM tb_machine_internal_transfer t
        LEFT JOIN tb_location l_to ON l_to.id_location = t.to_location_id
        WHERE t.uuid_machine_internal_transfer = ?
        `,
        [uuid]
      );

      if (existing.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Transfer not found" });
      }

      const ticket = existing[0];

      // Tra cứu id_phong_ban từ id_department
      let to_location_phongban_id = null;
      if (ticket.id_department) {
        const [dept] = await connection.query(
          "SELECT id_phong_ban FROM tb_department WHERE id_department = ?",
          [ticket.id_department]
        );
        if (dept.length > 0) {
          to_location_phongban_id = dept[0].id_phong_ban;
        }
      }

      // 2. Kiểm tra logic
      if (ticket.status !== "pending_confirmation") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Phiếu không ở trạng thái 'Chờ xác nhận'",
        });
      }

      if (ticket.created_by === userId) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không thể tự xác nhận phiếu mình tạo",
        });
      }

      // 3. Kiểm tra phòng ban của User 2
      if (!userPhongBanId) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "Không tìm thấy phòng ban của người dùng trong token",
        });
      }

      // 4. So sánh phòng ban (Dùng biến đã tra cứu)
      if (userPhongBanId !== to_location_phongban_id) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message:
            "Bạn không thuộc phòng ban của vị trí đến để xác nhận phiếu này",
        });
      }

      // 5. Cập nhật phiếu
      await connection.query(
        `
        UPDATE tb_machine_internal_transfer 
        SET 
          status = 'pending_approval', 
          confirmed_by = ?,
          confirmed_at = CURRENT_TIMESTAMP,
          updated_by = ?, 
          updated_at = CURRENT_TIMESTAMP
        WHERE id_machine_internal_transfer = ?
        `,
        [userId, userId, ticket.id_machine_internal_transfer]
      );

      await connection.commit();
      res.json({ success: true, message: "Xác nhận phiếu thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error confirming transfer:", error);
      res
        .status(500)
        .json({ success: false, message: "Lỗi máy chủ", error: error.message });
    } finally {
      connection.release();
    }
  }
);

// PUT /api/internal-transfers/:uuid/approve - (ADMIN) Approve ticket
app.put(
  "/api/internal-transfers/:uuid/approve",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();
      const { uuid } = req.params;
      const userId = req.user.id; // ID của Admin

      // 1. Kiểm tra quyền Admin
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      if (!isAdmin) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền Admin để duyệt phiếu",
        });
      }

      // 2. Lấy thông tin phiếu
      const [existing] = await connection.query(
        `
        SELECT 
          t.id_machine_internal_transfer, 
          t.status,
          t.to_location_id,
          t.created_by,
          l_to.name_location as to_location_name
        FROM tb_machine_internal_transfer t
        LEFT JOIN tb_location l_to ON l_to.id_location = t.to_location_id
        WHERE t.uuid_machine_internal_transfer = ?
        `,
        [uuid]
      );

      if (existing.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Transfer not found" });
      }

      const ticket = existing[0];

      // 3. Kiểm tra logic
      if (ticket.status !== "pending_approval") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Phiếu không ở trạng thái 'Chờ duyệt'",
        });
      }

      // 4. Cập nhật trạng thái phiếu
      await connection.query(
        `
        UPDATE tb_machine_internal_transfer 
        SET 
          status = 'completed', 
          updated_by = ?, 
          updated_at = CURRENT_TIMESTAMP
        WHERE id_machine_internal_transfer = ?
        `,
        [userId, ticket.id_machine_internal_transfer]
      );

      // 5. Kích hoạt logic duyệt phiếu (cập nhật vị trí máy; created_by/updated_by = người tạo phiếu)
      await handleInternalTransferApproval(
        connection,
        ticket.id_machine_internal_transfer,
        ticket.to_location_id,
        ticket.to_location_name,
        ticket.created_by
      );

      await connection.commit();
      res.json({ success: true, message: "Duyệt phiếu thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error approving transfer:", error);
      res
        .status(500)
        .json({ success: false, message: "Lỗi máy chủ", error: error.message });
    } finally {
      connection.release();
    }
  }
);

// PUT /api/internal-transfers/:uuid/cancel - (CANCEL)
app.put(
  "/api/internal-transfers/:uuid/cancel",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { uuid } = req.params;
      const userId = req.user.id;

      // 1. Kiểm tra quyền (Admin hoặc Người tạo)
      const [perms] = await connection.query(
        "SELECT p.name_permission FROM tb_user_permission up JOIN tb_permission p ON up.id_permission = p.id_permission WHERE up.id_nhan_vien = ?",
        [userId]
      );
      const isAdmin = perms.map((p) => p.name_permission).includes("admin");

      const [existing] = await connection.query(
        "SELECT id_machine_internal_transfer, created_by, status FROM tb_machine_internal_transfer WHERE uuid_machine_internal_transfer = ?",
        [uuid]
      );

      if (existing.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Transfer not found" });
      }

      const ticket = existing[0];

      if (!isAdmin && ticket.created_by !== userId) {
        await connection.rollback();
        return res.status(403).json({
          success: false,
          message: "Bạn không có quyền hủy phiếu này",
        });
      }

      if (ticket.status === "completed" || ticket.status === "cancelled") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Không thể hủy phiếu đã hoàn thành hoặc đã hủy",
        });
      }

      // 2. Cập nhật trạng thái phiếu
      await connection.query(
        `
        UPDATE tb_machine_internal_transfer 
        SET status = 'cancelled', updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id_machine_internal_transfer = ?
        `,
        [userId, ticket.id_machine_internal_transfer]
      );

      // KHÔNG chạy logic handleInternalTransferApproval vì là Hủy

      await connection.commit();
      res.json({
        success: true,
        message: "Đã hủy phiếu thành công",
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error cancelling transfer:", error);
      res
        .status(500)
        .json({ success: false, message: "Lỗi máy chủ", error: error.message });
    } finally {
      connection.release();
    }
  }
);

const handleInternalTransferApproval = async (
  connection,
  ticketId,
  toLocationId,
  toLocationName, // Cần tên vị trí đến
  creatorId, // id người tạo phiếu -> tb_machine_location, tb_machine_location_history, tb_machine.updated_by
  forcedTargetStatus = null
) => {
  let targetStatus = forcedTargetStatus;

  if (!targetStatus) {
    // 1. Lấy thông tin target_status từ phiếu
    const [ticketInfo] = await connection.query(
      `SELECT target_status FROM tb_machine_internal_transfer WHERE id_machine_internal_transfer = ?`,
      [ticketId]
    );
    targetStatus = ticketInfo[0]?.target_status;
  }

  // 2. Lấy tất cả máy móc trong phiếu
  const [details] = await connection.query(
    `SELECT id_machine, from_location_id FROM tb_machine_internal_transfer_detail WHERE id_machine_internal_transfer = ?`,
    [ticketId]
  );

  if (details.length === 0) {
    console.warn(`No machines found for internal transfer ID: ${ticketId}`);
    return;
  }

  // 3. Xác định trạng thái mới
  let newMachineStatus = "in_use"; // Mặc định nếu ra xưởng

  const normalizedLocName = (toLocationName || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  // Các kho đặc biệt (vật tư/thành phẩm) coi như "ra xưởng" -> in_use
  const IN_USE_WAREHOUSES = ["kho npl", "kho tp1", "kho tp2"];
  const isInUseWarehouse = IN_USE_WAREHOUSES.includes(normalizedLocName);

  if (normalizedLocName.includes("kho") && !isInUseWarehouse) {
    // Nếu vào KHO (trừ NPL/TP1/TP2):
    if (targetStatus && targetStatus.trim() !== "") {
      // Nếu có targetStatus (vd: pending_liquidation), DÙNG NGAY
      newMachineStatus = targetStatus;
    } else {
      // Nếu không có, mới fallback về available
      newMachineStatus = "available";
    }
  } else {
    // Nếu ra XƯỞNG hoặc vào kho NPL / TP1 / TP2
    newMachineStatus = "in_use";
  }

  // 4. Lặp qua từng máy để cập nhật
  for (const detail of details) {
    const idMachine = detail.id_machine;
    const idToLocation = toLocationId;
    const expectedFromLocationId = detail.from_location_id;

    // a. Lấy vị trí và trạng thái hiện tại của MÁY NÀY
    const [machineStatusAndLoc] = await connection.query(
      `SELECT m.current_status, ml.id_location, ml.id_machine AS location_machine_id, tl.id_department
       FROM tb_machine m 
       LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
       LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
       WHERE m.id_machine = ?`,
      [idMachine]
    );

    if (machineStatusAndLoc.length === 0) continue;
    const {
      current_status,
      id_location: idFromLocation,
      location_machine_id,
      id_department,
    } = machineStatusAndLoc[0];

    // Bỏ qua nếu máy ở trạng thái test (temporary)
    if (current_status === "temporary") {
      continue;
    }

    // Guard: nếu máy hiện tại đang nằm ở department = 10 (Đơn vị bên ngoài)
    // thì bỏ qua việc cập nhật điều chuyển
    if (String(id_department) === "10") {
      continue;
    }

    // Guard: nếu vị trí hiện tại của máy khác với vị trí khi tạo phiếu (from_location_id) thì bỏ qua.
    const normalizedExpectedFrom =
      expectedFromLocationId === null ? null : Number(expectedFromLocationId);
    const normalizedCurrentFrom =
      idFromLocation === null ? null : Number(idFromLocation);

    if (normalizedExpectedFrom !== normalizedCurrentFrom) {
      let ticketCreatedAt = new Date();
      const [tRow] = await connection.query(
        "SELECT created_at FROM tb_machine_internal_transfer WHERE id_machine_internal_transfer = ?",
        [ticketId]
      );
      if (tRow.length > 0) ticketCreatedAt = tRow[0].created_at;

      const isValid = await checkParallelSlipValid(
        connection,
        idMachine,
        ticketCreatedAt,
        expectedFromLocationId,
        "transfer",
        ticketId
      );
      if (!isValid) {
        continue;
      }
    }

    // b. Ghi lịch sử (created_by, updated_by = người tạo phiếu)
    if (idFromLocation !== idToLocation) {
      await connection.query(
        `
        INSERT INTO tb_machine_location_history
          (id_machine, id_from_location, id_to_location, move_date, created_by, updated_by)
        VALUES (?, ?, ?, CURDATE(), ?, ?)
        `,
        [idMachine, idFromLocation, idToLocation, creatorId, creatorId]
      );
    }

    // c. Cập nhật/Thêm vào tb_machine_location (created_by, updated_by = người tạo phiếu)
    if (location_machine_id === null) {
      // INSERT nếu máy chưa có vị trí
      await connection.query(
        `
        INSERT INTO tb_machine_location
          (id_machine, id_location, created_by, updated_by)
        VALUES (?, ?, ?, ?)
        `,
        [idMachine, idToLocation, creatorId, creatorId]
      );
    } else if (idFromLocation !== idToLocation) {
      // UPDATE nếu vị trí thay đổi
      await connection.query(
        `
        UPDATE tb_machine_location
        SET id_location = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id_machine = ?
        `,
        [idToLocation, creatorId, idMachine]
      );
    } else {
      // Vị trí không thay đổi, chỉ cập nhật (touch)
      await connection.query(
        `
        UPDATE tb_machine_location
        SET updated_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id_machine = ?
        `,
        [creatorId, idMachine]
      );
    }

    // d. Cập nhật trạng thái máy (tb_machine) – updated_by = người tạo phiếu
    await connection.query(
      `
      UPDATE tb_machine
      SET 
        current_status = ?,
        updated_by = ?, 
        updated_at = CURRENT_TIMESTAMP
      WHERE id_machine = ?
      `,
      [newMachineStatus, creatorId, idMachine]
    );
  }
};

// MARK: LOCATION TRACKING

// GET /api/locations/:uuid/machines - Get all machines currently at a location
app.get(
  "/api/locations/:uuid/machines",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 20;
      const offset = (page - 1) * limit;

      const {
        type_machines,
        model_machines,
        attribute_machines,
        manufacturers,
        suppliers,
        current_status,
        is_borrowed_or_rented_or_borrowed_out,
        has_air_volume,
        name_categories,
        is_spare_part,
      } = req.query;

      // 1. Get internal location ID
      const [locResult] = await tpmConnection.query(
        "SELECT id_location FROM tb_location WHERE uuid_location = ?",
        [uuid]
      );

      if (locResult.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Location not found",
        });
      }
      const idLocation = locResult[0].id_location;

      // 2. LẤY THỐNG KÊ (CHO CÁC THẺ) - LUÔN KHÔNG CÓ BỘ LỌC
      const statsQuery = `
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN m.current_status = 'available' THEN 1 ELSE 0 END) as available,
          SUM(CASE WHEN m.current_status = 'in_use' THEN 1 ELSE 0 END) as in_use,
          SUM(CASE WHEN m.current_status = 'maintenance' THEN 1 ELSE 0 END) as maintenance,
          SUM(CASE WHEN m.current_status = 'liquidation' THEN 1 ELSE 0 END) as liquidation,
          SUM(CASE WHEN m.current_status = 'disabled' THEN 1 ELSE 0 END) as disabled,
          SUM(CASE WHEN m.current_status = 'broken' THEN 1 ELSE 0 END) as broken,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed' THEN 1 ELSE 0 END) as borrowed,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'rented' THEN 1 ELSE 0 END) as rented,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_out' THEN 1 ELSE 0 END) as borrowed_out,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_return' THEN 1 ELSE 0 END) as borrowed_return,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'rented_return' THEN 1 ELSE 0 END) as rented_return
        FROM tb_machine_location ml
        JOIN tb_machine m ON m.id_machine = ml.id_machine
        WHERE ml.id_location = ?
        AND m.current_status != 'temporary'
        -- Chú ý: Không có filterClause ở đây
      `;
      const [statsResult] = await tpmConnection.query(statsQuery, [idLocation]);
      const stats = statsResult[0];

      // 3. XÂY DỰNG BỘ LỌC (CHO BẢNG VÀ PHÂN TRANG)
      let whereConditions = [];
      let filterParams = []; // Params chỉ cho filter (dùng cho count)
      let dataParams = [idLocation]; // Params cho data (dùng cho data query)

      // 1. Type filter
      if (type_machines && type_machines.length > 0) {
        whereConditions.push(`m.type_machine IN (?)`);
        const typeValues = Array.isArray(type_machines)
          ? type_machines
          : [type_machines];
        filterParams.push(typeValues);
        dataParams.push(typeValues);
      }
      // 2. Model filter
      if (model_machines && model_machines.length > 0) {
        whereConditions.push(`m.model_machine IN (?)`);
        const modelValues = Array.isArray(model_machines)
          ? model_machines
          : [model_machines];
        filterParams.push(modelValues);
        dataParams.push(modelValues);
      }
      // 3. Attribute filter
      if (attribute_machines && attribute_machines.length > 0) {
        whereConditions.push(`m.attribute_machine IN (?)`);
        const attrValues = Array.isArray(attribute_machines)
          ? attribute_machines
          : [attribute_machines];
        filterParams.push(attrValues);
        dataParams.push(attrValues);
      }
      // 4. Manufacturer filter
      if (manufacturers && manufacturers.length > 0) {
        whereConditions.push(`m.manufacturer IN (?)`);
        const manuValues = Array.isArray(manufacturers)
          ? manufacturers
          : [manufacturers];
        filterParams.push(manuValues);
        dataParams.push(manuValues);
      }
      // 5. Supplier filter
      if (suppliers && suppliers.length > 0) {
        whereConditions.push(`m.supplier IN (?)`);
        const supplierValues = Array.isArray(suppliers)
          ? suppliers
          : [suppliers];
        filterParams.push(supplierValues);
        dataParams.push(supplierValues);
      }
      // 6. Current Status filter
      if (current_status && current_status.length > 0) {
        whereConditions.push(`m.current_status IN (?)`);
        const statusValues = Array.isArray(current_status)
          ? current_status
          : [current_status];
        filterParams.push(statusValues);
        dataParams.push(statusValues);
      }
      // 7. Borrow Status filter
      if (
        is_borrowed_or_rented_or_borrowed_out &&
        is_borrowed_or_rented_or_borrowed_out.length > 0
      ) {
        const borrowValues = Array.isArray(
          is_borrowed_or_rented_or_borrowed_out
        )
          ? is_borrowed_or_rented_or_borrowed_out
          : [is_borrowed_or_rented_or_borrowed_out];

        const hasInternal = borrowValues.includes("internal");
        const otherValues = borrowValues.filter((v) => v !== "internal");

        let conditionParts = [];

        // Xử lý các giá trị có text (borrowed, rented, borrowed_out...)
        if (otherValues.length > 0) {
          // Tạo dấu hỏi động: ?,?,?
          const placeholders = otherValues.map(() => "?").join(",");
          conditionParts.push(
            `m.is_borrowed_or_rented_or_borrowed_out IN (${placeholders})`
          );
          // Push từng giá trị vào params
          filterParams.push(...otherValues);
          dataParams.push(...otherValues);
        }

        // Xử lý internal (là NULL hoặc rỗng)
        if (hasInternal) {
          conditionParts.push(
            `(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out = '')`
          );
        }

        if (conditionParts.length > 0) {
          whereConditions.push(`(${conditionParts.join(" OR ")})`);
        }
      }

      // 8. Air volume / Air compressor filter
      if (has_air_volume === "true" || has_air_volume === true) {
        whereConditions.push(
          `(m.air_volume IS NOT NULL AND m.air_volume != '')`
        );
      }

      // 9. Category filter (Phân loại / Phụ tùng vật tư)
      if (name_categories && name_categories.length > 0) {
        whereConditions.push(`c.name_category IN (?)`);
        const catValues = Array.isArray(name_categories)
          ? name_categories
          : [name_categories];
        filterParams.push(catValues);
        dataParams.push(catValues);
      } else if (is_spare_part === "true" || is_spare_part === true) {
        whereConditions.push(`c.name_category = 'Phụ tùng vật tư'`);
      }

      const filterClause =
        whereConditions.length > 0
          ? `AND ${whereConditions.join(" AND ")}`
          : "";

      // 4. LẤY TỔNG SỐ (CHO PHÂN TRANG) - CÓ BỘ LỌC
      const countQuery = `
        SELECT COUNT(*) as total
        FROM tb_machine_location ml
        JOIN tb_machine m ON m.id_machine = ml.id_machine
        LEFT JOIN tb_category c ON c.id_category = m.id_category
        WHERE ml.id_location = ?
        ${filterClause}
      `;
      const [countResult] = await tpmConnection.query(countQuery, [
        idLocation,
        ...filterParams,
      ]);
      const total = countResult[0].total; // This is the filtered total
      const totalPages = Math.ceil(total / limit);

      // 5. LẤY DỮ LIỆU BẢNG (CHO BẢNG) - CÓ BỘ LỌC
      const dataQuery = `
        SELECT 
          m.uuid_machine,
          m.code_machine,
          m.type_machine,
          m.attribute_machine,
          m.model_machine,
          m.serial_machine,
          m.current_status,
          m.is_borrowed_or_rented_or_borrowed_out,
          c.name_category,
          m.manufacturer
        FROM tb_machine_location ml
        JOIN tb_machine m ON m.id_machine = ml.id_machine
        LEFT JOIN tb_category c ON c.id_category = m.id_category
        WHERE ml.id_location = ?
        AND m.current_status != 'temporary'
        ${filterClause}
        LIMIT ? OFFSET ?
      `;
      dataParams.push(limit, offset);
      const [machines] = await tpmConnection.query(dataQuery, dataParams);

      res.json({
        success: true,
        message: "Machines at location retrieved successfully",
        data: machines,
        stats: stats,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      console.error("Error fetching machines by location:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// GET /api/machines/:uuid/history - Get location history for a specific machine
app.get("/api/machines/:uuid/history", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;

    // 1. Get internal machine ID
    const [machineResult] = await tpmConnection.query(
      "SELECT id_machine, code_machine, type_machine, attribute_machine, model_machine FROM tb_machine WHERE uuid_machine = ?",
      [uuid]
    );

    if (machineResult.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Machine not found",
      });
    }
    const idMachine = machineResult[0].id_machine;

    // 2. Get history (MODIFIED QUERY)
    const [history] = await tpmConnection.query(
      `
      SELECT 
        h.move_date,
        l_from.name_location as from_location_name,
        l_to.name_location as to_location_name,
        h.created_at,
        h.created_by,
        
        -- Lấy thông tin user thật từ DB HiTimesheet
        nv.ma_nv AS real_ma_nv,
        nv.ten_nv AS real_ten_nv,

        -- Dùng CASE để điền thông tin user ảo (test users)
        CASE
          WHEN h.created_by = 99999 THEN '99999'
          WHEN h.created_by = 99990 THEN '99990'
          WHEN h.created_by = 99991 THEN '99991'
          WHEN h.created_by = 99992 THEN '99992'
          WHEN h.created_by = 99993 THEN '99993'
          WHEN h.created_by = 99994 THEN '99994'
          WHEN h.created_by = 99995 THEN '99995'
          ELSE nv.ma_nv
        END AS ma_nv,

        CASE
          WHEN h.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN h.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN h.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN h.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN h.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN h.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN h.created_by = 99995 THEN 'Viewer (Test)'
          ELSE nv.ten_nv
        END AS ten_nv

      FROM tb_machine_location_history h
      LEFT JOIN tb_location l_from ON l_from.id_location = h.id_from_location
      LEFT JOIN tb_location l_to ON l_to.id_location = h.id_to_location
      
      -- JOIN sang CSDL thứ 2 (dataHiTimesheet_database)
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien nv ON nv.id = h.created_by
      
      WHERE h.id_machine = ?
      ORDER BY h.move_date DESC, h.created_at DESC
      `,
      [idMachine]
    );

    res.json({
      success: true,
      message: "Machine location history retrieved successfully",
      data: {
        machine: {
          uuid_machine: uuid,
          code_machine: machineResult[0].code_machine,
          type_machine: machineResult[0].type_machine,
          model_machine: machineResult[0].model_machine,
          attribute_machine: machineResult[0].attribute_machine,
        },
        history: history, // history giờ đã chứa ma_nv và ten_nv
      },
    });
  } catch (error) {
    console.error("Error fetching machine location history:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// GET /api/locations/:uuid/stats-by-type - Get machine counts by type FOR A SPECIFIC LOCATION
app.get(
  "/api/locations/:uuid/stats-by-type",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;

      // 1. Lấy ID nội bộ của vị trí
      const [locResult] = await tpmConnection.query(
        "SELECT id_location FROM tb_location WHERE uuid_location = ?",
        [uuid]
      );

      if (locResult.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Location not found" });
      }
      const idLocation = locResult[0].id_location;

      // 2. Lấy thống kê theo loại máy cho vị trí đó
      const [stats] = await tpmConnection.query(
        `
        SELECT 
          m.type_machine,
          COUNT(*) as count
        FROM tb_machine m
        JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
        WHERE ml.id_location = ? 
          AND m.type_machine IS NOT NULL 
          AND m.type_machine != ''
          AND m.current_status != 'temporary'
        GROUP BY m.type_machine
        ORDER BY count DESC
        `,
        [idLocation]
      );

      res.json({
        success: true,
        message: "Stats by type for location retrieved successfully",
        data: stats, // Trả về mảng: [{ type_machine: 'Bàn hút', count: 51 }, ...]
      });
    } catch (error) {
      console.error("Error fetching stats by type for location:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// GET /api/departments/:uuid/machines - Get all machines & stats FOR A SPECIFIC DEPARTMENT
app.get(
  "/api/departments/:uuid/machines",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 20;
      const offset = (page - 1) * limit;

      const {
        type_machines,
        model_machines,
        attribute_machines,
        manufacturers,
        suppliers,
        name_locations,
        current_status,
        is_borrowed_or_rented_or_borrowed_out,
        has_air_volume,
        name_categories,
        is_spare_part,
      } = req.query;

      // 1. Get internal department ID
      const [deptResult] = await tpmConnection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [uuid]
      );

      if (deptResult.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Department not found" });
      }
      const idDepartment = deptResult[0].id_department;

      // 2. LẤY THỐNG KÊ (CHO CÁC THẺ) - LUÔN KHÔNG CÓ BỘ LỌC
      const statsQuery = `
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN m.current_status = 'available' THEN 1 ELSE 0 END) as available,
          SUM(CASE WHEN m.current_status = 'in_use' THEN 1 ELSE 0 END) as in_use,
          SUM(CASE WHEN m.current_status = 'maintenance' THEN 1 ELSE 0 END) as maintenance,
          SUM(CASE WHEN m.current_status = 'liquidation' THEN 1 ELSE 0 END) as liquidation,
          SUM(CASE WHEN m.current_status = 'disabled' THEN 1 ELSE 0 END) as disabled,
          SUM(CASE WHEN m.current_status = 'broken' THEN 1 ELSE 0 END) as broken,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed' THEN 1 ELSE 0 END) as borrowed,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'rented' THEN 1 ELSE 0 END) as rented,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_out' THEN 1 ELSE 0 END) as borrowed_out,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'borrowed_return' THEN 1 ELSE 0 END) as borrowed_return,
          SUM(CASE WHEN m.is_borrowed_or_rented_or_borrowed_out = 'rented_return' THEN 1 ELSE 0 END) as rented_return
        FROM tb_machine m
        JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
        JOIN tb_location tl ON ml.id_location = tl.id_location
        WHERE tl.id_department = ?
        AND m.current_status != 'temporary'
        -- Chú ý: Không có filterClause ở đây
      `;
      const [statsResult] = await tpmConnection.query(statsQuery, [
        idDepartment,
      ]);
      const stats = statsResult[0];

      // 3. XÂY DỰNG BỘ LỌC (CHO BẢNG VÀ PHÂN TRANG)
      let whereConditions = [];
      let filterParams = []; // Params chỉ cho filter (dùng cho count)
      let dataParams = [idDepartment]; // Params cho data (dùng cho data query)

      // 1. Type filter
      if (type_machines && type_machines.length > 0) {
        whereConditions.push(`m.type_machine IN (?)`);
        const typeValues = Array.isArray(type_machines)
          ? type_machines
          : [type_machines];
        filterParams.push(typeValues);
        dataParams.push(typeValues);
      }
      // 2. Model filter
      if (model_machines && model_machines.length > 0) {
        whereConditions.push(`m.model_machine IN (?)`);
        const modelValues = Array.isArray(model_machines)
          ? model_machines
          : [model_machines];
        filterParams.push(modelValues);
        dataParams.push(modelValues);
      }
      // 3. Attribute filter
      if (attribute_machines && attribute_machines.length > 0) {
        whereConditions.push(`m.attribute_machine IN (?)`);
        const attrValues = Array.isArray(attribute_machines)
          ? attribute_machines
          : [attribute_machines];
        filterParams.push(attrValues);
        dataParams.push(attrValues);
      }
      // 4. Manufacturer filter
      if (manufacturers && manufacturers.length > 0) {
        whereConditions.push(`m.manufacturer IN (?)`);
        const manuValues = Array.isArray(manufacturers)
          ? manufacturers
          : [manufacturers];
        filterParams.push(manuValues);
        dataParams.push(manuValues);
      }
      // 5. Supplier filter
      if (suppliers && suppliers.length > 0) {
        whereConditions.push(`m.supplier IN (?)`);
        const supplierValues = Array.isArray(suppliers)
          ? suppliers
          : [suppliers];
        filterParams.push(supplierValues);
        dataParams.push(supplierValues);
      }
      // 6. Location filter (specific to department view)
      if (name_locations && name_locations.length > 0) {
        whereConditions.push(`tl.name_location IN (?)`);
        const locValues = Array.isArray(name_locations)
          ? name_locations
          : [name_locations];
        filterParams.push(locValues);
        dataParams.push(locValues);
      }
      // 5. Current Status filter
      if (current_status && current_status.length > 0) {
        whereConditions.push(`m.current_status IN (?)`);
        const statusValues = Array.isArray(current_status)
          ? current_status
          : [current_status];
        filterParams.push(statusValues);
        dataParams.push(statusValues);
      }
      // 6. Borrow Status filter
      if (
        is_borrowed_or_rented_or_borrowed_out &&
        is_borrowed_or_rented_or_borrowed_out.length > 0
      ) {
        const borrowValues = Array.isArray(
          is_borrowed_or_rented_or_borrowed_out
        )
          ? is_borrowed_or_rented_or_borrowed_out
          : [is_borrowed_or_rented_or_borrowed_out];

        const hasInternal = borrowValues.includes("internal");
        const otherValues = borrowValues.filter((v) => v !== "internal");

        let conditionParts = [];

        if (otherValues.length > 0) {
          const placeholders = otherValues.map(() => "?").join(",");
          conditionParts.push(
            `m.is_borrowed_or_rented_or_borrowed_out IN (${placeholders})`
          );
          filterParams.push(...otherValues);
          dataParams.push(...otherValues);
        }

        if (hasInternal) {
          conditionParts.push(
            `(m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out = '')`
          );
        }

        if (conditionParts.length > 0) {
          whereConditions.push(`(${conditionParts.join(" OR ")})`);
        }
      }

      // 7. Air volume / Air compressor filter
      if (has_air_volume === "true" || has_air_volume === true) {
        whereConditions.push(
          `(m.air_volume IS NOT NULL AND m.air_volume != '')`
        );
      }

      // 8. Category filter (Phân loại / Phụ tùng vật tư)
      if (name_categories && name_categories.length > 0) {
        whereConditions.push(`c.name_category IN (?)`);
        const catValues = Array.isArray(name_categories)
          ? name_categories
          : [name_categories];
        filterParams.push(catValues);
        dataParams.push(catValues);
      } else if (is_spare_part === "true" || is_spare_part === true) {
        whereConditions.push(`c.name_category = 'Phụ tùng vật tư'`);
      }

      const filterClause =
        whereConditions.length > 0
          ? `AND ${whereConditions.join(" AND ")}`
          : "";

      // 4. LẤY TỔNG SỐ (CHO PHÂN TRANG) - CÓ BỘ LỌC
      const countQuery = `
        SELECT COUNT(*) as total
        FROM tb_machine m
        JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
        JOIN tb_location tl ON ml.id_location = tl.id_location
        LEFT JOIN tb_category c ON c.id_category = m.id_category
        WHERE tl.id_department = ?
        ${filterClause}
      `;
      const [countResult] = await tpmConnection.query(countQuery, [
        idDepartment,
        ...filterParams,
      ]);
      const total = countResult[0].total; // This is the filtered total
      const totalPages = Math.ceil(total / limit);

      // 5. LẤY DỮ LIỆU BẢNG (CHO BẢNG) - CÓ BỘ LỌC
      const dataQuery = `
        SELECT 
          m.uuid_machine,
          m.code_machine,
          m.type_machine,
          m.attribute_machine,
          m.model_machine,
          m.serial_machine,
          m.current_status,
          m.is_borrowed_or_rented_or_borrowed_out,
          c.name_category,
          m.manufacturer,
          tl.name_location -- Thêm tên vị trí của máy
        FROM tb_machine m
        JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
        JOIN tb_location tl ON ml.id_location = tl.id_location
        LEFT JOIN tb_category c ON c.id_category = m.id_category
        WHERE tl.id_department = ?
        AND m.current_status != 'temporary'
        ${filterClause}
        ORDER BY tl.name_location ASC
        LIMIT ? OFFSET ?
      `;
      dataParams.push(limit, offset);
      const [machines] = await tpmConnection.query(dataQuery, dataParams);

      res.json({
        success: true,
        message: "Machines at department retrieved successfully",
        data: machines,
        stats: stats,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      console.error("Error fetching machines by department:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// GET /api/departments/:uuid/stats-by-type - Get machine counts by type FOR A SPECIFIC DEPARTMENT
app.get(
  "/api/departments/:uuid/stats-by-type",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;

      // 1. Lấy ID nội bộ của đơn vị
      const [deptResult] = await tpmConnection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [uuid]
      );

      if (deptResult.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Department not found" });
      }
      const idDepartment = deptResult[0].id_department;

      // 2. Lấy thống kê theo loại máy
      const [stats] = await tpmConnection.query(
        `
        SELECT 
          m.type_machine,
          COUNT(*) as count
        FROM tb_machine m
        JOIN tb_machine_location ml ON m.id_machine = ml.id_machine
        JOIN tb_location tl ON ml.id_location = tl.id_location
        WHERE tl.id_department = ?
          AND m.type_machine IS NOT NULL 
          AND m.type_machine != ''
          AND m.current_status != 'temporary'
        GROUP BY m.type_machine
        ORDER BY count DESC
        `,
        [idDepartment]
      );

      res.json({
        success: true,
        message: "Stats by type for department retrieved successfully",
        data: stats,
      });
    } catch (error) {
      console.error("Error fetching stats by type for department:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    }
  }
);

// POST /api/locations/update-machines - Update locations for multiple machines directly
app.post(
  "/api/locations/update-machines",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { to_location_uuid, machines } = req.body; // machines: [{ uuid_machine }]
      const userId = req.user.id;

      if (!to_location_uuid || !machines || machines.length === 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Vị trí đích và danh sách máy là bắt buộc.",
        });
      }

      // 1. Lấy ID và tên vị trí đích
      const [toLocResult] = await connection.query(
        "SELECT id_location, name_location FROM tb_location WHERE uuid_location = ?",
        [to_location_uuid]
      );

      if (toLocResult.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Không tìm thấy vị trí đích." });
      }
      const toLocationId = toLocResult[0].id_location;
      const toLocationName = toLocResult[0].name_location;

      // 2. Xác định trạng thái mới dựa trên vị trí đích
      const newMachineStatus =
        toLocationName && toLocationName.toLowerCase().includes("kho")
          ? "available"
          : "in_use";

      // 3. Lặp qua từng máy để cập nhật
      for (const machine of machines) {
        if (!machine.uuid_machine) continue;

        // a. Lấy ID máy
        const [machineResult] = await connection.query(
          "SELECT id_machine FROM tb_machine WHERE uuid_machine = ?",
          [machine.uuid_machine]
        );

        if (machineResult.length === 0) {
          console.warn(
            `Machine with UUID ${machine.uuid_machine} not found during direct update. Skipping.`
          );
          continue; // Bỏ qua nếu không tìm thấy máy
        }
        const idMachine = machineResult[0].id_machine;

        // b. Lấy vị trí hiện tại (from_location_id)
        const [currentLocResult] = await connection.query(
          "SELECT id_location FROM tb_machine_location WHERE id_machine = ?",
          [idMachine]
        );
        const idFromLocation =
          currentLocResult.length > 0 ? currentLocResult[0].id_location : null;

        // Chỉ xử lý nếu vị trí thay đổi hoặc chưa có vị trí
        if (idFromLocation !== toLocationId) {
          // c. Ghi lịch sử
          await connection.query(
            `
            INSERT INTO tb_machine_location_history
              (id_machine, id_from_location, id_to_location, move_date, created_by, updated_by)
            VALUES (?, ?, ?, CURDATE(), ?, ?)
            `,
            [idMachine, idFromLocation, toLocationId, userId, userId]
          );

          // d. Cập nhật/Thêm vào tb_machine_location
          if (currentLocResult.length === 0) {
            // INSERT
            await connection.query(
              `
              INSERT INTO tb_machine_location
                (id_machine, id_location, created_by, updated_by)
              VALUES (?, ?, ?, ?)
              `,
              [idMachine, toLocationId, userId, userId]
            );
          } else {
            // UPDATE
            await connection.query(
              `
              UPDATE tb_machine_location
              SET id_location = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id_machine = ?
              `,
              [toLocationId, userId, idMachine]
            );
          }

          // e. Cập nhật trạng thái máy (tb_machine)
          await connection.query(
            `
            UPDATE tb_machine
            SET 
              current_status = ?,
              updated_by = ?, 
              updated_at = CURRENT_TIMESTAMP
            WHERE id_machine = ?
            `,
            [newMachineStatus, userId, idMachine]
          );
        } else {
          // Nếu vị trí không đổi, chỉ cập nhật updated_at và updated_by
          await connection.query(
            `
             UPDATE tb_machine_location
             SET updated_by = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id_machine = ?
             `,
            [userId, idMachine]
          );
          // Cũng cập nhật updated_at trên tb_machine
          await connection.query(
            `
              UPDATE tb_machine
              SET updated_by = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id_machine = ?
              `,
            [userId, idMachine]
          );
        }
      } // End for loop

      await connection.commit();
      res.json({
        success: true,
        message: "Cập nhật vị trí máy móc thành công.",
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error updating machine locations directly:", error);
      res.status(500).json({
        success: false,
        message: "Internal server error",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// MARK: ADMIN

const authenticateAdmin = async (req, res, next) => {
  try {
    const userId = req.user.id; // Lấy từ 'authenticateToken'

    // Kiểm tra quyền 'admin' trong tb_user_permission
    const [perms] = await tpmConnection.query(
      `
      SELECT p.name_permission 
      FROM tb_user_permission up
      JOIN tb_permission p ON up.id_permission = p.id_permission
      WHERE up.id_nhan_vien = ? AND p.name_permission = 'admin'
      `,
      [userId]
    );

    if (perms.length === 0) {
      return res.status(403).json({
        success: false,
        message: "Bạn không có quyền Admin để thực hiện hành động này.",
      });
    }

    // Nếu là Admin, cho phép tiếp tục
    next();
  } catch (error) {
    console.error("Error in admin authentication middleware:", error);
    res.status(500).json({
      success: false,
      message: "Lỗi máy chủ khi xác thực quyền Admin",
      error: error.message,
    });
  }
};

// Middleware: Tất cả các route /api/admin/* đều phải qua 2 lớp xác thực
// 1. Phải đăng nhập (authenticateToken)
// 2. Phải là Admin (authenticateAdmin)
app.use("/api/admin", authenticateToken, authenticateAdmin);

// GET /api/admin/categories - Get all categories
app.get("/api/admin/categories", async (req, res) => {
  try {
    const [categories] = await tpmConnection.query(
      "SELECT uuid_category, name_category FROM tb_category"
    );
    res.json({ success: true, data: categories });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/categories - Create category
app.post("/api/admin/categories", async (req, res) => {
  try {
    const { name_category } = req.body;
    const userId = req.user.id;
    if (!name_category) {
      return res
        .status(400)
        .json({ success: false, message: "Tên loại là bắt buộc" });
    }
    const [result] = await tpmConnection.query(
      "INSERT INTO tb_category (name_category, created_by, updated_by) VALUES (?, ?, ?)",
      [name_category, userId, userId]
    );
    // Lấy lại dữ liệu vừa tạo (bao gồm UUID)
    const [newData] = await tpmConnection.query(
      "SELECT uuid_category, name_category FROM tb_category WHERE id_category = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo loại thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/categories/:uuid - Update category by UUID
app.put("/api/admin/categories/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_category } = req.body;
    const userId = req.user.id;
    if (!name_category) {
      return res
        .status(400)
        .json({ success: false, message: "Tên loại là bắt buộc" });
    }
    await tpmConnection.query(
      "UPDATE tb_category SET name_category = ?, updated_by = ? WHERE uuid_category = ?",
      [name_category, userId, uuid]
    );
    res.json({ success: true, message: "Cập nhật loại thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/hitimesheet-departments - Get all departments from HiTimeSheet
app.get("/api/admin/hitimesheet-departments", async (req, res) => {
  try {
    const [departments] = await dataHiTimesheetConnection.query(
      `
      SELECT DISTINCT ten_phong_ban 
      FROM sync_phong_ban
      WHERE ten_phong_ban IS NOT NULL AND ten_phong_ban != ''
      ORDER BY ten_phong_ban ASC
      `
    );
    res.json({ success: true, data: departments });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/departments-with-locations - Get departments with locations
app.get("/api/admin/departments-with-locations", async (req, res) => {
  try {
    // 1. Lấy tất cả Đơn vị (vẫn lấy id_phong_ban để tra cứu)
    const [departments] = await tpmConnection.query(
      "SELECT uuid_department, name_department, id_phong_ban FROM tb_department"
    );

    // 2. Lấy tất cả Vị trí (Không thay đổi)
    const [locations] = await tpmConnection.query(
      `
      SELECT 
        tl.uuid_location, 
        tl.name_location, 
        td.uuid_department 
      FROM tb_location tl
      JOIN tb_department td ON tl.id_department = td.id_department
      `
    );

    // 3. Logic tra cứu (Map) là BẮT BUỘC để lấy TÊN
    const phongBanIds = [
      ...new Set(departments.map((dept) => dept.id_phong_ban).filter(Boolean)),
    ];
    let phongBanMap = new Map();
    if (phongBanIds.length > 0) {
      // Dùng ID để tra cứu TÊN
      const [phongBanNames] = await dataHiTimesheetConnection.query(
        `SELECT id, ten_phong_ban FROM sync_phong_ban WHERE id IN (?)`,
        [phongBanIds]
      );
      phongBanMap = new Map(
        phongBanNames.map((pb) => [pb.id, pb.ten_phong_ban])
      );
    }

    // 4. Gộp Vị trí vào Đơn vị
    const data = departments.map((dept) => {
      const deptLocations = locations
        .filter((loc) => loc.uuid_department === dept.uuid_department)
        .map((loc) => ({
          uuid_location: loc.uuid_location,
          name_location: loc.name_location,
        }));

      const ten_phong_ban =
        phongBanMap.get(dept.id_phong_ban) || // Lấy tên (ví dụ: "Bộ phận Cơ Điện")
        "N/A"; // Nếu không có ID hoặc không tìm thấy, trả N/A

      return {
        uuid_department: dept.uuid_department,
        name_department: dept.name_department,
        ten_phong_ban: ten_phong_ban,
        locations: deptLocations,
      };
    });

    res.json({ success: true, data: data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/departments - Create department
app.post("/api/admin/departments", async (req, res) => {
  try {
    // SỬA: Lấy ten_phong_ban (string)
    const { name_department, ten_phong_ban } = req.body;
    const userId = req.user.id;
    if (!name_department) {
      return res
        .status(400)
        .json({ success: false, message: "Tên đơn vị là bắt buộc" });
    }

    let id_phong_ban = null;
    if (ten_phong_ban) {
      const [phongban] = await dataHiTimesheetConnection.query(
        "SELECT id FROM sync_phong_ban WHERE ten_phong_ban = ? LIMIT 1",
        [ten_phong_ban]
      );
      if (phongban.length > 0) {
        id_phong_ban = phongban[0].id;
      } else {
        console.warn(
          `(POST) Không tìm thấy ID cho ten_phong_ban: ${ten_phong_ban}`
        );
        // (Tùy chọn: Bạn có thể trả lỗi ở đây nếu muốn)
        // return res.status(404).json({ success: false, message: `Tên phòng ban '${ten_phong_ban}' không tồn tại trong HiTimeSheet.` });
      }
    }

    const [result] = await tpmConnection.query(
      "INSERT INTO tb_department (name_department, id_phong_ban, created_by, updated_by) VALUES (?, ?, ?, ?)",
      [name_department, id_phong_ban, userId, userId]
    );

    // Lấy lại dữ liệu vừa tạo
    const [newData] = await tpmConnection.query(
      "SELECT uuid_department, name_department FROM tb_department WHERE id_department = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo đơn vị thành công",
      data: {
        ...newData[0],
        ten_phong_ban: ten_phong_ban || "N/A", // Trả TÊN về cho frontend
        locations: [],
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/departments/:uuid - Update department by UUID
app.put("/api/admin/departments/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    // SỬA: Lấy ten_phong_ban (string)
    const { name_department, ten_phong_ban } = req.body;
    const userId = req.user.id;
    if (!name_department) {
      return res
        .status(400)
        .json({ success: false, message: "Tên đơn vị là bắt buộc" });
    }

    // SỬA: Logic tra cứu ID từ TÊN
    let id_phong_ban = null;
    if (ten_phong_ban) {
      const [phongban] = await dataHiTimesheetConnection.query(
        "SELECT id FROM sync_phong_ban WHERE ten_phong_ban = ? LIMIT 1",
        [ten_phong_ban]
      );
      if (phongban.length > 0) {
        id_phong_ban = phongban[0].id;
      } else {
        console.warn(
          `(PUT) Không tìm thấy ID cho ten_phong_ban: ${ten_phong_ban}`
        );
        // (Tùy chọn: trả lỗi)
        // return res.status(404).json({ success: false, message: `Tên phòng ban '${ten_phong_ban}' không tồn tại trong HiTimeSheet.` });
      }
    } // Nếu ten_phong_ban là rỗng/null (Không chọn), id_phong_ban sẽ là null

    await tpmConnection.query(
      "UPDATE tb_department SET name_department = ?, id_phong_ban = ?, updated_by = ? WHERE uuid_department = ?",
      [name_department, id_phong_ban, userId, uuid]
    );
    res.json({ success: true, message: "Cập nhật đơn vị thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/locations - Create location
app.post("/api/admin/locations", async (req, res) => {
  try {
    const { name_location, uuid_department } = req.body;
    const userId = req.user.id;
    if (!name_location || !uuid_department) {
      return res.status(400).json({
        success: false,
        message: "Tên vị trí và Đơn vị là bắt buộc",
      });
    }

    // Tìm id_department từ uuid_department
    const [dept] = await tpmConnection.query(
      "SELECT id_department FROM tb_department WHERE uuid_department = ?",
      [uuid_department]
    );
    if (dept.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy đơn vị (department).",
      });
    }
    const id_department = dept[0].id_department;

    const [result] = await tpmConnection.query(
      "INSERT INTO tb_location (name_location, id_department, created_by, updated_by) VALUES (?, ?, ?, ?)",
      [name_location, id_department, userId, userId]
    );
    // Lấy lại dữ liệu vừa tạo
    const [newData] = await tpmConnection.query(
      "SELECT * FROM tb_location WHERE id_location = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo vị trí thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/locations/:uuid - Update location by UUID
app.put("/api/admin/locations/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_location } = req.body;
    const userId = req.user.id;

    if (!name_location) {
      return res.status(400).json({
        success: false,
        message: "Tên vị trí là bắt buộc",
      });
    }

    await tpmConnection.query(
      "UPDATE tb_location SET name_location = ?, updated_by = ? WHERE uuid_location = ?",
      [name_location, userId, uuid]
    );
    res.json({ success: true, message: "Cập nhật vị trí thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/permissions - Lấy tất cả quyền đang có
app.get("/api/admin/permissions", async (req, res) => {
  try {
    // Lấy tên quyền
    const [permissions] = await tpmConnection.query(
      "SELECT name_permission FROM tb_permission"
    );
    res.json({
      success: true,
      data: permissions.map((p) => p.name_permission), // Trả về mảng TÊN: ['admin', 'edit', 'view']
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/users/search - Tìm user (không trả ID)
app.get("/api/admin/users/search", async (req, res) => {
  try {
    const { query } = req.query;
    if (!query || query.length < 2) {
      return res.json({ success: true, data: [] });
    }
    const searchPattern = `%${query}%`;
    // Tìm trong CSDL HiTimeSheet
    const [users] = await dataHiTimesheetConnection.query(
      `
      SELECT ma_nv, ten_nv 
      FROM sync_nhan_vien 
      WHERE ma_nv LIKE ? OR ten_nv LIKE ?
      ORDER BY ma_nv ASC
      `,
      [searchPattern, searchPattern]
    );
    res.json({ success: true, data: users });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/users/permissions - Lấy quyền của 1 user theo ma_nv
app.get("/api/admin/users/permissions", async (req, res) => {
  try {
    const { ma_nv } = req.query;
    if (!ma_nv) {
      return res
        .status(400)
        .json({ success: false, message: "ma_nv là bắt buộc" });
    }

    // 1. Tra cứu ID từ ma_nv (trong code)
    const [user] = await dataHiTimesheetConnection.query(
      "SELECT id FROM sync_nhan_vien WHERE ma_nv = ?",
      [ma_nv]
    );
    if (user.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy User" });
    }
    const id_nhan_vien = user[0].id;

    // 2. Lấy TÊN quyền từ ID
    const [permissions] = await tpmConnection.query(
      `
      SELECT p.name_permission
      FROM tb_user_permission up
      JOIN tb_permission p ON up.id_permission = p.id_permission
      WHERE up.id_nhan_vien = ?
      `,
      [id_nhan_vien]
    );

    res.json({
      success: true,
      data: permissions.map((p) => p.name_permission), // Trả về mảng TÊN: ['admin', 'edit']
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/users/permissions - Cập nhật quyền cho 1 user (bằng ma_nv và TÊN quyền)
app.put("/api/admin/users/permissions", async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    const { ma_nv, permissions } = req.body; // permissions là mảng TÊN: ['admin', 'edit']
    const userId = req.user.id; // ID của Admin đang thao tác

    if (!ma_nv) {
      return res
        .status(400)
        .json({ success: false, message: "ma_nv là bắt buộc" });
    }

    // 1. Tra cứu ID User từ ma_nv (trong code)
    const [user] = await dataHiTimesheetConnection.query(
      "SELECT id FROM sync_nhan_vien WHERE ma_nv = ?",
      [ma_nv]
    );
    if (user.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy User" });
    }
    const id_nhan_vien = user[0].id;

    // 2. Tra cứu ID Quyền từ TÊN quyền (trong code)
    let permissionIds = [];
    if (permissions && permissions.length > 0) {
      const [perms] = await connection.query(
        "SELECT id_permission FROM tb_permission WHERE name_permission IN (?)",
        [permissions]
      );
      permissionIds = perms.map((p) => p.id_permission);
    }

    // 3. Thực hiện Transaction: Xóa cũ, Thêm mới
    await connection.beginTransaction();

    // Xóa tất cả quyền cũ của user này
    await connection.query(
      "DELETE FROM tb_user_permission WHERE id_nhan_vien = ?",
      [id_nhan_vien]
    );

    // Thêm quyền mới (nếu có)
    if (permissionIds.length > 0) {
      const values = permissionIds.map((id_permission) => [
        id_permission,
        id_nhan_vien,
        userId, // created_by
        userId, // updated_by
      ]);
      await connection.query(
        "INSERT INTO tb_user_permission (id_permission, id_nhan_vien, created_by, updated_by) VALUES ?",
        [values]
      );
    }

    await connection.commit();
    res.json({ success: true, message: "Cập nhật quyền thành công" });
  } catch (error) {
    await connection.rollback();
    res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
});

// --- MACHINE TYPES ---
// POST /api/admin/machine-types - Create machine type
app.post("/api/admin/machine-types", async (req, res) => {
  try {
    const { name_machine_type } = req.body;
    const userId = req.user.id;
    if (!name_machine_type) {
      return res
        .status(400)
        .json({ success: false, message: "Tên loại máy là bắt buộc" });
    }
    const [result] = await tpmConnection.query(
      "INSERT INTO tb_machine_type (name_machine_type, created_by, updated_by) VALUES (?, ?, ?)",
      [name_machine_type, userId, userId]
    );
    const [newData] = await tpmConnection.query(
      "SELECT uuid_machine_type as uuid, name_machine_type as name FROM tb_machine_type WHERE id_machine_type = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo loại máy thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/machine-types/:uuid - Update machine type
app.put("/api/admin/machine-types/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_machine_type } = req.body;
    const userId = req.user.id;
    if (!name_machine_type) {
      return res
        .status(400)
        .json({ success: false, message: "Tên loại máy là bắt buộc" });
    }

    // Lấy tên loại máy cũ để cập nhật lại trong tb_machine
    const [oldTypeRows] = await tpmConnection.query(
      "SELECT name_machine_type FROM tb_machine_type WHERE uuid_machine_type = ?",
      [uuid]
    );
    const oldTypeName =
      oldTypeRows && oldTypeRows.length > 0
        ? oldTypeRows[0].name_machine_type
        : null;

    // Cập nhật tên loại máy trong bảng danh mục
    await tpmConnection.query(
      "UPDATE tb_machine_type SET name_machine_type = ?, updated_by = ? WHERE uuid_machine_type = ?",
      [name_machine_type, userId, uuid]
    );

    // Đồng bộ tên loại máy trong tb_machine (nếu tìm được tên cũ)
    if (oldTypeName) {
      await tpmConnection.query(
        "UPDATE tb_machine SET type_machine = ? WHERE type_machine = ?",
        [name_machine_type, oldTypeName]
      );
    }

    res.json({ success: true, message: "Cập nhật loại máy thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/machine-types/:uuid - Delete machine type
app.delete("/api/admin/machine-types/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    // Delete type-attribute relationships first
    await tpmConnection.query(
      "DELETE FROM tb_machine_type_attribute WHERE id_machine_type = (SELECT id_machine_type FROM tb_machine_type WHERE uuid_machine_type = ?)",
      [uuid]
    );
    await tpmConnection.query(
      "DELETE FROM tb_machine_type WHERE uuid_machine_type = ?",
      [uuid]
    );
    res.json({ success: true, message: "Xóa loại máy thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// --- MACHINE ATTRIBUTES ---
// GET /api/admin/machine-attributes - Get all machine attributes
app.get("/api/machine-attributes", async (req, res) => {
  try {
    const [attributes] = await tpmConnection.query(
      `SELECT 
        uuid_machine_attribute as uuid,
        name_machine_attribute as name
      FROM tb_machine_attribute
      ORDER BY name_machine_attribute ASC`
    );
    res.json({ success: true, data: attributes });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/machine-attributes - Create machine attribute
app.post("/api/admin/machine-attributes", async (req, res) => {
  try {
    const { name_machine_attribute } = req.body;
    const userId = req.user.id;
    if (!name_machine_attribute) {
      return res
        .status(400)
        .json({ success: false, message: "Tên đặc tính là bắt buộc" });
    }
    const [result] = await tpmConnection.query(
      "INSERT INTO tb_machine_attribute (name_machine_attribute, created_by, updated_by) VALUES (?, ?, ?)",
      [name_machine_attribute, userId, userId]
    );
    const [newData] = await tpmConnection.query(
      "SELECT uuid_machine_attribute as uuid, name_machine_attribute as name FROM tb_machine_attribute WHERE id_machine_attribute = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo đặc tính thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/machine-attributes/:uuid - Update machine attribute
app.put("/api/admin/machine-attributes/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_machine_attribute } = req.body;
    const userId = req.user.id;
    if (!name_machine_attribute) {
      return res
        .status(400)
        .json({ success: false, message: "Tên đặc tính là bắt buộc" });
    }
    // Lấy tên đặc tính cũ để cập nhật lại trong tb_machine
    const [oldAttrRows] = await tpmConnection.query(
      "SELECT name_machine_attribute FROM tb_machine_attribute WHERE uuid_machine_attribute = ?",
      [uuid]
    );
    const oldAttrName =
      oldAttrRows && oldAttrRows.length > 0
        ? oldAttrRows[0].name_machine_attribute
        : null;

    // Cập nhật tên đặc tính trong bảng danh mục
    await tpmConnection.query(
      "UPDATE tb_machine_attribute SET name_machine_attribute = ?, updated_by = ? WHERE uuid_machine_attribute = ?",
      [name_machine_attribute, userId, uuid]
    );

    // Đồng bộ tên đặc tính trong tb_machine (nếu tìm được tên cũ)
    if (oldAttrName) {
      await tpmConnection.query(
        "UPDATE tb_machine SET attribute_machine = ? WHERE attribute_machine = ?",
        [name_machine_attribute, oldAttrName]
      );
    }

    res.json({ success: true, message: "Cập nhật đặc tính thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/machine-attributes/:uuid - Delete machine attribute
app.delete("/api/admin/machine-attributes/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    // Delete type-attribute relationships
    await tpmConnection.query(
      "DELETE FROM tb_machine_type_attribute WHERE id_machine_attribute = (SELECT id_machine_attribute FROM tb_machine_attribute WHERE uuid_machine_attribute = ?)",
      [uuid]
    );
    await tpmConnection.query(
      "DELETE FROM tb_machine_attribute WHERE uuid_machine_attribute = ?",
      [uuid]
    );
    res.json({ success: true, message: "Xóa đặc tính thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/machine-types/:uuid/attributes - Link attribute to type
app.post("/api/admin/machine-types/:uuid/attributes", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { attribute_uuid } = req.body;
    if (!attribute_uuid) {
      return res
        .status(400)
        .json({ success: false, message: "UUID đặc tính là bắt buộc" });
    }
    // Get IDs
    const [type] = await tpmConnection.query(
      "SELECT id_machine_type FROM tb_machine_type WHERE uuid_machine_type = ?",
      [uuid]
    );
    const [attr] = await tpmConnection.query(
      "SELECT id_machine_attribute FROM tb_machine_attribute WHERE uuid_machine_attribute = ?",
      [attribute_uuid]
    );
    if (type.length === 0 || attr.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Loại máy hoặc đặc tính không tồn tại",
      });
    }
    // Check if already linked
    const [existing] = await tpmConnection.query(
      "SELECT * FROM tb_machine_type_attribute WHERE id_machine_type = ? AND id_machine_attribute = ?",
      [type[0].id_machine_type, attr[0].id_machine_attribute]
    );
    if (existing.length > 0) {
      return res.status(400).json({
        success: false,
        message: "Đặc tính đã được liên kết với loại máy này",
      });
    }
    await tpmConnection.query(
      "INSERT INTO tb_machine_type_attribute (id_machine_type, id_machine_attribute) VALUES (?, ?)",
      [type[0].id_machine_type, attr[0].id_machine_attribute]
    );
    res.status(201).json({
      success: true,
      message: "Liên kết đặc tính với loại máy thành công",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/machine-types/:uuid/attributes/:attrUuid - Unlink attribute from type
app.delete(
  "/api/admin/machine-types/:uuid/attributes/:attrUuid",
  async (req, res) => {
    try {
      const { uuid, attrUuid } = req.params;
      const [type] = await tpmConnection.query(
        "SELECT id_machine_type FROM tb_machine_type WHERE uuid_machine_type = ?",
        [uuid]
      );
      const [attr] = await tpmConnection.query(
        "SELECT id_machine_attribute FROM tb_machine_attribute WHERE uuid_machine_attribute = ?",
        [attrUuid]
      );
      if (type.length === 0 || attr.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Loại máy hoặc đặc tính không tồn tại",
        });
      }
      await tpmConnection.query(
        "DELETE FROM tb_machine_type_attribute WHERE id_machine_type = ? AND id_machine_attribute = ?",
        [type[0].id_machine_type, attr[0].id_machine_attribute]
      );
      res.json({ success: true, message: "Hủy liên kết đặc tính thành công" });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/admin/machine-type-attribute-specs/:typeUuid - Get specs for machine type & attributes
app.get(
  "/api/admin/machine-type-attribute-specs/:typeUuid",
  authenticateToken,
  async (req, res) => {
    try {
      const { typeUuid } = req.params;
      const [specs] = await tpmConnection.query(
        `SELECT 
          mt.uuid_machine_type,
          mt.name_machine_type,
          ma.uuid_machine_attribute,
          ma.name_machine_attribute,
          specs.power,
          specs.pressure,
          specs.voltage,
          specs.air_volume
        FROM tb_machine_type_attribute_specs specs
        JOIN tb_machine_type mt ON mt.id_machine_type = specs.id_machine_type
        LEFT JOIN tb_machine_attribute ma ON ma.id_machine_attribute = specs.id_machine_attribute
        WHERE mt.uuid_machine_type = ?`,
        [typeUuid]
      );
      res.json({ success: true, data: specs });
    } catch (error) {
      console.error("Error fetching machine type attribute specs:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// POST /api/admin/machine-type-attribute-specs - Save/update spec for machine type and attribute
app.post(
  "/api/admin/machine-type-attribute-specs",
  authenticateToken,
  async (req, res) => {
    try {
      const {
        type_uuid,
        attribute_uuid,
        power,
        pressure,
        voltage,
        air_volume,
      } = req.body;
      const userId = req.user.id;

      if (!type_uuid) {
        return res
          .status(400)
          .json({ success: false, message: "type_uuid là bắt buộc" });
      }

      // Lookup type ID
      const [typeRows] = await tpmConnection.query(
        "SELECT id_machine_type FROM tb_machine_type WHERE uuid_machine_type = ?",
        [type_uuid]
      );
      if (typeRows.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Loại máy không tồn tại" });
      }
      const id_machine_type = typeRows[0].id_machine_type;

      // Lookup attribute ID if attribute_uuid provided
      let id_machine_attribute = null;
      if (attribute_uuid) {
        const [attrRows] = await tpmConnection.query(
          "SELECT id_machine_attribute FROM tb_machine_attribute WHERE uuid_machine_attribute = ?",
          [attribute_uuid]
        );
        if (attrRows.length > 0) {
          id_machine_attribute = attrRows[0].id_machine_attribute;
        }
      }

      // Thông số kỹ thuật lưu dạng double -> dùng parseFloat để giữ phần thập phân
      const toSpecNumber = (val) => {
        if (val === undefined || val === null || val === "") return null;
        const parsed = parseFloat(String(val).replace(",", "."));
        return isNaN(parsed) ? null : parsed;
      };
      const pPower = toSpecNumber(power);
      const pPressure = toSpecNumber(pressure);
      const pVoltage = toSpecNumber(voltage);
      const pAirVolume = toSpecNumber(air_volume);

      let existingRows = [];
      if (id_machine_attribute === null) {
        [existingRows] = await tpmConnection.query(
          "SELECT * FROM tb_machine_type_attribute_specs WHERE id_machine_type = ? AND id_machine_attribute IS NULL",
          [id_machine_type]
        );
      } else {
        [existingRows] = await tpmConnection.query(
          "SELECT * FROM tb_machine_type_attribute_specs WHERE id_machine_type = ? AND id_machine_attribute = ?",
          [id_machine_type, id_machine_attribute]
        );
      }

      if (existingRows.length > 0) {
        if (id_machine_attribute === null) {
          await tpmConnection.query(
            `UPDATE tb_machine_type_attribute_specs 
             SET power = ?, pressure = ?, voltage = ?, air_volume = ?, updated_by = ?
             WHERE id_machine_type = ? AND id_machine_attribute IS NULL`,
            [pPower, pPressure, pVoltage, pAirVolume, userId, id_machine_type]
          );
        } else {
          await tpmConnection.query(
            `UPDATE tb_machine_type_attribute_specs 
             SET power = ?, pressure = ?, voltage = ?, air_volume = ?, updated_by = ?
             WHERE id_machine_type = ? AND id_machine_attribute = ?`,
            [
              pPower,
              pPressure,
              pVoltage,
              pAirVolume,
              userId,
              id_machine_type,
              id_machine_attribute,
            ]
          );
        }
      } else {
        await tpmConnection.query(
          `INSERT INTO tb_machine_type_attribute_specs 
           (id_machine_type, id_machine_attribute, power, pressure, voltage, air_volume, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id_machine_type,
            id_machine_attribute,
            pPower,
            pPressure,
            pVoltage,
            pAirVolume,
            userId,
            userId,
          ]
        );
      }

      res.json({
        success: true,
        message: "Lưu thông số kỹ thuật thành công",
      });
    } catch (error) {
      console.error("Error saving machine type attribute spec:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// --- MACHINE MANUFACTURERS ---
// POST /api/admin/machine-manufacturers - Create manufacturer
app.post("/api/admin/machine-manufacturers", async (req, res) => {
  try {
    const { name_machine_manufacturer } = req.body;
    const userId = req.user.id;
    if (!name_machine_manufacturer) {
      return res
        .status(400)
        .json({ success: false, message: "Tên hãng sản xuất là bắt buộc" });
    }
    const [result] = await tpmConnection.query(
      "INSERT INTO tb_machine_manufacturer (name_machine_manufacturer, created_by, updated_by) VALUES (?, ?, ?)",
      [name_machine_manufacturer, userId, userId]
    );
    const [newData] = await tpmConnection.query(
      "SELECT uuid_machine_manufacturer as uuid, name_machine_manufacturer as name FROM tb_machine_manufacturer WHERE id_machine_manufacturer = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo hãng sản xuất thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/machine-manufacturers/:uuid - Update manufacturer
app.put("/api/admin/machine-manufacturers/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_machine_manufacturer } = req.body;
    const userId = req.user.id;
    if (!name_machine_manufacturer) {
      return res
        .status(400)
        .json({ success: false, message: "Tên hãng sản xuất là bắt buộc" });
    }
    // Lấy tên hãng sản xuất cũ để cập nhật lại trong tb_machine
    const [oldManuRows] = await tpmConnection.query(
      "SELECT name_machine_manufacturer FROM tb_machine_manufacturer WHERE uuid_machine_manufacturer = ?",
      [uuid]
    );
    const oldManuName =
      oldManuRows && oldManuRows.length > 0
        ? oldManuRows[0].name_machine_manufacturer
        : null;

    // Cập nhật tên hãng sản xuất trong bảng danh mục
    await tpmConnection.query(
      "UPDATE tb_machine_manufacturer SET name_machine_manufacturer = ?, updated_by = ? WHERE uuid_machine_manufacturer = ?",
      [name_machine_manufacturer, userId, uuid]
    );

    // Đồng bộ tên hãng sản xuất trong tb_machine (nếu tìm được tên cũ)
    if (oldManuName) {
      await tpmConnection.query(
        "UPDATE tb_machine SET manufacturer = ? WHERE manufacturer = ?",
        [name_machine_manufacturer, oldManuName]
      );
    }

    res.json({ success: true, message: "Cập nhật hãng sản xuất thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/machine-manufacturers/:uuid - Delete manufacturer
app.delete("/api/admin/machine-manufacturers/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    await tpmConnection.query(
      "DELETE FROM tb_machine_manufacturer WHERE uuid_machine_manufacturer = ?",
      [uuid]
    );
    res.json({ success: true, message: "Xóa hãng sản xuất thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// --- MACHINE SUPPLIERS ---
// POST /api/admin/machine-suppliers - Create supplier
app.post("/api/admin/machine-suppliers", async (req, res) => {
  try {
    const { name_machine_supplier } = req.body;
    const userId = req.user.id;
    if (!name_machine_supplier) {
      return res
        .status(400)
        .json({ success: false, message: "Tên nhà cung cấp là bắt buộc" });
    }
    const [result] = await tpmConnection.query(
      "INSERT INTO tb_machine_supplier (name_machine_supplier, created_by, updated_by) VALUES (?, ?, ?)",
      [name_machine_supplier, userId, userId]
    );
    const [newData] = await tpmConnection.query(
      "SELECT uuid_machine_supplier as uuid, name_machine_supplier as name FROM tb_machine_supplier WHERE id_machine_supplier = ?",
      [result.insertId]
    );
    res.status(201).json({
      success: true,
      message: "Tạo nhà cung cấp thành công",
      data: newData[0],
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/machine-suppliers/:uuid - Update supplier
app.put("/api/admin/machine-suppliers/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_machine_supplier } = req.body;
    const userId = req.user.id;
    if (!name_machine_supplier) {
      return res
        .status(400)
        .json({ success: false, message: "Tên nhà cung cấp là bắt buộc" });
    }
    // Lấy tên nhà cung cấp cũ để cập nhật lại trong tb_machine
    const [oldSuppRows] = await tpmConnection.query(
      "SELECT name_machine_supplier FROM tb_machine_supplier WHERE uuid_machine_supplier = ?",
      [uuid]
    );
    const oldSuppName =
      oldSuppRows && oldSuppRows.length > 0
        ? oldSuppRows[0].name_machine_supplier
        : null;

    // Cập nhật tên nhà cung cấp trong bảng danh mục
    await tpmConnection.query(
      "UPDATE tb_machine_supplier SET name_machine_supplier = ?, updated_by = ? WHERE uuid_machine_supplier = ?",
      [name_machine_supplier, userId, uuid]
    );

    // Đồng bộ tên nhà cung cấp trong tb_machine (nếu tìm được tên cũ)
    if (oldSuppName) {
      await tpmConnection.query(
        "UPDATE tb_machine SET supplier = ? WHERE supplier = ?",
        [name_machine_supplier, oldSuppName]
      );
    }

    res.json({ success: true, message: "Cập nhật nhà cung cấp thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/machine-suppliers/:uuid - Delete supplier
app.delete("/api/admin/machine-suppliers/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    await tpmConnection.query(
      "DELETE FROM tb_machine_supplier WHERE uuid_machine_supplier = ?",
      [uuid]
    );
    res.json({ success: true, message: "Xóa nhà cung cấp thành công" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/machine-rfids — Danh sách thẻ RFID + thống kê active / máy / vị trí
app.get("/api/admin/machine-rfids", async (req, res) => {
  try {
    const [statsRows] = await tpmConnection.query(
      `SELECT
        COUNT(*) AS total,
        SUM(
          CASE
            WHEN r.active = 1 AND (
              NOT EXISTS (
                SELECT 1 FROM tb_machine m
                WHERE m.RFID_machine = r.RFID_machine
              )
              OR EXISTS (
                SELECT 1 FROM tb_machine m
                WHERE m.RFID_machine = r.RFID_machine
                  AND m.current_status NOT IN ('temporary', 'liquidation')
                  AND (
                    m.is_borrowed_or_rented_or_borrowed_out IS NULL
                    OR m.is_borrowed_or_rented_or_borrowed_out NOT IN (
                      'borrowed_return',
                      'rented_return'
                    )
                  )
              )
            )
            THEN 1
            ELSE 0
          END
        ) AS active_count,
        SUM(
          CASE
            WHEN r.active = 0
              OR (
                r.active = 1
                AND EXISTS (
                  SELECT 1 FROM tb_machine m
                  WHERE m.RFID_machine = r.RFID_machine
                )
                AND NOT EXISTS (
                  SELECT 1 FROM tb_machine m
                  WHERE m.RFID_machine = r.RFID_machine
                    AND m.current_status NOT IN ('temporary', 'liquidation')
                    AND (
                      m.is_borrowed_or_rented_or_borrowed_out IS NULL
                      OR m.is_borrowed_or_rented_or_borrowed_out NOT IN (
                        'borrowed_return',
                        'rented_return'
                      )
                    )
                )
              )
            THEN 1
            ELSE 0
          END
        ) AS inactive_count
       FROM tb_machine_rfid r`
    );
    const stats = statsRows[0] || {
      total: 0,
      active_count: 0,
      inactive_count: 0,
    };

    const [items] = await tpmConnection.query(
      `SELECT
        r.id_machine_rfid,
        r.uuid_machine_rfid,
        r.RFID_machine,
        r.active,
        r.created_at,
        CASE
          WHEN r.active = 1 AND (
            NOT EXISTS (
              SELECT 1 FROM tb_machine m0
              WHERE m0.RFID_machine = r.RFID_machine
            )
            OR EXISTS (
              SELECT 1 FROM tb_machine m0
              WHERE m0.RFID_machine = r.RFID_machine
                AND m0.current_status NOT IN ('temporary', 'liquidation')
                AND (
                  m0.is_borrowed_or_rented_or_borrowed_out IS NULL
                  OR m0.is_borrowed_or_rented_or_borrowed_out NOT IN (
                    'borrowed_return',
                    'rented_return'
                  )
                )
            )
          )
          THEN 1
          ELSE 0
        END AS counts_as_active_usage,
        m.id_machine,
        m.uuid_machine,
        m.code_machine,
        m.serial_machine,
        m.type_machine,
        tl.uuid_location,
        tl.name_location,
        td.name_department
       FROM tb_machine_rfid r
       LEFT JOIN tb_machine m
         ON m.RFID_machine = r.RFID_machine
         AND r.active = 1
         AND m.current_status NOT IN ('temporary', 'liquidation')
         AND (
           m.is_borrowed_or_rented_or_borrowed_out IS NULL
           OR m.is_borrowed_or_rented_or_borrowed_out NOT IN (
             'borrowed_return',
             'rented_return'
           )
         )
       LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
       LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
       LEFT JOIN tb_department td ON td.id_department = tl.id_department
       ORDER BY r.active DESC, r.RFID_machine ASC`
    );

    const data = items.map((row) => ({
      id_machine_rfid: row.id_machine_rfid,
      uuid_machine_rfid: row.uuid_machine_rfid,
      RFID_machine: row.RFID_machine,
      active: row.active,
      counts_as_active_usage: Number(row.counts_as_active_usage) === 1,
      created_at: row.created_at,
      machine:
        row.id_machine != null
          ? {
              id_machine: row.id_machine,
              uuid_machine: row.uuid_machine,
              code_machine: row.code_machine,
              serial_machine: row.serial_machine,
              type_machine: row.type_machine,
            }
          : null,
      location:
        row.uuid_location != null
          ? {
              uuid_location: row.uuid_location,
              name_location: row.name_location,
              name_department: row.name_department,
            }
          : null,
    }));

    res.json({
      success: true,
      data: {
        stats: {
          total: Number(stats.total) || 0,
          active: Number(stats.active_count) || 0,
          inactive: Number(stats.inactive_count) || 0,
        },
        items: data,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/machine-rfids/:uuid/history — Lịch sử gán thẻ (tb_machine_rfid_history)
app.get("/api/admin/machine-rfids/:uuid/history", async (req, res) => {
  try {
    const { uuid } = req.params;
    const [rfidRows] = await tpmConnection.query(
      "SELECT RFID_machine FROM tb_machine_rfid WHERE uuid_machine_rfid = ? LIMIT 1",
      [uuid]
    );
    if (!rfidRows.length) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy mã RFID" });
    }
    const rfid = rfidRows[0].RFID_machine;

    const [history] = await tpmConnection.query(
      `SELECT
        h.id_machine_rfid_history,
        h.uuid_machine_rfid_history,
        h.id_machine,
        h.RFID_machine,
        h.created_at,
        m.uuid_machine,
        m.code_machine,
        m.serial_machine,
        m.type_machine
       FROM tb_machine_rfid_history h
       LEFT JOIN tb_machine m ON m.id_machine = h.id_machine
       WHERE TRIM(COALESCE(h.RFID_machine, '')) = TRIM(COALESCE(?, ''))
       ORDER BY h.created_at DESC`,
      [rfid]
    );

    res.json({
      success: true,
      data: {
        RFID_machine: rfid,
        history,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/maintenance-contents — Danh sách nội dung bảo dưỡng
app.get("/api/admin/maintenance-contents", async (req, res) => {
  try {
    const [rows] = await tpmConnection.query(
      `SELECT id_maintenance_content, uuid_maintenance_content, name_maintenance_content
       FROM tb_maintenance_content
       ORDER BY id_maintenance_content`
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/maintenance-contents — Thêm nội dung bảo dưỡng mới
app.post("/api/admin/maintenance-contents", async (req, res) => {
  try {
    const { name_maintenance_content } = req.body;
    if (!name_maintenance_content || !name_maintenance_content.trim()) {
      return res.status(400).json({
        success: false,
        message: "Tên nội dung bảo dưỡng không được để trống",
      });
    }
    const name = name_maintenance_content.trim();
    const [result] = await tpmConnection.query(
      `INSERT INTO tb_maintenance_content (name_maintenance_content) VALUES (?)`,
      [name]
    );
    res.json({
      success: true,
      message: "Thêm nội dung bảo dưỡng thành công",
      data: { name_maintenance_content: name },
    });
  } catch (error) {
    console.error("Error adding maintenance content:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/maintenance-contents/:id — Chỉnh sửa tên nội dung bảo dưỡng
app.put("/api/admin/maintenance-contents/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { name_maintenance_content } = req.body;
    if (!name_maintenance_content || !name_maintenance_content.trim()) {
      return res.status(400).json({
        success: false,
        message: "Tên nội dung bảo dưỡng không được để trống",
      });
    }
    const name = name_maintenance_content.trim();
    const [result] = await tpmConnection.query(
      `UPDATE tb_maintenance_content SET name_maintenance_content = ? WHERE id_maintenance_content = ?`,
      [name, id]
    );
    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy nội dung bảo dưỡng" });
    }
    res.json({
      success: true,
      message: "Cập nhật thành công",
      data: {
        id_maintenance_content: parseInt(id),
        name_maintenance_content: name,
      },
    });
  } catch (error) {
    console.error("Error updating maintenance content:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/maintenance-contents/:id — Xoá nội dung bảo dưỡng
app.delete("/api/admin/maintenance-contents/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const [result] = await tpmConnection.query(
      `DELETE FROM tb_maintenance_content WHERE id_maintenance_content = ?`,
      [id]
    );
    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy nội dung bảo dưỡng" });
    }
    res.json({ success: true, message: "Xoá nội dung bảo dưỡng thành công" });
  } catch (error) {
    console.error("Error deleting maintenance content:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/maintenance-schedule — Lịch bảo dưỡng định kỳ
app.get("/api/admin/maintenance-schedule", async (req, res) => {
  try {
    const [rows] = await tpmConnection.query(
      `SELECT id_machine_type, id_machine_attribute,
              january, february, march, april, may, june,
              july, august, september, october, november, december
       FROM tb_maintenance_schedule`
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/maintenance-schedule — Lưu lịch bảo dưỡng cho 1 loại máy
app.post("/api/admin/maintenance-schedule", async (req, res) => {
  try {
    const { id_machine_type, id_machine_attribute, months } = req.body;
    const userId = req.user.id;

    if (!id_machine_type) {
      return res
        .status(400)
        .json({ success: false, message: "Thiếu id_machine_type" });
    }

    const attrValue = id_machine_attribute ?? null;
    const m = months || {};
    const MONTH_COLS = [
      "january",
      "february",
      "march",
      "april",
      "may",
      "june",
      "july",
      "august",
      "september",
      "october",
      "november",
      "december",
    ];
    const monthValues = MONTH_COLS.map((c) => (m[c] ? 1 : 0));

    const [existing] = await tpmConnection.query(
      `SELECT id_machine_type FROM tb_maintenance_schedule
       WHERE id_machine_type = ? AND id_machine_attribute <=> ?`,
      [id_machine_type, attrValue]
    );

    if (existing.length > 0) {
      const setClause = MONTH_COLS.map((c) => `${c} = ?`).join(", ");
      await tpmConnection.query(
        `UPDATE tb_maintenance_schedule
         SET ${setClause}, updated_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id_machine_type = ? AND id_machine_attribute <=> ?`,
        [...monthValues, userId, id_machine_type, attrValue]
      );
    } else {
      const colNames = MONTH_COLS.join(", ");
      const placeholders = MONTH_COLS.map(() => "?").join(", ");
      await tpmConnection.query(
        `INSERT INTO tb_maintenance_schedule
           (id_machine_type, id_machine_attribute, ${colNames}, created_by, updated_by)
         VALUES (?, ?, ${placeholders}, ?, ?)`,
        [id_machine_type, attrValue, ...monthValues, userId, userId]
      );
    }

    // Xóa các bản ghi lịch bảo dưỡng pending cho các tháng bị bỏ chọn của loại máy này
    const disabledMonthNumbers = MONTH_COLS.map((col, idx) =>
      m[col] ? null : idx + 1
    ).filter(Boolean);

    if (disabledMonthNumbers.length > 0) {
      await tpmConnection.query(
        `DELETE msd FROM tb_maintenance_schedule_detail msd
         JOIN tb_machine m ON m.id_machine = msd.id_machine
         JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
         LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
         WHERE msd.status = 'pending'
           AND msd.month IN (?)
           AND mt.id_machine_type = ?
           AND ma.id_machine_attribute <=> ?`,
        [disabledMonthNumbers, id_machine_type, attrValue]
      );
    }

    await cleanupObsoleteMaintenanceScheduleDetails();

    res.json({ success: true, message: "Lưu lịch bảo dưỡng thành công" });
  } catch (error) {
    console.error("Error saving maintenance schedule:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/machine-types-for-matrix — Loại máy + thuộc tính cho ma trận bảo dưỡng
app.get("/api/admin/machine-types-for-matrix", async (req, res) => {
  try {
    const [rows] = await tpmConnection.query(`
      SELECT
        mt.id_machine_type,
        NULL AS id_machine_attribute,
        mt.name_machine_type AS machine_name,
        (
          SELECT COUNT(*) FROM tb_machine m
          WHERE m.type_machine = mt.name_machine_type
            AND (m.type_machine IS NOT NULL AND m.type_machine != '')
            AND m.current_status NOT IN ('liquidation', 'temporary')
            AND (
              m.is_borrowed_or_rented_or_borrowed_out IS NULL
              OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return')
            )
            AND (m.attribute_machine IS NULL OR m.attribute_machine = '')
        ) AS machine_count
      FROM tb_machine_type mt
      UNION ALL
      SELECT
        mt.id_machine_type,
        ma.id_machine_attribute,
        CONCAT(mt.name_machine_type, ' ', ma.name_machine_attribute) AS machine_name,
        (
          SELECT COUNT(*) FROM tb_machine m
          WHERE m.type_machine = mt.name_machine_type
            AND m.attribute_machine = ma.name_machine_attribute
            AND m.current_status NOT IN ('liquidation', 'temporary')
            AND (
              m.is_borrowed_or_rented_or_borrowed_out IS NULL
              OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return')
            )
        ) AS machine_count
      FROM tb_machine_type mt
      JOIN tb_machine_type_attribute mta
        ON mt.id_machine_type = mta.id_machine_type
      JOIN tb_machine_attribute ma
        ON mta.id_machine_attribute = ma.id_machine_attribute
      ORDER BY id_machine_type, machine_name
    `);
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/admin/maintenance-matrix — Ma trận cấu hình bảo dưỡng
app.get("/api/admin/maintenance-matrix", async (req, res) => {
  try {
    const [rows] = await tpmConnection.query(
      `SELECT id_machine_type, id_machine_attribute, maintenance_content
       FROM tb_maintenance_content_machine_type_attribute`
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/maintenance-matrix — Lưu cấu hình 1 cột trong ma trận bảo dưỡng
app.post("/api/admin/maintenance-matrix", async (req, res) => {
  try {
    const { id_machine_type, id_machine_attribute, maintenance_content } =
      req.body;

    // Lấy userId từ token (đã được gán bởi middleware authenticateToken)
    const userId = req.user.id;

    if (!id_machine_type) {
      return res
        .status(400)
        .json({ success: false, message: "Thiếu id_machine_type" });
    }

    const attrValue = id_machine_attribute ?? null;
    const contentJson = JSON.stringify(maintenance_content || {});

    // Kiểm tra xem bản ghi đã tồn tại chưa (sử dụng NULL-safe equals <=>)
    const [existing] = await tpmConnection.query(
      `SELECT id_machine_type FROM tb_maintenance_content_machine_type_attribute
       WHERE id_machine_type = ? AND id_machine_attribute <=> ?`,
      [id_machine_type, attrValue]
    );

    if (existing.length > 0) {
      // Cập nhật: Chỉ cập nhật nội dung và người cập nhật (updated_by)
      await tpmConnection.query(
        `UPDATE tb_maintenance_content_machine_type_attribute
         SET maintenance_content = ?, 
             updated_by = ?, 
             updated_at = CURRENT_TIMESTAMP
         WHERE id_machine_type = ? AND id_machine_attribute <=> ?`,
        [contentJson, userId, id_machine_type, attrValue]
      );
    } else {
      // Thêm mới: Lưu cả người tạo (created_by) và người cập nhật (updated_by)
      await tpmConnection.query(
        `INSERT INTO tb_maintenance_content_machine_type_attribute
           (id_machine_type, id_machine_attribute, maintenance_content, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?)`,
        [id_machine_type, attrValue, contentJson, userId, userId]
      );
    }

    const hasAnyContent = Object.values(maintenance_content || {}).some(
      (v) => v === 1 || v === "1" || v === true
    );

    if (!hasAnyContent) {
      // Nếu bỏ chọn toàn bộ nội dung bảo dưỡng, xóa các bản ghi pending của loại máy này
      await tpmConnection.query(
        `DELETE msd FROM tb_maintenance_schedule_detail msd
         JOIN tb_machine m ON m.id_machine = msd.id_machine
         JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
         LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
         WHERE msd.status = 'pending'
           AND mt.id_machine_type = ?
           AND ma.id_machine_attribute <=> ?`,
        [id_machine_type, attrValue]
      );
    } else {
      // Nếu có nội dung được chọn, cập nhật lại checklist cho các bản ghi pending hiện có
      const activeItems = Object.entries(maintenance_content)
        .filter(([, val]) => val === 1 || val === "1" || val === true)
        .map(([name]) => ({
          name,
          is_check: 0,
          checked_by: null,
          checked_at: null,
        }));
      const newContentDetailJson = JSON.stringify(activeItems);

      await tpmConnection.query(
        `UPDATE tb_maintenance_schedule_detail msd
         JOIN tb_machine m ON m.id_machine = msd.id_machine
         JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
         LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
         SET msd.maintenance_content_detail = ?
         WHERE msd.status = 'pending'
           AND mt.id_machine_type = ?
           AND ma.id_machine_attribute <=> ?`,
        [newContentDetailJson, id_machine_type, attrValue]
      );
    }

    await cleanupObsoleteMaintenanceScheduleDetails();

    res.json({ success: true, message: "Lưu cấu hình thành công" });
  } catch (error) {
    console.error("Error saving maintenance matrix:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// MARK: FASTWORK

// Helper: Map loại phiếu sang tên proposal
const getProposalName = (type, specificType, date) => {
  const mapping = {
    purchased: "Phiếu nhập máy móc thiết bị móc mới",
    maintenance_return: "Phiếu nhập máy móc thiết bị sau bảo trì",
    rented: "Phiếu nhập thuê máy móc thiết bị",
    borrowed: "Phiếu nhập mượn máy móc thiết bị",
    borrowed_out_return: "Phiếu nhập trả máy móc thiết bị (máy cho mượn)",
    liquidation: "Phiếu xuất thanh lý máy móc thiết bị",
    maintenance: "Phiếu xuất bảo trì máy móc thiết bị",
    borrowed_out: "Phiếu xuất cho mượn máy móc thiết bị",
    rented_return: "Phiếu xuất trả máy móc thiết bị (máy thuê)",
    borrowed_return: "Phiếu xuất trả máy móc thiết bị (máy mượn)",
    internal: "Phiếu điều chuyển máy móc thiết bị",
  };

  // Tạo chuỗi ngày định dạng Việt Nam
  const dateStr = date
    ? ` ngày ${new Date(date).toLocaleDateString("vi-VN")}`
    : "";

  // Với phiếu internal: type = "internal", specificType thường là null
  // Với phiếu import/export: type = "import"/"export", specificType = "purchased"/"maintenance"...
  const key = type === "internal" ? "internal" : specificType;
  const baseName = mapping[key] || "Phiếu khác";

  return `${baseName}${dateStr}`;
};

async function enrichApprovalFlowWithNames(flowJson) {
  if (!flowJson) return [];

  let flow = [];
  try {
    // Nếu là string JSON thì parse, nếu là object rồi thì dùng luôn
    flow = typeof flowJson === "string" ? JSON.parse(flowJson) : flowJson;
  } catch (e) {
    console.error("Error parsing approval flow JSON", e);
    return [];
  }

  if (!Array.isArray(flow) || flow.length === 0) return [];

  // Lấy danh sách ma_nv
  const maNvs = flow.map((step) => step.ma_nv).filter(Boolean);
  if (maNvs.length === 0) return flow;

  try {
    // Query bảng sync_nhan_vien để lấy tên
    const [users] = await dataHiTimesheetConnection.query(
      `SELECT ma_nv, ten_nv FROM sync_nhan_vien WHERE ma_nv IN (?)`,
      [maNvs]
    );

    // Tạo map để tra cứu nhanh: '10107' => 'Nguyễn Văn A'
    const userMap = {};
    users.forEach((u) => {
      userMap[u.ma_nv] = u.ten_nv;
    });

    // Gán tên vào flow
    const enrichedFlow = flow.map((step) => ({
      ...step,
      ten_nv: userMap[step.ma_nv],
    }));

    return enrichedFlow;
  } catch (err) {
    console.error("Error fetching employee names for flow:", err);
    // Nếu lỗi query tên, trả về flow gốc (chỉ có mã)
    return flow;
  }
}

// POST /api/test-proposals/create - Create ticket AND send to External API
app.post(
  "/api/test-proposals/create",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const {
        category, // 'import', 'export', 'internal'
        type, // Loại chi tiết (purchased, borrowed, etc.)
        date,
        note,
        quantity,
        to_location_uuid,
        machines: machinesJson,
        // Các trường cũ
        is_borrowed_or_rented_or_borrowed_out_name,
        is_borrowed_or_rented_or_borrowed_out_date,
        is_borrowed_or_rented_or_borrowed_out_return_date,
        // Các trường MỚI từ Frontend (cho phiếu Xuất)
        receiver_name, // Họ tên người nhận
        vehicle_number, // Số xe
        department_address, // Địa chỉ (bộ phận)
        target_status,
      } = req.body;

      const machines = JSON.parse(machinesJson || "[]");
      const userId = req.user.id;
      const ma_nv_login = req.user.ma_nv;

      // --- 1. LẤY THÔNG TIN CẦN THIẾT ---
      let user_phongban_id = null;
      let id_department_str = "1-14";

      // Lấy thông tin user (giữ nguyên logic cũ)
      if (userId >= 90000) {
        user_phongban_id = req.user.phongban_id;
        id_department_str = `1-${user_phongban_id}`;
      } else {
        const [userInfo] = await dataHiTimesheetConnection.query(
          `SELECT CONCAT(com.id_company, '-', pb.id) AS id_department_str, pb.id AS id_phong_ban 
           FROM sync_nhan_vien nv 
           LEFT JOIN sync_bo_phan bp ON bp.id = nv.id_bo_phan 
           LEFT JOIN sync_phong_ban pb ON pb.id = bp.id_phong_ban 
           LEFT JOIN sync_company com ON com.id_company = pb.id_company 
           WHERE nv.id = ?`,
          [userId]
        );
        user_phongban_id = userInfo[0]?.id_phong_ban;
        id_department_str = userInfo[0]?.id_department_str || "1-14";
      }

      // Kiểm tra xem người dùng có phải là bảo vệ không (phongban_id = 11)
      const isBaoVe = Number(user_phongban_id) === 11;

      // Nếu là bảo vệ và category là import, tạo phiếu draft
      if (isBaoVe && category === "import") {
        const quantityNum = Number(quantity);
        if (!Number.isFinite(quantityNum) || quantityNum <= 0) {
          await connection.rollback();
          return res.status(400).json({
            success: false,
            message: "Vui lòng nhập số lượng máy hợp lệ (lớn hơn 0).",
          });
        }

        // Xử lý file đính kèm
        let attachedFileString = null;
        if (req.files && req.files.length > 0) {
          const uploadPromises = req.files.map((file) =>
            uploadFileToDrive(file)
          );
          const fileInfos = await Promise.all(uploadPromises);
          const validFiles = fileInfos.filter((f) => f && f.link);
          attachedFileString = validFiles
            .map((f) => `${f.name}|${f.link}`)
            .join("; ");
        }

        // Format date
        let formattedDate = null;
        if (date) {
          const dateObj = new Date(date);
          formattedDate = `${dateObj.getFullYear()}-${String(
            dateObj.getMonth() + 1
          ).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;
        }

        // Tạo phiếu draft (có ngày, quantity, file - không có location, type, machines)
        const [resImport] = await connection.query(
          `INSERT INTO tb_machine_import (status, import_date, quantity, created_by, updated_by, attached_file) VALUES ('draft', ?, ?, ?, ?, ?)`,
          [
            formattedDate,
            quantityNum,
            userId,
            userId,
            attachedFileString || null,
          ]
        );

        await connection.commit();
        return res.json({
          success: true,
          message:
            "Tạo phiếu nháp thành công. Admin/Cơ điện sẽ hoàn thiện phiếu.",
          data: { id_machine_import: resImport.insertId },
        });
      }

      let dest_phongban_id = null;
      let to_location_id = null;
      let to_location_name = ""; // Khai báo biến để lưu tên vị trí
      let to_department_name = "";

      if (to_location_uuid) {
        // CẬP NHẬT QUERY ĐỂ LẤY name_location
        const [locRes] = await connection.query(
          `SELECT tl.id_location, tl.name_location, td.id_phong_ban, td.name_department
           FROM tb_location tl 
           LEFT JOIN tb_department td ON tl.id_department = td.id_department 
           WHERE tl.uuid_location = ?`,
          [to_location_uuid]
        );
        if (locRes.length > 0) {
          to_location_id = locRes[0].id_location;
          to_location_name = locRes[0].name_location; // Lấy tên vị trí
          dest_phongban_id = locRes[0].id_phong_ban;
          to_department_name = locRes[0].name_department;
        } else {
          throw new Error("Vị trí không tồn tại");
        }
      }

      // --- 2. CẤU HÌNH LUỒNG DUYỆT ĐỘNG ---
      let approvalFlowForDB = [];
      if (category === "import") {
        approvalFlowForDB = [
          {
            // ma_nv: "06264",
            ma_nv: "09802",
            step_flow: 0,
            isFinalFlow: 1,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: "Trưởng phòng Cơ điện",
            is_flow: 1,
            indexOf: 1,
          },
        ];
      } else if (category === "export") {
        approvalFlowForDB = [
          {
            ma_nv: "AĂÂEÊ",
            // ma_nv: "10107",
            step_flow: 0,
            isFinalFlow: 0,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: "Bên nhận",
            is_flow: 0,
            indexOf: 1,
          },
          {
            // ma_nv: "06264",
            ma_nv: "10107",
            step_flow: 0,
            isFinalFlow: 0,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: "Bên giao",
            is_flow: 1,
            indexOf: 2,
          },
          {
            // ma_nv: "00057",
            ma_nv: "09802",
            step_flow: 1,
            isFinalFlow: 1,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: "Kế toán trưởng",
            is_flow: 1,
            indexOf: 3,
          },
          // {
          //   ma_nv: "00007",
          //   step_flow: 2,
          //   isFinalFlow: 1,
          //   status_text: "Đang chờ duyệt",
          //   is_forward: 0,
          //   display_name: "Giám đốc",
          //   is_flow: 1,
          //   indexOf: 4,
          // },
        ];
      } else if (category === "internal") {
        if (user_phongban_id === dest_phongban_id) {
          // Mặc định là Trưởng phòng Cơ điện
          // let approverMaNv = "06264";
          let approverMaNv = "09802";
          let approverName = "Trưởng phòng Cơ điện";

          // Chuyển về số để so sánh cho chính xác
          const pId = Number(user_phongban_id);
          // Mảng các người duyệt: [{ ma_nv, display_name }, ...]
          let approvers = [];

          if (pId === 10) {
            approvers = [{ ma_nv: "00184", display_name: "Quản đốc Xưởng 1" }];
          } else if (pId === 30) {
            approvers = [{ ma_nv: "01613", display_name: "Quản đốc Xưởng 2" }];
          } else if (pId === 24) {
            approvers = [{ ma_nv: "00023", display_name: "Quản đốc Xưởng 3" }];
          } else if (pId === 31) {
            approvers = [{ ma_nv: "01589", display_name: "Quản đốc Xưởng 4" }];
          } else {
            // Mặc định
            approvers = [{ ma_nv: approverMaNv, display_name: approverName }];
          }

          // Tạo luồng duyệt từ mảng approvers
          approvalFlowForDB = approvers.map((approver) => ({
            ma_nv: approver.ma_nv,
            step_flow: 0,
            isFinalFlow: 1,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: approver.display_name,
            is_flow: 1,
            indexOf: 1,
          }));
        } else {
          // 1. Định nghĩa các ID bộ phận thuộc nhóm Cơ điện Xưởng được phép duyệt
          const VALID_MAINTENANCE_SECTION_IDS = [22, 30, 41, 50, 117];

          // 2. Query lấy nhân viên thuộc phòng ban đích VÀ thuộc các bộ phận quy định
          const [destUsers] = await dataHiTimesheetConnection.query(
            `SELECT nv.id, nv.ma_nv 
              FROM sync_nhan_vien nv 
              JOIN sync_bo_phan bp ON nv.id_bo_phan = bp.id 
              WHERE bp.id_phong_ban = ? 
              AND nv.id_bo_phan IN (?)`,
            [dest_phongban_id, VALID_MAINTENANCE_SECTION_IDS]
          );

          let validApprovers = [];
          const destUserIds = destUsers.map((u) => u.id);

          if (destUserIds.length > 0) {
            // 3. Kiểm tra xem những nhân viên này có quyền duyệt (id_permission = 2) không
            const [perms] = await connection.query(
              `SELECT DISTINCT id_nhan_vien FROM tb_user_permission WHERE id_nhan_vien IN (?) AND id_permission = 2`,
              [destUserIds]
            );

            const permittedSet = new Set(perms.map((p) => p.id_nhan_vien));

            // 4. Map thành luồng duyệt (Không cần lọc mã nhân viên hardcode nữa)
            validApprovers = destUsers
              .filter((u) => permittedSet.has(u.id))
              .map((u) => ({
                ma_nv: u.ma_nv,
                step_flow: 0,
                isFinalFlow: 0,
                status_text: "Đang chờ duyệt",
                is_forward: 0,
                display_name: "Cơ điện Xưởng",
                is_flow: 1,
                indexOf: 1,
              }));
          }
          // Kiểm tra xem đích có phải là Cơ điện không (giả sử id_phong_ban = 14)
          const isDestCoDien = Number(dest_phongban_id) === 14;

          if (validApprovers.length > 0) {
            // Có Cơ điện xưởng đích
            if (isDestCoDien) {
              // Điều chuyển tới Cơ điện → chỉ 1 người cấp cuối
              approvalFlowForDB = [
                ...validApprovers,
                {
                  // ma_nv: "06264",
                  ma_nv: "09802",
                  step_flow: 1,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Trưởng phòng Cơ điện",
                  is_flow: 1,
                  indexOf: 2,
                },
              ];
            } else {
              // Điều chuyển tới phòng ban khác → 2 người đồng cấp
              approvalFlowForDB = [
                ...validApprovers,
                {
                  // ma_nv: "06264",
                  ma_nv: "09802",
                  step_flow: 1,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Trưởng phòng Cơ điện",
                  is_flow: 1,
                  indexOf: 2,
                },
                {
                  // ma_nv: "04647",
                  ma_nv: "10107",
                  step_flow: 1,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Thủ kho Cơ điện",
                  is_flow: 1,
                  indexOf: 2,
                },
              ];
            }
          } else {
            // Không có Cơ điện xưởng đích
            if (isDestCoDien) {
              // Điều chuyển tới Cơ điện → chỉ 1 người cấp cuối
              approvalFlowForDB = [
                {
                  // ma_nv: "06264",
                  ma_nv: "09802",
                  step_flow: 0,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Trưởng phòng Cơ điện",
                  is_flow: 1,
                  indexOf: 1,
                },
              ];
            } else {
              // Điều chuyển tới phòng ban khác → 2 người đồng cấp
              approvalFlowForDB = [
                {
                  // ma_nv: "06264",
                  ma_nv: "09802",
                  step_flow: 0,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Trưởng phòng Cơ điện",
                  is_flow: 1,
                  indexOf: 1,
                },
                {
                  // ma_nv: "04647",
                  ma_nv: "10107",
                  step_flow: 0,
                  isFinalFlow: 1,
                  status_text: "Đang chờ duyệt",
                  is_forward: 0,
                  display_name: "Thủ kho Cơ điện",
                  is_flow: 1,
                  indexOf: 1,
                },
              ];
            }
          }
        }
      } else {
        approvalFlowForDB = [
          {
            // ma_nv: "06264",
            ma_nv: "09802",
            step_flow: 0,
            isFinalFlow: 1,
            status_text: "Đang chờ duyệt",
            is_forward: 0,
            display_name: "Trưởng phòng Cơ điện",
            is_flow: 1,
            indexOf: 1,
          },
        ];
      }

      const approvalFlowForExternal = approvalFlowForDB.map(
        ({ status_text, is_forward, ...rest }) => rest
      );
      const approvalFlowForLocalDB = approvalFlowForDB.filter(
        (step) => step.is_flow === 1
      );
      const approvalFlowJson = JSON.stringify(approvalFlowForLocalDB);

      // --- 3. XỬ LÝ FILE ---
      let attachedFileString = null;
      let attachedLinksForExternal = [];
      if (req.files && req.files.length > 0) {
        const uploadPromises = req.files.map((file) => uploadFileToDrive(file));
        const fileInfos = await Promise.all(uploadPromises);
        const validFiles = fileInfos.filter((f) => f && f.link);
        attachedFileString = validFiles
          .map((f) => `${f.name}|${f.link}`)
          .join("; ");
        attachedLinksForExternal = validFiles.map((f) => ({
          url: f.link,
          id: f.id,
          filename: f.name,
        }));
      }

      // --- 4. CẤU HÌNH PAYLOAD EXTERNAL & EXPANSION FIELD ---
      let targetUidProposalType = "8622ae80-4345-4efd-9a8a-62a1308d5a3f";
      let expansionField = [];
      const proposalName = getProposalName(category, type, date);
      const reasonName = (getProposalName(category, type, null) || "")
        .replace(/^Phiếu\s*/i, "")
        .trim();

      // A. Phiếu Nhập
      if (category === "import") {
        targetUidProposalType = "188b0afe-fc1d-4b19-b030-e437a846aec6";
        let fromUnit = "";
        let toUnit = "Việt Long Hưng";
        let duration = "";
        if (type === "borrowed" || type === "rented") {
          fromUnit = is_borrowed_or_rented_or_borrowed_out_name || "";
          duration = is_borrowed_or_rented_or_borrowed_out_return_date || "";
        }
        expansionField = [
          { "Từ đơn vị": fromUnit },
          { "Đến đơn vị": toUnit },
          { "Thời hạn": duration },
        ];
      }
      // B. Phiếu Xuất (SỬA ĐỔI CHÍNH Ở ĐÂY)
      else if (category === "export") {
        targetUidProposalType = "03bb46e0-c614-4746-bf94-f532ca065911";

        let reason = reasonName;
        let duration = "";
        let fromUnit = "Việt Long Hưng";
        let toUnit = "";

        // Logic xác định "Đến đơn vị"
        if (type === "borrowed_out") {
          toUnit = is_borrowed_or_rented_or_borrowed_out_name || ""; // Nếu mượn -> Tên người mượn
          duration = is_borrowed_or_rented_or_borrowed_out_return_date || "";
        } else {
          // Nếu KHÔNG phải mượn (VD: Thanh lý, Bảo trì, Trả thuê...) -> Lấy tên vị trí xuất đến
          toUnit = to_location_name || ""; // <--- SỬ DỤNG BIẾN to_location_name ĐÃ QUERY Ở PHẦN 1
        }

        expansionField = [
          { "Lý do điều động": reason },
          { "Thời hạn": duration },
          { "Từ đơn vị": fromUnit },
          { "Đến đơn vị": toUnit },
          { "Họ tên người nhận hàng": receiver_name || "" },
          { "Số xe": vehicle_number || "" },
          { "Địa chỉ (bộ phận)": department_address || "" },
          { "Xuất tại kho": "Kho cơ điện" },
        ];
      }
      // C. Phiếu Điều Chuyển
      else if (category === "internal") {
        targetUidProposalType = "8622ae80-4345-4efd-9a8a-62a1308d5a3f";
        expansionField = [];
      }

      // --- 5. LƯU VÀO DB ---
      let newTicketUuid = "";
      let ticketId = null;
      let dateFormatted = new Date(date).toISOString().split("T")[0];
      const expansionFieldJson = JSON.stringify(expansionField);

      // ... (Giữ nguyên phần INSERT vào DB cho import, export, internal) ...
      // Chú ý: Ở phần insert export, nhớ insert cột expansion_field như code trước đã làm
      if (category === "import") {
        const [resImport] = await connection.query(
          `INSERT INTO tb_machine_import (to_location_id, import_type, import_date, status, note, created_by, updated_by, attached_file, approval_flow, is_borrowed_or_rented_or_borrowed_out_name, is_borrowed_or_rented_or_borrowed_out_date, is_borrowed_or_rented_or_borrowed_out_return_date) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            to_location_id,
            type,
            dateFormatted,
            note,
            userId,
            userId,
            attachedFileString,
            approvalFlowJson,
            is_borrowed_or_rented_or_borrowed_out_name,
            is_borrowed_or_rented_or_borrowed_out_date,
            is_borrowed_or_rented_or_borrowed_out_return_date,
          ]
        );
        ticketId = resImport.insertId;
        const [uuidRes] = await connection.query(
          "SELECT uuid_machine_import FROM tb_machine_import WHERE id_machine_import = ?",
          [ticketId]
        );
        newTicketUuid = uuidRes[0].uuid_machine_import;
        for (const m of machines) {
          const [mId] = await connection.query(
            `SELECT m.id_machine, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [m.uuid_machine]
          );
          if (mId.length > 0) {
            const { id_machine, id_location } = mId[0];
            await connection.query(
              `INSERT INTO tb_machine_import_detail (id_machine_import, id_machine, note, created_by, updated_by, from_location_id, to_location_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                ticketId,
                id_machine,
                m.note,
                userId,
                userId,
                id_location,
                to_location_id,
              ]
            );
          }
        }
      } else if (category === "export") {
        const [resExport] = await connection.query(
          `INSERT INTO tb_machine_export (to_location_id, export_type, export_date, status, note, created_by, updated_by, attached_file, approval_flow, is_borrowed_or_rented_or_borrowed_out_name, is_borrowed_or_rented_or_borrowed_out_date, is_borrowed_or_rented_or_borrowed_out_return_date, expansion_field) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            to_location_id,
            type,
            dateFormatted,
            note,
            userId,
            userId,
            attachedFileString,
            approvalFlowJson,
            is_borrowed_or_rented_or_borrowed_out_name,
            is_borrowed_or_rented_or_borrowed_out_date,
            is_borrowed_or_rented_or_borrowed_out_return_date,
            expansionFieldJson,
          ]
        );
        ticketId = resExport.insertId;
        const [uuidRes] = await connection.query(
          "SELECT uuid_machine_export FROM tb_machine_export WHERE id_machine_export = ?",
          [ticketId]
        );
        newTicketUuid = uuidRes[0].uuid_machine_export;
        for (const m of machines) {
          const [mId] = await connection.query(
            `SELECT m.id_machine, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [m.uuid_machine]
          );
          if (mId.length > 0) {
            const { id_machine, id_location } = mId[0];
            await connection.query(
              `INSERT INTO tb_machine_export_detail (id_machine_export, id_machine, note, created_by, updated_by, from_location_id, to_location_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                ticketId,
                id_machine,
                m.note,
                userId,
                userId,
                id_location,
                to_location_id,
              ]
            );
          }
        }
      } else if (category === "internal") {
        // Xác định status dựa trên luồng duyệt
        // Nếu cùng phòng ban (chỉ có 1 người duyệt) -> 'pending_approval' (Chờ duyệt)
        // Nếu khác phòng ban (có nhiều người duyệt) -> 'pending_confirmation' (Chờ xác nhận)
        const transferStatus =
          user_phongban_id === dest_phongban_id
            ? "pending_approval"
            : "pending_confirmation";

        const [resTransfer] = await connection.query(
          `INSERT INTO tb_machine_internal_transfer (
             to_location_id, transfer_date, status, note, created_by, updated_by, attached_file, approval_flow, target_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            to_location_id,
            dateFormatted,
            transferStatus,
            note,
            userId,
            userId,
            attachedFileString,
            approvalFlowJson,
            target_status || null,
          ]
        );
        ticketId = resTransfer.insertId;
        const [uuidRes] = await connection.query(
          "SELECT uuid_machine_internal_transfer FROM tb_machine_internal_transfer WHERE id_machine_internal_transfer = ?",
          [ticketId]
        );
        newTicketUuid = uuidRes[0].uuid_machine_internal_transfer;
        for (const m of machines) {
          const [mId] = await connection.query(
            `SELECT m.id_machine, ml.id_location 
             FROM tb_machine m 
             LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine 
             WHERE m.uuid_machine = ?`,
            [m.uuid_machine]
          );
          if (mId.length > 0) {
            const { id_machine, id_location } = mId[0];
            await connection.query(
              `INSERT INTO tb_machine_internal_transfer_detail (id_machine_internal_transfer, id_machine, note, created_by, updated_by, from_location_id, to_location_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                ticketId,
                id_machine,
                m.note,
                userId,
                userId,
                id_location,
                to_location_id,
              ]
            );
          }
        }
      }

      // --- 6. GỬI SANG EXTERNAL API ---
      // A. Query lại đầy đủ thông tin máy từ database
      const machineUuids = machines.map((m) => m.uuid_machine);
      const [machineDetails] = await connection.query(
        `SELECT 
          uuid_machine,
          type_machine,
          attribute_machine,
          model_machine,
          serial_machine
        FROM tb_machine 
        WHERE uuid_machine IN (?)`,
        [machineUuids]
      );

      // Tạo map để tra cứu nhanh
      const machineMap = {};
      machineDetails.forEach((m) => {
        machineMap[m.uuid_machine] = m;
      });

      // B. Nhóm các máy theo Type + Attribute + Model
      const groupedMachines = {};

      machines.forEach((m) => {
        // Lấy thông tin đầy đủ từ database
        const machineInfo = machineMap[m.uuid_machine];
        if (!machineInfo) return; // Bỏ qua nếu không tìm thấy

        const typeMachine = machineInfo.type_machine || "";
        const attributeMachine = machineInfo.attribute_machine || "";
        const modelMachine = machineInfo.model_machine || "";
        const serialMachine = machineInfo.serial_machine || "";

        const key = `${typeMachine}|${attributeMachine}|${modelMachine}`;

        if (!groupedMachines[key]) {
          // Tạo tên thiết bị kèm attribute nếu có
          let deviceName = typeMachine;
          if (attributeMachine) {
            deviceName = `${deviceName} ${attributeMachine}`;
          }

          groupedMachines[key] = {
            name: deviceName.trim() || "",
            model: modelMachine,
            unit: "Máy",
            count: 0,
            serials: [],
            notes: [],
          };
        }

        groupedMachines[key].count += 1;
        if (serialMachine) {
          groupedMachines[key].serials.push(serialMachine);
        }
        if (m.note) {
          groupedMachines[key].notes.push(m.note);
        }
      });

      // B. Tạo rows từ dữ liệu đã nhóm
      const tableRows = Object.values(groupedMachines).map((group, index) => {
        const serialsString = group.serials.join(", ");
        const notesString = [...new Set(group.notes)].join("; "); // Gộp note và bỏ trùng lặp

        return [
          index + 1, // STT
          group.name, // Tên thiết bị
          group.model, // Model
          serialsString, // Serial
          group.unit, // ĐVT
          group.count, // Số lượng yêu cầu
          group.count, // Số lượng thực xuất
          notesString, // Ghi chú
        ];
      });

      // C. Thêm dòng Tổng
      const totalMachines = machines.length;
      tableRows.push([
        "",
        "Tổng",
        "",
        "",
        "Máy",
        totalMachines,
        totalMachines,
        "",
      ]);

      let idGroupNotification = null;
      if (category === "internal") {
        // Mapping phòng ban ID sang danh sách người nhận thông báo
        const phongbanMapping = {
          10: ["00024", "00184"], // Xưởng 1
          30: ["00024", "01613"], // Xưởng 2
          24: ["00024", "00023"], // Xưởng 3
          31: ["02722", "01589"], // Xưởng 4
          42: ["00253"], // Kho thành phẩm
          3202: ["90200"], // Kho nguyên phụ liệu
          57: ["90200"], // Xưởng cắt
        };

        const userPhongbanNum = Number(user_phongban_id);
        const destPhongbanNum = Number(dest_phongban_id);

        // Kiểm tra xem user có thuộc các phòng ban đã mapping không
        const isUserInMapping = phongbanMapping.hasOwnProperty(userPhongbanNum);

        if (isUserInMapping) {
          // User thuộc phòng ban đã mapping → Thông báo cho cả nguồn và đích
          const sourceNotifications = phongbanMapping[userPhongbanNum] || [];
          const destNotifications = phongbanMapping[destPhongbanNum] || [];

          // Gộp và loại bỏ trùng lặp
          const combinedNotifications = [
            ...new Set([...sourceNotifications, ...destNotifications]),
          ];

          if (combinedNotifications.length > 0) {
            idGroupNotification = combinedNotifications;
          }
        } else {
          // User KHÔNG thuộc các phòng ban đã mapping (VD: Cơ điện) → Dò theo nguồn gốc máy
          if (machines.length > 0) {
            const machineUuidsForLocation = machines.map((m) => m.uuid_machine);

            // Query vị trí hiện tại của các máy
            const [machineLocations] = await connection.query(
              `SELECT DISTINCT td.id_phong_ban
               FROM tb_machine m
               LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
               LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
               LEFT JOIN tb_department td ON td.id_department = tl.id_department
               WHERE m.uuid_machine IN (?)`,
              [machineUuidsForLocation]
            );

            // Lấy danh sách phòng ban nguồn (nơi máy đang ở)
            const sourcePhongbanIds = machineLocations
              .map((loc) => Number(loc.id_phong_ban))
              .filter((id) => !isNaN(id));

            // Lấy thông báo cho các phòng ban nguồn và đích
            let allNotifications = [];
            sourcePhongbanIds.forEach((pbId) => {
              if (phongbanMapping[pbId]) {
                allNotifications.push(...phongbanMapping[pbId]);
              }
            });

            // Thêm thông báo cho phòng ban đích
            if (phongbanMapping[destPhongbanNum]) {
              allNotifications.push(...phongbanMapping[destPhongbanNum]);
            }

            // Loại bỏ trùng lặp
            const uniqueNotifications = [...new Set(allNotifications)];
            if (uniqueNotifications.length > 0) {
              idGroupNotification = uniqueNotifications;
            }
          }
        }
      }

      const externalPayload = {
        uid_proposal_type: targetUidProposalType,
        ma_nv: ma_nv_login,
        name_proposal_reality: proposalName,
        id_department: id_department_str,
        uid_reference_success:
          // "https://sveffmachine.vietlonghung.com.vn/api/tpm/api/test-proposals/callback",
          "http://192.168.1.149:8081/api/test-proposals/callback",
        id_reference_outside: newTicketUuid,
        group_people_flow: approvalFlowForExternal,
        attacted_file:
          attachedLinksForExternal.length > 0 ? attachedLinksForExternal : null,
        table: {
          columns: [
            "STT",
            "Tên thiết bị",
            "Số hiệu/Model",
            "Số máy/Serial",
            "ĐVT",
            "SL Yêu cầu",
            "SL Thực xuất",
            "Ghi chú",
          ],
          columnWidths: [2.0, 3.0, 4.0, 4.0, 2.0, 2.0, 2.0, 5.0],
          rows: tableRows,
        },
        ...(expansionField.length > 0 && { expansion_field: expansionField }),
        ...(idGroupNotification && {
          id_group_people_notification_outside: idGroupNotification,
        }),
      };

      try {
        console.log(
          "Sending to External API:",
          JSON.stringify(externalPayload, null, 2)
        );
        const externalResponse = await axios.post(
          // "https://servertienich.vietlonghung.com.vn/api/fw/create-proposal-reality-outdoor",
          "http://192.168.1.80:16002/api/fw/create-proposal-reality-outdoor",
          externalPayload
        );
        console.log("External API Response:", externalResponse.data);
      } catch (extError) {
        console.error("Error calling External API:", extError.message);
        if (extError.response?.data?.message) {
          console.error(
            "Error calling External API detail:",
            extError.response.data.message
          );
        }

        // Nếu gọi Fastwork lỗi thì rollback, KHÔNG tạo phiếu trong hệ thống TPM
        await connection.rollback();
        return res.status(500).json({
          success: false,
          message:
            "Lỗi khi gửi phiếu sang hệ thống Fastwork, phiếu chưa được tạo, vui lòng tạo lại.",
          error: extError.message,
        });
      }

      await connection.commit();
      return res.json({
        success: true,
        message: "Tạo phiếu thử nghiệm và gửi duyệt thành công",
        data: { local_uuid: newTicketUuid },
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error creating test proposal:", error);
      res.status(500).json({
        success: false,
        message: "Lỗi khi tạo phiếu",
        error: error.message,
      });
    } finally {
      connection.release();
    }
  }
);

// POST /api/test-proposals/callback - Callback từ hệ thống duyệt
app.post("/api/test-proposals/callback", async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    console.log("\n>>> NHAN DU LIEU CUA CHI HAI <<<");
    console.log("Body Data:", JSON.stringify(req.body, null, 2));
    const { id_refer, status: externalStatus, arrayApprovalFlow } = req.body;

    if (!id_refer) {
      return res
        .status(400)
        .json({ success: false, message: "Missing id_refer" });
    }

    await connection.beginTransaction();

    // 1. Xác định phiếu và LẤY LUỒNG DUYỆT CŨ
    let table = "";
    let idCol = "";
    let ticketId = null;
    let ticketType = "";
    let ticketInfo = null;
    let currentFlowJson = null;

    // Kiểm tra Import
    const [importCheck] = await connection.query(
      "SELECT id_machine_import, approval_flow, created_by, status, import_type, to_location_id, is_borrowed_or_rented_or_borrowed_out_name, is_borrowed_or_rented_or_borrowed_out_date, is_borrowed_or_rented_or_borrowed_out_return_date FROM tb_machine_import WHERE uuid_machine_import = ?",
      [id_refer]
    );
    if (importCheck.length > 0) {
      table = "tb_machine_import";
      idCol = "id_machine_import";
      ticketId = importCheck[0].id_machine_import;
      ticketType = "import";
      ticketInfo = importCheck[0];
      currentFlowJson = importCheck[0].approval_flow;
    } else {
      // Kiểm tra Export
      const [exportCheck] = await connection.query(
        "SELECT id_machine_export, approval_flow, created_by, status, export_type, to_location_id, is_borrowed_or_rented_or_borrowed_out_name, is_borrowed_or_rented_or_borrowed_out_date, is_borrowed_or_rented_or_borrowed_out_return_date FROM tb_machine_export WHERE uuid_machine_export = ?",
        [id_refer]
      );
      if (exportCheck.length > 0) {
        table = "tb_machine_export";
        idCol = "id_machine_export";
        ticketId = exportCheck[0].id_machine_export;
        ticketType = "export";
        ticketInfo = exportCheck[0];
        currentFlowJson = exportCheck[0].approval_flow;
      } else {
        // Kiểm tra Internal
        const [internalCheck] = await connection.query(
          "SELECT id_machine_internal_transfer, approval_flow, created_by, status, to_location_id, target_status FROM tb_machine_internal_transfer WHERE uuid_machine_internal_transfer = ?",
          [id_refer]
        );
        if (internalCheck.length > 0) {
          table = "tb_machine_internal_transfer";
          idCol = "id_machine_internal_transfer";
          ticketId = internalCheck[0].id_machine_internal_transfer;
          ticketType = "internal";
          ticketInfo = internalCheck[0];
          currentFlowJson = internalCheck[0].approval_flow;
        }
      }
    }

    // Kiểm tra Inventory Check
    if (!table) {
      const [invCheck] = await connection.query(
        "SELECT id_inventory_check, approval_flow, created_by, status FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [id_refer]
      );
      if (invCheck.length > 0) {
        table = "tb_inventory_check";
        idCol = "id_inventory_check";
        ticketId = invCheck[0].id_inventory_check;
        ticketType = "inventory";
        ticketInfo = invCheck[0];
        currentFlowJson = invCheck[0].approval_flow;
      }
    }

    if (!table) {
      await connection.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Ticket not found" });
    }

    // Guard: chỉ xử lý phiếu đang ở trạng thái chờ duyệt
    const ALLOWED_STATUSES = [
      "pending",
      "pending_approval",
      "pending_confirmation",
    ];
    if (!ALLOWED_STATUSES.includes(ticketInfo.status)) {
      await connection.rollback();
      console.warn(
        `[Callback] Bỏ qua phiếu ${id_refer} vì trạng thái hiện tại là '${ticketInfo.status}' (không nằm trong danh sách cho phép).`
      );
      return res.status(200).json({
        success: false,
        message: `Phiếu đã ở trạng thái '${ticketInfo.status}', không thể cập nhật.`,
      });
    }

    // 2. Xử lý Luồng Duyệt Mới
    let newFlowToSave = [];

    if (arrayApprovalFlow && Array.isArray(arrayApprovalFlow)) {
      // a. Lấy Map luồng cũ để KẾ THỪA thuộc tính is_forward [THAY ĐỔI QUAN TRỌNG]
      let oldFlowMap = new Map(); // Map<ma_nv, stepObject>
      try {
        const oldFlow =
          typeof currentFlowJson === "string"
            ? JSON.parse(currentFlowJson)
            : currentFlowJson;
        if (Array.isArray(oldFlow)) {
          oldFlow.forEach((step) => {
            // Lưu lại thông tin step cũ vào Map với key là ma_nv
            oldFlowMap.set(step.ma_nv, step);
          });
        }
      } catch (e) {
        console.error("Error parsing old flow:", e);
      }

      // b. Tìm các bước đã hoàn tất
      const stepsApproved = new Set();
      arrayApprovalFlow.forEach((item) => {
        if (item.is_approval_flow === 1) {
          stepsApproved.add(item.step_flow);
        }
      });

      // c. Map dữ liệu mới
      newFlowToSave = arrayApprovalFlow.map((item) => {
        let statusText = item.status_text || "Đang chờ duyệt";
        let isForward = 0;

        // LOGIC 1: Xác định is_forward (KẾ THỪA hoặc TẠO MỚI) [THAY ĐỔI QUAN TRỌNG]
        if (oldFlowMap.has(item.ma_nv)) {
          // Nếu người này ĐÃ CÓ trong DB, giữ nguyên giá trị is_forward cũ của họ
          // (Để tránh việc họ duyệt xong bị mất chip Chuyển tiếp)
          const oldStep = oldFlowMap.get(item.ma_nv);
          isForward = oldStep.is_forward || 0;
        } else {
          // Nếu người này CHƯA CÓ trong DB => Là người mới được thêm vào => is_forward = 1
          isForward = 1;
        }

        // LOGIC 2: Đánh dấu Đồng cấp đã duyệt
        if (stepsApproved.has(item.step_flow) && item.is_approval_flow !== 1) {
          statusText = "Đồng cấp đã duyệt";
        }

        return {
          ma_nv: item.ma_nv,
          ten_nv: item.ten_nv,
          step_flow: item.step_flow,
          isFinalFlow: item.isFinalFlow,
          status_text: statusText,
          is_forward: isForward,
        };
      });
    }

    // 3. Map trạng thái chung
    let internalStatus = "pending";
    const statusLower = externalStatus ? externalStatus.toLowerCase() : "";

    if (
      statusLower.includes("đã duyệt") ||
      statusLower.includes("hoàn thành") ||
      statusLower.includes("completed")
    ) {
      internalStatus = "completed";
    } else if (
      statusLower.includes("hủy") ||
      statusLower.includes("từ chối") ||
      statusLower.includes("cancelled")
    ) {
      internalStatus = "cancelled";
    } else {
      internalStatus =
        table === "tb_machine_internal_transfer"
          ? "pending_approval"
          : "pending";
    }

    // 4. Cập nhật Database
    await connection.query(
      `UPDATE ${table} SET approval_flow = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE ${idCol} = ?`,
      [JSON.stringify(newFlowToSave), internalStatus, ticketId]
    );

    // 5. Logic hoàn thành phiếu
    if (internalStatus === "completed") {
      if (ticketType === "inventory") {
        // Xử lý cập nhật vị trí cho các máy bị lệch trong phiếu kiểm kê
        const [details] = await connection.query(
          "SELECT scanned_result FROM tb_inventory_check_detail WHERE id_inventory_check = ?",
          [ticketId]
        );

        const updaterId = ticketInfo.created_by || 99999;

        for (const det of details) {
          if (!det.scanned_result) continue;

          let locationsArr = [];
          try {
            const parsed =
              typeof det.scanned_result === "string"
                ? JSON.parse(det.scanned_result)
                : det.scanned_result;

            if (Array.isArray(parsed)) {
              locationsArr = parsed;
            } else if (
              parsed &&
              parsed.locations &&
              Array.isArray(parsed.locations)
            ) {
              locationsArr = parsed.locations;
            } else {
              locationsArr = [];
            }
          } catch (e) {
            locationsArr = [];
          }

          if (Array.isArray(locationsArr)) {
            for (const loc of locationsArr) {
              // Get correct location ID from location_uuid
              const [correctLocationIdResult] = await connection.query(
                "SELECT id_location FROM tb_location WHERE uuid_location = ?",
                [loc.location_uuid]
              );

              if (correctLocationIdResult.length === 0) continue;
              const correctLocationId = correctLocationIdResult[0].id_location;

              if (loc.scanned_machine && Array.isArray(loc.scanned_machine)) {
                for (const m of loc.scanned_machine) {
                  // Chỉ cập nhật máy SAI VỊ TRÍ (mislocation = "1"),
                  // bỏ qua máy NOT_FOUND và máy chưa xác định (không có trong scanned_result)
                  const mUuid = m.uuid || m.uuid_machine;
                  if (
                    m.mislocation === "1" &&
                    mUuid &&
                    !String(mUuid).startsWith("NOT_FOUND")
                  ) {
                    const [mIdRes] = await connection.query(
                      "SELECT id_machine FROM tb_machine WHERE uuid_machine = ?",
                      [mUuid]
                    );
                    if (mIdRes.length > 0) {
                      const idMachine = mIdRes[0].id_machine;

                      // Guard: nếu máy hiện tại đang nằm ở department = 10
                      // hoặc trạng thái máy là temporary thì bỏ qua việc cập nhật theo phiếu kiểm kê.
                      const [currentLocInfo] = await connection.query(
                        `SELECT tl.id_department, tl.name_location, m.current_status
                          FROM tb_machine m
                          LEFT JOIN tb_machine_location tml ON tml.id_machine = m.id_machine
                          LEFT JOIN tb_location tl ON tl.id_location = tml.id_location
                          WHERE m.id_machine = ?`,
                        [idMachine]
                      );
                      const isInDept10 = currentLocInfo.some(
                        (r) => String(r.id_department) === "10"
                      );
                      const isTemporary = currentLocInfo.some(
                        (r) => r.current_status === "temporary"
                      );
                      if (isInDept10 || isTemporary) {
                        continue;
                      }

                      // Guard: Nếu vị trí hiện tại của máy khác với vị trí ghi nhận lúc quét (current_location) thì bỏ qua
                      const currentDbLocName = (
                        currentLocInfo[0]?.name_location || ""
                      ).trim();
                      const scannedLocName = (m.current_location || "").trim();
                      const normalizedDbLoc =
                        currentDbLocName === "" ? "-" : currentDbLocName;
                      const normalizedScannedLoc =
                        scannedLocName === "" ? "-" : scannedLocName;

                      if (normalizedDbLoc !== normalizedScannedLoc) {
                        let scannedLocId = null;
                        if (scannedLocName !== "" && scannedLocName !== "-") {
                          const [fromLocResult] = await connection.query(
                            "SELECT id_location FROM tb_location WHERE name_location = ?",
                            [scannedLocName]
                          );
                          if (fromLocResult.length > 0) {
                            scannedLocId = fromLocResult[0].id_location;
                          }
                        }

                        let ticketCreatedAt = new Date();
                        const [tRow] = await connection.query(
                          "SELECT created_at FROM tb_inventory_check WHERE id_inventory_check = ?",
                          [ticketId]
                        );
                        if (tRow.length > 0)
                          ticketCreatedAt = tRow[0].created_at;

                        const isValid = await checkParallelSlipValid(
                          connection,
                          idMachine,
                          ticketCreatedAt,
                          scannedLocId,
                          "inventory",
                          ticketId
                        );
                        if (!isValid) {
                          continue;
                        }
                      }

                      // 1. Lấy vị trí cũ để ghi log
                      const [oldLoc] = await connection.query(
                        "SELECT id_location FROM tb_machine_location WHERE id_machine = ?",
                        [idMachine]
                      );
                      const idFrom =
                        oldLoc.length > 0 ? oldLoc[0].id_location : null;

                      // 2. Insert History
                      await connection.query(
                        `INSERT INTO tb_machine_location_history (id_machine, id_from_location, id_to_location, move_date, created_by, updated_by) VALUES (?, ?, ?, CURDATE(), ?, ?)`,
                        [
                          idMachine,
                          idFrom,
                          correctLocationId,
                          updaterId,
                          updaterId,
                        ]
                      );

                      // 3. Update Location
                      if (oldLoc.length === 0) {
                        await connection.query(
                          `INSERT INTO tb_machine_location (id_machine, id_location, created_by, updated_by) VALUES (?, ?, ?, ?)`,
                          [idMachine, correctLocationId, updaterId, updaterId]
                        );
                      } else {
                        await connection.query(
                          `UPDATE tb_machine_location SET id_location = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id_machine = ?`,
                          [correctLocationId, updaterId, idMachine]
                        );
                      }

                      // 4. Xác định trạng thái mới dựa trên vị trí
                      const [newLocationInfo] = await connection.query(
                        "SELECT name_location FROM tb_location WHERE id_location = ?",
                        [correctLocationId]
                      );
                      const newLocationName =
                        newLocationInfo[0]?.name_location?.toLowerCase() || "";

                      let newStatus = null;
                      // Nếu chuyển vào KHO → trạng thái "available"
                      if (newLocationName.includes("kho")) {
                        newStatus = "available";
                      }
                      // Nếu chuyển vào CHUYỀN/XƯỞng → trạng thái "in_use"
                      else if (
                        newLocationName.includes("chuyền") ||
                        newLocationName.includes("xưởng")
                      ) {
                        newStatus = "in_use";
                      }

                      // 5. Update machine status và timestamp
                      if (newStatus) {
                        await connection.query(
                          `UPDATE tb_machine SET current_status = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id_machine = ?`,
                          [newStatus, updaterId, idMachine]
                        );
                      } else {
                        await connection.query(
                          `UPDATE tb_machine SET updated_at = CURRENT_TIMESTAMP WHERE id_machine = ?`,
                          [idMachine]
                        );
                      }
                    }
                  }
                }
              }
            }
          }
        }
      } else if (ticketType === "internal") {
        const [locRes] = await connection.query(
          "SELECT name_location FROM tb_location WHERE id_location = ?",
          [ticketInfo.to_location_id]
        );
        const locationName = locRes[0]?.name_location || "";
        const updaterId = ticketInfo.created_by || 99999;

        await handleInternalTransferApproval(
          connection,
          ticketId,
          ticketInfo.to_location_id,
          locationName,
          updaterId,
          ticketInfo.target_status
        );
      } else {
        const [locRes] = await connection.query(
          "SELECT name_location FROM tb_location WHERE id_location = ?",
          [ticketInfo.to_location_id]
        );
        const locationName = locRes[0]?.name_location || "";

        const ticketBorrowInfo = {
          name: ticketInfo.is_borrowed_or_rented_or_borrowed_out_name,
          date: ticketInfo.is_borrowed_or_rented_or_borrowed_out_date,
          return_date:
            ticketInfo.is_borrowed_or_rented_or_borrowed_out_return_date,
        };

        const updaterId = ticketInfo.created_by || 99999;

        await updateMachineLocationAndStatus(
          connection,
          ticketType,
          ticketId,
          ticketInfo.to_location_id,
          locationName,
          internalStatus,
          ticketInfo.import_type || ticketInfo.export_type,
          ticketBorrowInfo,
          updaterId
        );
      }
    }

    await connection.commit();
    res
      .status(200)
      .json({ success: true, message: "Callback processed successfully" });
  } catch (error) {
    await connection.rollback();
    console.error("Error processing callback:", error);
    res.status(500).json({ success: false, message: "Internal Server Error" });
  } finally {
    connection.release();
  }
});

// MARK: INVENTORY CHECKS

// GET /api/inventory-checks - Lấy danh sách phiếu kiểm kê
app.get("/api/inventory-checks", authenticateToken, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const status = req.query.status || "";
    const date_from = req.query.date_from || "";
    const date_to = req.query.date_to || "";
    const offset = (page - 1) * limit;

    let whereConditions = [];
    let params = [];

    if (status) {
      whereConditions.push(`i.status = ?`);
      params.push(status);
    }

    if (date_from) {
      whereConditions.push(`DATE(i.check_date) >= ?`);
      params.push(date_from);
    }

    if (date_to) {
      whereConditions.push(`DATE(i.check_date) <= ?`);
      params.push(date_to);
    }

    const whereClause =
      whereConditions.length > 0
        ? `WHERE ${whereConditions.join(" AND ")}`
        : "";

    // Count total
    const [countResult] = await tpmConnection.query(
      `SELECT COUNT(*) as total FROM tb_inventory_check i ${whereClause}`,
      params
    );
    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    // Get data
    const [inventories] = await tpmConnection.query(
      `
      SELECT 
        i.uuid_inventory_check,
        i.check_date,
        i.status,
        i.note,
        i.created_at,
        i.updated_at,
        i.approval_flow,
        (SELECT COUNT(*) FROM tb_inventory_check_detail d WHERE d.id_inventory_check = i.id_inventory_check) as department_count,
        (SELECT COUNT(*) FROM tb_inventory_check_detail d WHERE d.id_inventory_check = i.id_inventory_check AND d.is_completed = 1) as completed_department_count,
        (
            SELECT GROUP_CONCAT(DISTINCT dep.name_department SEPARATOR ', ')
            FROM tb_inventory_check_detail d
            JOIN tb_department dep ON d.id_department = dep.id_department
            WHERE d.id_inventory_check = i.id_inventory_check
        ) as department_names
      FROM tb_inventory_check i
      ${whereClause}
      ORDER BY i.check_date DESC, i.created_at DESC
      LIMIT ? OFFSET ?
      `,
      [...params, limit, offset]
    );

    const enrichedInventories = await Promise.all(
      inventories.map(async (item) => {
        let enrichedFlow = item.approval_flow;
        if (enrichedFlow) {
          enrichedFlow = await enrichApprovalFlowWithNames(enrichedFlow);
        }
        return {
          ...item,
          approval_flow: enrichedFlow,
        };
      })
    );

    res.json({
      success: true,
      message: "Inventory checks retrieved successfully",
      data: enrichedInventories,
      pagination: { page, limit, total, totalPages },
    });
  } catch (error) {
    console.error("Error fetching inventory checks:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/inventory-checks/stats - Get inventory ticket statistics
app.get("/api/inventory-checks/stats", authenticateToken, async (req, res) => {
  try {
    // Get counts by status
    const [statusStats] = await tpmConnection.query(
      `
      SELECT 
        status,
        COUNT(*) as count
      FROM tb_inventory_check
      GROUP BY status
      `
    );

    // Transform to object format
    const stats = {
      draft: 0,
      pending: 0,
      completed: 0,
      cancelled: 0,
    };

    statusStats.forEach((row) => {
      if (row.status === "draft") {
        stats.draft = row.count;
      } else if (
        row.status === "pending" ||
        row.status === "pending_approval"
      ) {
        stats.pending += row.count;
      } else if (row.status === "completed") {
        stats.completed = row.count;
      } else if (row.status === "cancelled") {
        stats.cancelled = row.count;
      }
    });

    res.json({
      success: true,
      data: stats,
    });
  } catch (error) {
    console.error("Error fetching inventory stats:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: error.message,
    });
  }
});

// Helper: Gom thông tin máy đã quét trong toàn phiếu (mọi đơn vị)
function buildInventoryGlobalScannedMap(allDetails) {
  const scanned = new Map();
  (allDetails || []).forEach((detail) => {
    try {
      const parsed =
        typeof detail.scanned_result === "string"
          ? JSON.parse(detail.scanned_result)
          : detail.scanned_result;
      const locations = Array.isArray(parsed)
        ? parsed
        : parsed?.locations || [];
      locations.forEach((loc) => {
        (loc.scanned_machine || []).forEach((m) => {
          const mUuid = m.uuid || m.uuid_machine;
          if (mUuid && !String(mUuid).startsWith("NOT_FOUND")) {
            scanned.set(mUuid, {
              uuid_machine: mUuid,
              code_machine: m.code || m.code_machine || null,
              serial_machine: m.serial || m.serial_machine || null,
              type_machine: m.type || m.type_machine || m.name || null,
              model_machine: m.model || m.model_machine || null,
              attribute_machine: m.attribute || m.attribute_machine || null,
              RFID_machine: m.rfid || m.RFID_machine || m.rfid_machine || null,
              NFC_machine: m.nfc || m.NFC_machine || m.nfc_machine || null,
              current_location_name: loc.location_name || "",
              current_location_uuid: loc.location_uuid || null,
            });
          }
        });
      });
    } catch (e) {
      console.error("Lỗi parse scanned_result:", e);
    }
  });
  return scanned;
}

// Helper: Trạng thái máy theo ngày kiểm kê (sót / đã quét) từ list_before_scan + scanned_result
function getInventoryTicketDayMachineStatus(allDetails) {
  const globalScannedMap = buildInventoryGlobalScannedMap(allDetails);
  const machinesInSnapshot = new Map();

  (allDetails || []).forEach((detail) => {
    let listBeforeScan = [];
    try {
      listBeforeScan =
        typeof detail.list_before_scan === "string"
          ? JSON.parse(detail.list_before_scan)
          : detail.list_before_scan || [];
    } catch {
      listBeforeScan = [];
    }
    if (!Array.isArray(listBeforeScan)) return;

    listBeforeScan.forEach((loc) => {
      (loc.machines || []).forEach((m) => {
        const uuid = m?.uuid_machine;
        if (!uuid || String(uuid).startsWith("NOT_FOUND")) return;
        machinesInSnapshot.set(uuid, {
          uuid_machine: uuid,
          code_machine: m.code_machine,
          serial_machine: m.serial_machine,
          type_machine: m.type_machine,
          model_machine: m.model_machine,
          attribute_machine: m.attribute_machine,
          RFID_machine: m.RFID_machine,
          NFC_machine: m.NFC_machine,
          previous_location_name: loc.location_name || "",
          previous_location_uuid: loc.location_uuid || null,
          is_missed: !globalScannedMap.has(uuid),
        });
      });
    });
  });

  // Thêm các máy đã quét nhưng không nằm trong danh sách snapshot trước quét của phiếu kiểm kê
  globalScannedMap.forEach((mInfo, uuid) => {
    if (!machinesInSnapshot.has(uuid)) {
      machinesInSnapshot.set(uuid, {
        ...mInfo,
        previous_location_name: mInfo.current_location_name,
        previous_location_uuid: mInfo.current_location_uuid,
        is_missed: false,
      });
    }
  });

  return machinesInSnapshot;
}

function formatCheckDateKey(checkDate) {
  if (!checkDate) return "";
  if (checkDate instanceof Date) {
    const y = checkDate.getFullYear();
    const m = String(checkDate.getMonth() + 1).padStart(2, "0");
    const d = String(checkDate.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(checkDate);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

function normalizeRfidForCompare(rfid) {
  if (rfid == null || rfid === "") return "";
  return String(rfid).trim().toUpperCase();
}

function isMachineRfidReplaced(snapshotRfid, currentRfid) {
  const a = normalizeRfidForCompare(snapshotRfid);
  const b = normalizeRfidForCompare(currentRfid);
  if (!a && !b) return false;
  return a !== b;
}

// GET /api/inventory-checks/recurring-missed-machines - Máy sót liên tiếp >= N lần trong khoảng ngày
app.get(
  "/api/inventory-checks/recurring-missed-machines",
  authenticateToken,
  async (req, res) => {
    try {
      const date_from = req.query.date_from || "";
      const date_to = req.query.date_to || "";
      const minStreak = Math.max(1, parseInt(req.query.min_streak, 10) || 3);
      const onlyCurrentMissed = req.query.only_current_missed === "true";

      if (!date_from || !date_to) {
        return res.status(400).json({
          success: false,
          message: "date_from và date_to là bắt buộc",
        });
      }

      const [tickets] = await tpmConnection.query(
        `SELECT id_inventory_check, check_date
         FROM tb_inventory_check
         WHERE DATE(check_date) >= ? AND DATE(check_date) <= ?
           AND status != 'cancelled'
         ORDER BY check_date ASC`,
        [date_from, date_to]
      );

      if (tickets.length === 0) {
        return res.json({
          success: true,
          data: [],
          meta: {
            date_from,
            date_to,
            min_streak: minStreak,
            ticket_days_count: 0,
          },
        });
      }

      const ticketIds = tickets.map((t) => t.id_inventory_check);
      const [allDetailRows] = await tpmConnection.query(
        `SELECT id_inventory_check, scanned_result, list_before_scan
         FROM tb_inventory_check_detail
         WHERE id_inventory_check IN (?)`,
        [ticketIds]
      );

      const detailsByTicket = new Map();
      allDetailRows.forEach((row) => {
        if (!detailsByTicket.has(row.id_inventory_check)) {
          detailsByTicket.set(row.id_inventory_check, []);
        }
        detailsByTicket.get(row.id_inventory_check).push(row);
      });

      const ticketsByDate = new Map();
      tickets.forEach((t) => {
        const dateKey = formatCheckDateKey(t.check_date);
        if (!ticketsByDate.has(dateKey)) {
          ticketsByDate.set(dateKey, []);
        }
        ticketsByDate.get(dateKey).push(t.id_inventory_check);
      });

      const sortedDates = [...ticketsByDate.keys()].sort();
      const streakState = new Map();

      sortedDates.forEach((dateKey) => {
        const ticketIdsOnDay = ticketsByDate.get(dateKey);
        const dayMachines = new Map();

        ticketIdsOnDay.forEach((idInv) => {
          const details = detailsByTicket.get(idInv) || [];
          const statusMap = getInventoryTicketDayMachineStatus(details);
          statusMap.forEach((info, uuid) => {
            const existing = dayMachines.get(uuid);
            if (!existing) {
              dayMachines.set(uuid, { ...info });
            } else {
              // Sót trong ngày chỉ khi CHƯA quét ở mọi phiếu cùng ngày (đã quét 1 phiếu = reset ngày)
              dayMachines.set(uuid, {
                ...existing,
                ...info,
                is_missed: existing.is_missed && info.is_missed,
              });
            }
          });
        });

        dayMachines.forEach((info, uuid) => {
          if (!streakState.has(uuid)) {
            streakState.set(uuid, {
              currentStreak: 0,
              maxStreak: 0,
              lastMissRfid: null,
              machineInfo: null,
              last_miss_date: null,
            });
          }
          const state = streakState.get(uuid);

          if (info.is_missed) {
            const currentRfid = normalizeRfidForCompare(info.RFID_machine);
            const rfidChanged =
              state.lastMissRfid && state.lastMissRfid !== currentRfid;
            // Sau khi thay thẻ, nếu RFID trong snapshot đổi thì bắt đầu lại cả chuỗi thống kê.
            if (rfidChanged) {
              state.currentStreak = 1;
              state.maxStreak = 1;
            } else {
              state.currentStreak += 1;
            }
            state.lastMissRfid = currentRfid;
            if (state.currentStreak > state.maxStreak) {
              state.maxStreak = state.currentStreak;
            }
            state.machineInfo = { ...info };
            state.last_miss_date = dateKey;
          } else {
            state.currentStreak = 0;
            state.lastMissRfid = null;
          }
        });
      });

      const results = [];
      streakState.forEach((state, uuid) => {
        const meetsStreak = state.maxStreak >= minStreak;
        const meetsCurrentMissed = onlyCurrentMissed
          ? state.currentStreak > 0
          : true;

        if (meetsStreak && meetsCurrentMissed && state.machineInfo) {
          const m = state.machineInfo;
          results.push({
            uuid_machine: uuid,
            code_machine: m.code_machine,
            serial_machine: m.serial_machine,
            type_machine: m.type_machine,
            model_machine: m.model_machine,
            attribute_machine: m.attribute_machine,
            RFID_machine: m.RFID_machine,
            NFC_machine: m.NFC_machine,
            previous_location_name: m.previous_location_name,
            consecutive_miss_count: state.maxStreak,
            last_miss_date: state.last_miss_date,
          });
        }
      });

      results.sort(
        (a, b) => b.consecutive_miss_count - a.consecutive_miss_count
      );

      // Đối chiếu RFID trên phiếu sót (snapshot) với tb_machine hiện tại
      if (results.length > 0) {
        const uuids = results.map((r) => r.uuid_machine);
        const [currentMachines] = await tpmConnection.query(
          `SELECT uuid_machine, RFID_machine
           FROM tb_machine
           WHERE uuid_machine IN (?)`,
          [uuids]
        );
        const currentRfidByUuid = new Map(
          currentMachines.map((row) => [row.uuid_machine, row.RFID_machine])
        );

        results.forEach((row) => {
          const currentRfid = currentRfidByUuid.get(row.uuid_machine) ?? null;
          row.RFID_machine_current = currentRfid;
          row.rfid_replaced = isMachineRfidReplaced(
            row.RFID_machine,
            currentRfid
          );
        });
      }

      res.json({
        success: true,
        data: results,
        meta: {
          date_from,
          date_to,
          min_streak: minStreak,
          ticket_days_count: sortedDates.length,
          rfid_replaced_count: results.filter((r) => r.rfid_replaced).length,
        },
      });
    } catch (error) {
      console.error("Error fetching recurring missed machines:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// Helper: Loại máy có uuid/uuid_machine bắt đầu "NOT_FOUND" khỏi scanned_result (không đếm trong thống kê)
function filterScannedResultExcludeNotFound(scannedResult) {
  if (scannedResult == null) return scannedResult;
  try {
    let parsed =
      typeof scannedResult === "string"
        ? JSON.parse(scannedResult)
        : scannedResult;
    const excludeNotFound = (m) => {
      const u = m?.uuid ?? m?.uuid_machine;
      return !u || !String(u).startsWith("NOT_FOUND");
    };
    let locations = Array.isArray(parsed) ? parsed : parsed?.locations || [];
    locations = locations.map((loc) => ({
      ...loc,
      scanned_machine: (loc.scanned_machine || []).filter(excludeNotFound),
    }));
    if (Array.isArray(parsed)) return locations;
    return { ...parsed, locations };
  } catch (e) {
    return scannedResult;
  }
}

// GET /api/inventory-checks/:uuid - Lấy chi tiết phiếu kiểm kê
app.get("/api/inventory-checks/:uuid", authenticateToken, async (req, res) => {
  try {
    const { uuid } = req.params;

    // 1. Get Inventory Info
    const [inventory] = await tpmConnection.query(
      `
      SELECT 
        i.*,
        nv.ma_nv AS creator_ma_nv,
        CASE 
          WHEN i.created_by = 99999 THEN '99999'
          WHEN i.created_by = 99990 THEN '99990'
          WHEN i.created_by = 99900 THEN '99900'
          WHEN i.created_by = 99991 THEN '99991'
          WHEN i.created_by = 99992 THEN '99992'
          WHEN i.created_by = 99993 THEN '99993'
          WHEN i.created_by = 99994 THEN '99994'
          WHEN i.created_by = 99995 THEN '99995'
          ELSE nv.ma_nv 
        END AS creator_ma_nv,
        CASE 
          WHEN i.created_by = 99999 THEN 'Quản Trị Viên (Test)'
          WHEN i.created_by = 99990 THEN 'Phòng Cơ Điện (Test)'
          WHEN i.created_by = 99900 THEN 'Phòng Cơ Điện (Test)'
          WHEN i.created_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
          WHEN i.created_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
          WHEN i.created_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
          WHEN i.created_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
          WHEN i.created_by = 99995 THEN 'Viewer (Test)'
          ELSE nv.ten_nv 
        END AS creator_ten_nv
      FROM tb_inventory_check i
      LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien nv ON nv.id = i.created_by
      WHERE i.uuid_inventory_check = ?
      `,
      [uuid]
    );

    if (inventory.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Inventory check not found" });
    }

    const ticket = inventory[0];
    if (ticket.approval_flow) {
      ticket.approval_flow = await enrichApprovalFlowWithNames(
        ticket.approval_flow
      );
    }
    const idInventory = ticket.id_inventory_check;

    // 2. Get Details (Departments)
    const [details] = await tpmConnection.query(
      `
      SELECT 
        d.id_department,
        d.is_completed,
        d.scanned_result,
        d.list_before_scan,
        dep.name_department,
        dep.uuid_department,
        dep.id_phong_ban
      FROM tb_inventory_check_detail d
      JOIN tb_department dep ON dep.id_department = d.id_department
      WHERE d.id_inventory_check = ?
      `,
      [idInventory]
    );

    // Loại máy uuid bắt đầu NOT_FOUND khỏi scanned_result để không đếm trong thống kê
    const detailsForResponse = details.map((d) => {
      const filtered =
        d.scanned_result != null
          ? filterScannedResultExcludeNotFound(d.scanned_result)
          : d.scanned_result;
      return { ...d, scanned_result: filtered };
    });

    res.json({
      success: true,
      data: {
        inventory: ticket,
        details: detailsForResponse,
      },
    });
  } catch (error) {
    console.error("Error fetching inventory detail:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/inventory-checks/:uuid/missing-machines - Lấy danh sách máy bị thiếu tại một vị trí hoặc toàn bộ đơn vị
app.get(
  "/api/inventory-checks/:uuid/missing-machines",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const { department_uuid, location_uuid } = req.query;

      if (!department_uuid)
        return res
          .status(400)
          .json({ success: false, message: "Thiếu thông tin đơn vị" });

      // 1. Lấy ID phiếu kiểm kê
      const [invRes] = await tpmConnection.query(
        "SELECT id_inventory_check FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [uuid]
      );
      if (invRes.length === 0)
        return res
          .status(404)
          .json({ success: false, message: "Phiếu không tồn tại" });
      const idInventory = invRes[0].id_inventory_check;
      const ticketCreatedAt = invRes[0].created_at;

      // 2. Lấy dữ liệu QUÉT CỦA TẤT CẢ CÁC ĐƠN VỊ trong phiếu này để đối chiếu chéo
      const [allDetails] = await tpmConnection.query(
        `SELECT d.scanned_result, dep.name_department 
         FROM tb_inventory_check_detail d 
         JOIN tb_department dep ON d.id_department = dep.id_department 
         WHERE d.id_inventory_check = ?`,
        [idInventory]
      );

      const globalScanMap = new Map();
      allDetails.forEach((detail) => {
        try {
          const parsed =
            typeof detail.scanned_result === "string"
              ? JSON.parse(detail.scanned_result)
              : detail.scanned_result;
          const locations = Array.isArray(parsed)
            ? parsed
            : parsed?.locations || [];

          locations.forEach((loc) => {
            (loc.scanned_machine || []).forEach((m) => {
              const mUuid = m.uuid || m.uuid_machine;
              if (mUuid && !String(mUuid).startsWith("NOT_FOUND")) {
                globalScanMap.set(
                  mUuid,
                  `${detail.name_department} - ${loc.location_name}`
                );
              }
            });
          });
        } catch (e) {
          console.error("Lỗi parse scan result chéo:", e);
        }
      });

      // 3. Lấy thông tin đơn vị hiện tại
      const [depRes] = await tpmConnection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [department_uuid]
      );
      const idDepartment = depRes[0].id_department;

      const [detailRes] = await tpmConnection.query(
        "SELECT list_before_scan, scanned_result FROM tb_inventory_check_detail WHERE id_inventory_check = ? AND id_department = ?",
        [idInventory, idDepartment]
      );

      // 4. Parse dữ liệu hệ thống (list_before_scan)
      let listBeforeScan =
        typeof detailRes[0].list_before_scan === "string"
          ? JSON.parse(detailRes[0].list_before_scan)
          : detailRes[0].list_before_scan;

      // Map các máy đã được xác nhận "không tìm thấy" (lưu trong list_before_scan)
      const confirmedNotFound = new Set();
      try {
        if (Array.isArray(listBeforeScan)) {
          listBeforeScan.forEach((loc) => {
            (loc?.machines || []).forEach((m) => {
              if (m?.uuid_machine && m?.not_found_confirmed) {
                confirmedNotFound.add(m.uuid_machine);
              }
            });
          });
        }
      } catch (e) {
        // ignore
      }

      // 5. !!! FIX LỖI TẠI ĐÂY: Parse dữ liệu ĐÃ QUÉT (scannedData) !!!
      let scannedData = [];
      if (detailRes[0].scanned_result) {
        const parsed =
          typeof detailRes[0].scanned_result === "string"
            ? JSON.parse(detailRes[0].scanned_result)
            : detailRes[0].scanned_result;
        scannedData = Array.isArray(parsed) ? parsed : parsed?.locations || [];
      }

      // 6. Lấy danh sách máy hệ thống cần kiểm tra + gắn vị trí trước đó từ list_before_scan
      let systemMachines = [];

      if (location_uuid) {
        // Lọc máy hệ thống theo vị trí cụ thể
        const targetLoc = listBeforeScan.find(
          (l) => l.location_uuid === location_uuid
        );
        systemMachines = targetLoc
          ? (targetLoc.machines || []).map((m) => ({
              ...m,
              previous_location_name: targetLoc.location_name || "",
              previous_location_uuid: targetLoc.location_uuid || null,
            }))
          : [];
      } else {
        // Toàn bộ đơn vị
        listBeforeScan.forEach((loc) => {
          (loc.machines || []).forEach((m) => {
            systemMachines.push({
              ...m,
              previous_location_name: loc.location_name || "",
              previous_location_uuid: loc.location_uuid || null,
            });
          });
        });
      }

      // 7. Tìm máy thiếu: máy trong sổ sách mà chưa được quét ở BẤT KỲ ĐÂU trong toàn phiếu
      // Dùng globalScanMap (đã bao gồm tất cả đơn vị) thay vì scannedMachineUuids chỉ của đơn vị hiện tại
      const missingMachines = systemMachines
        .filter((m) => !globalScanMap.has(m.uuid_machine))
        .map((m) => ({
          ...m,
          not_found_confirmed: confirmedNotFound.has(m.uuid_machine),
          found_at: confirmedNotFound.has(m.uuid_machine)
            ? "Không tìm thấy"
            : "Chưa quét",
        }));

      res.json({
        success: true,
        data: missingMachines,
        total: missingMachines.length,
      });
    } catch (error) {
      console.error("Error fetching missing machines:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// PUT /api/inventory-checks/:uuid/confirm-missing - Xác nhận máy không tìm thấy (lưu vào list_before_scan)
app.put(
  "/api/inventory-checks/:uuid/confirm-missing",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { uuid } = req.params;
      const userId = req.user.id;
      const { department_uuid, machine_uuids } = req.body;

      if (!department_uuid) {
        await connection.rollback();
        return res
          .status(400)
          .json({ success: false, message: "Thiếu thông tin đơn vị" });
      }
      if (!Array.isArray(machine_uuids) || machine_uuids.length === 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Vui lòng chọn ít nhất một máy để xác nhận",
        });
      }

      // 1. Get Inventory + validate status
      const [invRes] = await connection.query(
        "SELECT id_inventory_check, status FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [uuid]
      );
      if (invRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Phiếu không tồn tại" });
      }
      if (invRes[0].status !== "draft") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Phiếu không ở trạng thái nháp, không thể xác nhận",
        });
      }
      const idInventory = invRes[0].id_inventory_check;
      const ticketCreatedAt = invRes[0].created_at;

      // 2. Resolve Department ID
      const [depRes] = await connection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [department_uuid]
      );
      if (depRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Đơn vị không tồn tại" });
      }
      const idDepartment = depRes[0].id_department;

      // 3. Fetch detail row
      const [detailRes] = await connection.query(
        "SELECT list_before_scan FROM tb_inventory_check_detail WHERE id_inventory_check = ? AND id_department = ? FOR UPDATE",
        [idInventory, idDepartment]
      );
      if (detailRes.length === 0) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "Không tìm thấy chi tiết đơn vị trong phiếu kiểm kê",
        });
      }

      let listBeforeScan =
        typeof detailRes[0].list_before_scan === "string"
          ? JSON.parse(detailRes[0].list_before_scan)
          : detailRes[0].list_before_scan;

      if (!Array.isArray(listBeforeScan)) {
        listBeforeScan = [];
      }

      const targetSet = new Set(machine_uuids.filter(Boolean));
      const nowIso = new Date().toISOString();
      let updatedCount = 0;

      const updatedList = listBeforeScan.map((loc) => {
        const machines = Array.isArray(loc?.machines) ? loc.machines : [];
        const nextMachines = machines.map((m) => {
          if (!m?.uuid_machine) return m;
          if (!targetSet.has(m.uuid_machine)) return m;

          // Đánh dấu đã xác nhận không tìm thấy
          const already = !!m.not_found_confirmed;
          if (!already) updatedCount += 1;
          return {
            ...m,
            not_found_confirmed: true,
            not_found_confirmed_by: userId,
            not_found_confirmed_at: m.not_found_confirmed_at || nowIso,
          };
        });
        return { ...loc, machines: nextMachines };
      });

      if (updatedCount === 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message:
            "Không có máy nào được cập nhật (có thể máy không thuộc đơn vị hoặc đã xác nhận trước đó)",
        });
      }

      await connection.query(
        `UPDATE tb_inventory_check_detail
         SET list_before_scan = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id_inventory_check = ? AND id_department = ?`,
        [JSON.stringify(updatedList), userId, idInventory, idDepartment]
      );

      await connection.commit();
      return res.json({
        success: true,
        message: `Đã xác nhận ${updatedCount} máy không tìm thấy`,
        updated: updatedCount,
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error confirming missing machines:", error);
      return res.status(500).json({ success: false, message: error.message });
    } finally {
      connection.release();
    }
  }
);

// POST /api/inventory-checks - Tạo phiếu kiểm kê
app.post("/api/inventory-checks", authenticateToken, async (req, res) => {
  const connection = await tpmConnection.getConnection();
  try {
    await connection.beginTransaction();

    const { check_date, note, department_uuids } = req.body;
    const userId = req.user.id;

    if (!check_date || !department_uuids || department_uuids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Ngày kiểm và danh sách đơn vị là bắt buộc",
      });
    }

    // 1. Insert Master Ticket
    const [result] = await connection.query(
      `INSERT INTO tb_inventory_check (check_date, status, note, created_by, updated_by) VALUES (?, 'draft', ?, ?, ?)`,
      [check_date, note || null, userId, userId]
    );
    const inventoryId = result.insertId;

    // 2. Insert Details (Departments)
    const [departments] = await connection.query(
      `SELECT id_department FROM tb_department WHERE uuid_department IN (?)`,
      [department_uuids]
    );

    if (departments.length === 0) {
      await connection.rollback();
      return res
        .status(400)
        .json({ success: false, message: "Đơn vị không hợp lệ" });
    }

    for (const dep of departments) {
      // Lấy tổng toàn đơn vị
      const [countRes] = await connection.query(
        `SELECT COUNT(m.id_machine) as total 
         FROM tb_machine_location ml 
         JOIN tb_location tl ON ml.id_location = tl.id_location 
         JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))`,
        [dep.id_department]
      );
      const snapshotCount = countRes[0]?.total || 0;

      // Lấy chi tiết từng vị trí (uuid_location -> count)
      const [locSnapshots] = await connection.query(
        `SELECT tl.uuid_location, COUNT(m.id_machine) as count
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine 
              AND m.current_status != 'liquidation'
              AND m.current_status != 'temporary'
              AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         WHERE tl.id_department = ?
         GROUP BY tl.id_location`,
        [dep.id_department]
      );
      const locationSnapshotsMap = {};
      locSnapshots.forEach((l) => {
        locationSnapshotsMap[l.uuid_location] = l.count;
      });

      // Lấy danh sách chi tiết máy theo từng vị trí (snapshot tại thời điểm tạo phiếu)
      const [machinesByLocation] = await connection.query(
        `SELECT 
          tl.uuid_location,
          tl.name_location,
          m.uuid_machine,
          m.code_machine,
          m.serial_machine,
          m.type_machine,
          m.model_machine,
          m.attribute_machine,
          m.RFID_machine,
          m.NFC_machine
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         ORDER BY tl.uuid_location, m.code_machine`,
        [dep.id_department]
      );

      // Nhóm máy theo vị trí
      const machinesByLocationMap = {};
      machinesByLocation.forEach((row) => {
        if (!machinesByLocationMap[row.uuid_location]) {
          machinesByLocationMap[row.uuid_location] = {
            location_uuid: row.uuid_location,
            location_name: row.name_location,
            machines: [],
          };
        }
        if (row.uuid_machine) {
          machinesByLocationMap[row.uuid_location].machines.push({
            uuid_machine: row.uuid_machine,
            code_machine: row.code_machine,
            serial_machine: row.serial_machine,
            type_machine: row.type_machine,
            model_machine: row.model_machine,
            attribute_machine: row.attribute_machine,
            RFID_machine: row.RFID_machine,
            NFC_machine: row.NFC_machine,
          });
        }
      });

      const listBeforeScan = Object.values(machinesByLocationMap);

      const initialData = {
        snapshot_count: snapshotCount,
        location_snapshots: locationSnapshotsMap,
        locations: [],
      };

      await connection.query(
        `INSERT INTO tb_inventory_check_detail (id_inventory_check, id_department, created_by, updated_by, scanned_result, list_before_scan) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          inventoryId,
          dep.id_department,
          userId,
          userId,
          JSON.stringify(initialData),
          JSON.stringify(listBeforeScan),
        ]
      );
    }

    await connection.commit();
    res
      .status(201)
      .json({ success: true, message: "Tạo phiếu kiểm kê thành công" });
  } catch (error) {
    await connection.rollback();
    console.error("Error creating inventory:", error);
    res.status(500).json({ success: false, message: error.message });
  } finally {
    connection.release();
  }
});

// POST /api/inventory-checks/:uuid/scan - Lưu kết quả kiểm kê cho 1 vị trí trong 1 đơn vị
app.post(
  "/api/inventory-checks/:uuid/scan",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();

      const { uuid } = req.params;
      const {
        department_uuid,
        location_uuid,
        scanned_machines,
        machines_to_remove,
      } = req.body;
      const userId = req.user.id;

      // 1. Get IDs
      const [invRes] = await connection.query(
        "SELECT id_inventory_check, status, created_at FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [uuid]
      );
      if (invRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Phiếu không tồn tại" });
      }
      if (invRes[0].status !== "draft") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Phiếu không ở trạng thái nháp, không thể cập nhật",
        });
      }

      const idInventory = invRes[0].id_inventory_check;
      const ticketCreatedAt = invRes[0].created_at;

      // 2. Resolve Department
      const [depRes] = await connection.query(
        "SELECT id_department FROM tb_department WHERE uuid_department = ?",
        [department_uuid]
      );
      if (depRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Đơn vị không tồn tại" });
      }
      const idDepartment = depRes[0].id_department;

      // 3. Resolve Location
      const [locRes] = await connection.query(
        "SELECT id_location, name_location FROM tb_location WHERE uuid_location = ?",
        [location_uuid]
      );
      if (locRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Vị trí không tồn tại" });
      }
      const idLocation = locRes[0].id_location;
      const locationName = locRes[0].name_location;

      // 4. Process Scanning Logic (So sánh vị trí)
      const scannedUuids = scanned_machines
        .map((m) => m.uuid_machine)
        .filter(Boolean);

      let dbMachines = [];
      if (scannedUuids.length > 0) {
        [dbMachines] = await connection.query(
          `
            SELECT 
                m.id_machine,
                m.uuid_machine, 
                ml.id_location as current_location_id, 
                tl.name_location as current_location_name,
                tl.id_department as current_department_id,
                tl.uuid_location as current_location_uuid
            FROM tb_machine m
            LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
            LEFT JOIN tb_location tl ON tl.id_location = ml.id_location
            WHERE m.uuid_machine IN (?)
            `,
          [scannedUuids]
        );
      }

      const dbMachineMap = new Map(
        dbMachines.map((m) => [
          m.uuid_machine,
          {
            id_machine: m.id_machine,
            id: m.current_location_id,
            name: m.current_location_name,
            depId: m.current_department_id,
            uuid_location: m.current_location_uuid,
          },
        ])
      );

      // Fetch snapshot data from list_before_scan for the current inventory check
      const [allDetails] = await connection.query(
        "SELECT id_department, list_before_scan FROM tb_inventory_check_detail WHERE id_inventory_check = ?",
        [idInventory]
      );

      const snapshotMachineMap = new Map();
      const inventoriedDeptIds = new Set();
      for (const row of allDetails) {
        inventoriedDeptIds.add(row.id_department);
        let listBeforeScan = [];
        try {
          listBeforeScan =
            typeof row.list_before_scan === "string"
              ? JSON.parse(row.list_before_scan)
              : row.list_before_scan || [];
        } catch (e) {
          listBeforeScan = [];
        }
        if (Array.isArray(listBeforeScan)) {
          for (const loc of listBeforeScan) {
            const locUuid = loc.location_uuid;
            const locName = loc.location_name;
            if (loc.machines && Array.isArray(loc.machines)) {
              for (const m of loc.machines) {
                if (m.uuid_machine) {
                  snapshotMachineMap.set(m.uuid_machine, {
                    location_uuid: locUuid,
                    location_name: locName,
                    id_department: row.id_department,
                  });
                }
              }
            }
          }
        }
      }

      // 5. Build Object cho Vị trí này
      const newLocationResult = {
        location_name: locationName,
        location_uuid: location_uuid,
        scanned_machine: Promise.all(
          scanned_machines.map(async (m) => {
            const currentData = dbMachineMap.get(m.uuid_machine);
            const currentLocationName = currentData?.name || "-";
            const currentDepartmentId = currentData?.depId;

            // Xác định vị trí và đơn vị mong đợi dựa trên snapshot kiểm kê lúc 16h30 (list_before_scan)
            let expectedLocUuid = currentData?.uuid_location || null;
            let expectedLocationName = currentLocationName;
            let expectedDepartmentId = currentDepartmentId;

            if (snapshotMachineMap.has(m.uuid_machine)) {
              const snap = snapshotMachineMap.get(m.uuid_machine);
              expectedLocUuid = snap.location_uuid;
              expectedLocationName = snap.location_name;
              expectedDepartmentId = snap.id_department;
            } else if (
              currentData?.id_machine &&
              currentDepartmentId &&
              inventoriedDeptIds.has(currentDepartmentId)
            ) {
              // Máy hiện tại đang ở đơn vị được kiểm kê, nhưng không có trong snapshot 16:30.
              // Điều này có nghĩa máy đã được duyệt điều chuyển vào đơn vị này SAU 16:30.
              // Tìm vị trí của máy lúc 16:30 bằng cách lấy vị trí từ bản ghi lịch sử dịch chuyển đầu tiên phát sinh sau 16:30.
              const [historyRows] = await connection.query(
                `SELECT h.id_from_location, tl.name_location, tl.uuid_location, tl.id_department
               FROM tb_machine_location_history h
               LEFT JOIN tb_location tl ON tl.id_location = h.id_from_location
               WHERE h.id_machine = ? AND h.created_at > ?
               ORDER BY h.created_at ASC LIMIT 1`,
                [currentData.id_machine, ticketCreatedAt]
              );
              if (historyRows.length > 0) {
                expectedLocUuid = historyRows[0].uuid_location;
                expectedLocationName = historyRows[0].name_location || "-";
                expectedDepartmentId = historyRows[0].id_department;
              }
            }

            // So sánh vị trí mong đợi từ snapshot với vị trí thực tế đang quét (location_uuid)
            const isMislocation = expectedLocUuid === location_uuid ? "0" : "1";
            let isMisdepartment = "0";
            if (expectedDepartmentId != idDepartment) {
              isMisdepartment = "1";
            }

            return {
              uuid: m.uuid_machine,
              name: `${m.type_machine || ""} ${m.attribute_machine || ""} - ${
                m.model_machine || ""
              }`,
              serial: m.serial_machine,
              code: m.code_machine,
              RFID: m.RFID_machine,
              NFC: m.NFC_machine,
              current_location: expectedLocationName, // Trả về vị trí trong sổ sách lúc 16:30 để hiển thị chính xác
              mislocation: isMislocation,
              misdepartment: isMisdepartment,
            };
          })
        ),
      };

      // Chờ toàn bộ các Promise giải quyết xong
      newLocationResult.scanned_machine =
        await newLocationResult.scanned_machine;

      // 6. Update JSON Array trong DB với row-level lock
      // Lấy scanned_result cũ với FOR UPDATE để lock row này
      console.log("=== [INVENTORY SCAN] START ===");
      console.log("Inventory UUID:", uuid);
      console.log("Department UUID:", department_uuid);
      console.log("Location UUID:", location_uuid);
      console.log("Scanned machines count:", scanned_machines.length);

      const [currentDetail] = await connection.query(
        "SELECT scanned_result FROM tb_inventory_check_detail WHERE id_inventory_check = ? AND id_department = ? FOR UPDATE",
        [idInventory, idDepartment]
      );

      console.log("Current detail found:", currentDetail.length > 0);

      let resultArray = [];
      let currentData = {};

      try {
        if (currentDetail.length > 0 && currentDetail[0].scanned_result) {
          const parsed =
            typeof currentDetail[0].scanned_result === "string"
              ? JSON.parse(currentDetail[0].scanned_result)
              : currentDetail[0].scanned_result;

          console.log(
            "Parsed type:",
            Array.isArray(parsed) ? "Array" : "Object"
          );

          if (Array.isArray(parsed)) {
            resultArray = parsed;
            currentData = { locations: parsed }; // Fallback cho data cũ
          } else if (parsed && typeof parsed === "object") {
            resultArray = parsed.locations || [];
            currentData = parsed; // Giữ lại toàn bộ data cũ (snapshot_count, location_snapshots)
          }

          console.log("Current locations count:", resultArray.length);
          console.log(
            "Current locations:",
            resultArray.map((loc) => ({
              location_uuid: loc.location_uuid,
              location_name: loc.location_name,
              machine_count: loc.scanned_machine?.length || 0,
            }))
          );
        }
      } catch (e) {
        console.error("Error parsing scanned_result:", e);
        resultArray = [];
        currentData = {};
      }

      // XỬ LÝ XÓA MÁY KHỎI CHUYỀN CŨ (nếu user chọn lưu vào chuyền mới)
      if (
        machines_to_remove &&
        Array.isArray(machines_to_remove) &&
        machines_to_remove.length > 0
      ) {
        console.log(
          "Machines to remove from previous locations:",
          machines_to_remove.length
        );

        machines_to_remove.forEach(
          ({ machine_uuid, previous_location_uuid }) => {
            if (!previous_location_uuid) return;

            // Tìm location cũ trong resultArray
            const locationIndex = resultArray.findIndex(
              (loc) => loc.location_uuid === previous_location_uuid
            );

            if (locationIndex >= 0) {
              // Xóa máy khỏi location cũ
              const oldMachineCount =
                resultArray[locationIndex].scanned_machine?.length || 0;
              resultArray[locationIndex].scanned_machine = (
                resultArray[locationIndex].scanned_machine || []
              ).filter((m) => m.uuid !== machine_uuid);
              const newMachineCount =
                resultArray[locationIndex].scanned_machine.length;
              console.log(
                `Removed machine ${machine_uuid} from ${resultArray[locationIndex].location_name}: ${oldMachineCount} -> ${newMachineCount}`
              );
            }
          }
        );
      }

      // Tìm xem location này đã có trong mảng chưa
      const existingIndex = resultArray.findIndex(
        (item) => item.location_uuid === location_uuid
      );

      console.log("Existing location index:", existingIndex);
      console.log("Total locations before update:", resultArray.length);

      if (existingIndex >= 0) {
        // *** MERGE: Thêm máy mới vào danh sách cũ (không ghi đè) ***
        const existingMachines =
          resultArray[existingIndex].scanned_machine || [];
        const existingUuids = new Set(existingMachines.map((m) => m.uuid));

        console.log(
          "Existing machines in this location:",
          existingMachines.length
        );
        console.log("Existing machine UUIDs:", Array.from(existingUuids));

        // Chỉ thêm những máy chưa có trong danh sách
        const newMachines = newLocationResult.scanned_machine.filter(
          (m) => !existingUuids.has(m.uuid)
        );

        console.log("New machines to add:", newMachines.length);
        console.log(
          "New machine UUIDs:",
          newMachines.map((m) => m.uuid)
        );

        // QUAN TRỌNG: Tạo mảng mới thay vì mutate trực tiếp
        const mergedMachines = [...existingMachines, ...newMachines];

        // Cập nhật vị trí này với danh sách máy đã merge
        resultArray[existingIndex] = {
          ...resultArray[existingIndex],
          scanned_machine: mergedMachines,
        };

        console.log(
          "Total machines after merge:",
          resultArray[existingIndex].scanned_machine.length
        );
      } else {
        // Thêm mới
        console.log(
          "Adding new location with",
          newLocationResult.scanned_machine.length,
          "machines"
        );
        resultArray.push(newLocationResult);
      }

      console.log("Total locations after update:", resultArray.length);

      // Validate resultArray trước khi lưu
      if (!Array.isArray(resultArray)) {
        console.error("ERROR: resultArray is not an array!", resultArray);
        throw new Error("Invalid resultArray structure");
      }

      // Đảm bảo mỗi location có scanned_machine là array
      resultArray = resultArray.map((loc) => ({
        ...loc,
        scanned_machine: Array.isArray(loc.scanned_machine)
          ? loc.scanned_machine
          : [],
      }));

      const finalData = {
        ...currentData,
        locations: resultArray,
      };

      console.log("Final locations count:", finalData.locations.length);
      console.log(
        "Final data summary:",
        finalData.locations.map((loc) => ({
          location_uuid: loc.location_uuid,
          location_name: loc.location_name,
          machine_count: loc.scanned_machine?.length || 0,
        }))
      );

      // Validate finalData trước khi stringify
      if (!finalData.locations || !Array.isArray(finalData.locations)) {
        console.error("ERROR: finalData.locations is invalid!", finalData);
        throw new Error("Invalid finalData structure");
      }

      const jsonString = JSON.stringify(finalData);
      console.log("JSON string length:", jsonString.length);

      await connection.query(
        `UPDATE tb_inventory_check_detail 
         SET scanned_result = ?, 
             is_completed = 1,
             updated_by = ?, 
             updated_at = CURRENT_TIMESTAMP 
         WHERE id_inventory_check = ? AND id_department = ?`,
        [jsonString, userId, idInventory, idDepartment]
      );

      console.log("=== [INVENTORY SCAN] SAVED SUCCESSFULLY ===\n");

      await connection.commit();
      res.json({ success: true, message: "Lưu kết quả kiểm kê thành công" });
    } catch (error) {
      await connection.rollback();
      console.error("Error saving scan result:", error);
      res.status(500).json({ success: false, message: error.message });
    } finally {
      connection.release();
    }
  }
);

// POST /api/inventory-checks/:uuid/add-departments - Thêm đơn vị vào phiếu kiểm kê
app.post(
  "/api/inventory-checks/:uuid/add-departments",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();
      const { uuid } = req.params;
      const { department_uuids } = req.body;
      const userId = req.user.id;

      // 1. Validate input
      if (!Array.isArray(department_uuids) || department_uuids.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Vui lòng chọn ít nhất một đơn vị",
        });
      }

      // 2. Get Inventory
      const [invRes] = await connection.query(
        "SELECT id_inventory_check, status FROM tb_inventory_check WHERE uuid_inventory_check = ?",
        [uuid]
      );
      if (invRes.length === 0) {
        await connection.rollback();
        return res
          .status(404)
          .json({ success: false, message: "Phiếu không tồn tại" });
      }
      if (invRes[0].status !== "draft") {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Chỉ có thể thêm đơn vị vào phiếu ở trạng thái nháp",
        });
      }

      const idInventory = invRes[0].id_inventory_check;
      const ticketCreatedAt = invRes[0].created_at;

      // 3. Resolve Department IDs
      const [depRes] = await connection.query(
        "SELECT id_department, uuid_department FROM tb_department WHERE uuid_department IN (?)",
        [department_uuids]
      );

      if (depRes.length !== department_uuids.length) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Một số đơn vị không tồn tại",
        });
      }

      // 4. Check if departments already exist in this inventory
      const [existingDeps] = await connection.query(
        "SELECT id_department FROM tb_inventory_check_detail WHERE id_inventory_check = ? AND id_department IN (?)",
        [idInventory, depRes.map((d) => d.id_department)]
      );

      if (existingDeps.length > 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Một số đơn vị đã có trong phiếu kiểm kê này",
        });
      }

      // 5. Insert new departments
      for (const dep of depRes) {
        const [countRes] = await connection.query(
          `SELECT COUNT(m.id_machine) as total 
           FROM tb_machine_location ml 
           JOIN tb_location tl ON ml.id_location = tl.id_location 
           JOIN tb_machine m ON ml.id_machine = m.id_machine
           WHERE tl.id_department = ?
             AND m.current_status != 'liquidation'
             AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))`,
          [dep.id_department]
        );
        const snapshotCount = countRes[0]?.total || 0;

        const [locSnapshots] = await connection.query(
          `SELECT tl.uuid_location, COUNT(m.id_machine) as count
           FROM tb_location tl
           LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
           LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine 
                AND m.current_status != 'liquidation'
                AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
           WHERE tl.id_department = ?
           GROUP BY tl.id_location`,
          [dep.id_department]
        );
        const locationSnapshotsMap = {};
        locSnapshots.forEach((l) => {
          locationSnapshotsMap[l.uuid_location] = l.count;
        });

        // Lấy danh sách chi tiết máy theo từng vị trí
        const [machinesByLocation] = await connection.query(
          `SELECT 
            tl.uuid_location,
            tl.name_location,
            m.uuid_machine,
            m.code_machine,
            m.serial_machine,
            m.type_machine,
            m.model_machine,
            m.attribute_machine,
            m.RFID_machine,
            m.NFC_machine
           FROM tb_location tl
           LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
           LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
           WHERE tl.id_department = ?
             AND m.current_status != 'liquidation'
             AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
           ORDER BY tl.uuid_location, m.code_machine`,
          [dep.id_department]
        );

        const machinesByLocationMap = {};
        machinesByLocation.forEach((row) => {
          if (!machinesByLocationMap[row.uuid_location]) {
            machinesByLocationMap[row.uuid_location] = {
              location_uuid: row.uuid_location,
              location_name: row.name_location,
              machines: [],
            };
          }
          if (row.uuid_machine) {
            machinesByLocationMap[row.uuid_location].machines.push({
              uuid_machine: row.uuid_machine,
              code_machine: row.code_machine,
              serial_machine: row.serial_machine,
              type_machine: row.type_machine,
              model_machine: row.model_machine,
              attribute_machine: row.attribute_machine,
              RFID_machine: row.RFID_machine,
              NFC_machine: row.NFC_machine,
            });
          }
        });

        const listBeforeScan = Object.values(machinesByLocationMap);

        const initialData = {
          snapshot_count: snapshotCount,
          location_snapshots: locationSnapshotsMap,
          locations: [],
        };

        await connection.query(
          `INSERT INTO tb_inventory_check_detail 
          (id_inventory_check, id_department, scanned_result, is_completed, created_by, updated_by, list_before_scan) 
          VALUES (?, ?, ?, 0, ?, ?, ?)`,
          [
            idInventory,
            dep.id_department,
            JSON.stringify(initialData),
            userId,
            userId,
            JSON.stringify(listBeforeScan),
          ]
        );
      }

      await connection.commit();

      res.json({
        success: true,
        message: `Đã thêm ${depRes.length} đơn vị vào phiếu kiểm kê`,
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error adding departments to inventory:", error);
      res.status(500).json({ success: false, message: error.message });
    } finally {
      connection.release();
    }
  }
);

// PUT /api/inventory-checks/:uuid/submit - Gửi duyệt
app.put(
  "/api/inventory-checks/:uuid/submit",
  authenticateToken,
  async (req, res) => {
    const connection = await tpmConnection.getConnection();
    try {
      await connection.beginTransaction();
      const { uuid } = req.params;
      const userId = req.user.id;
      const ma_nv_login = req.user.ma_nv;

      // 1. Get Inventory
      const [invRes] = await connection.query(
        `SELECT i.id_inventory_check, i.check_date, i.status, i.created_by, creator.ma_nv as ma_nv_creator
         FROM tb_inventory_check i
         LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien creator ON creator.id = i.created_by
         WHERE i.uuid_inventory_check = ?`,
        [uuid]
      );
      if (invRes.length === 0)
        return res
          .status(404)
          .json({ success: false, message: "Phiếu không tồn tại" });
      const ticket = invRes[0];

      // 2. Validate: All departments must have at least one location scanned
      const [details] = await connection.query(
        "SELECT scanned_result FROM tb_inventory_check_detail WHERE id_inventory_check = ?",
        [ticket.id_inventory_check]
      );

      let hasEmptyDepartment = false;
      for (const det of details) {
        let scannedArr = [];
        try {
          const parsed =
            typeof det.scanned_result === "string"
              ? JSON.parse(det.scanned_result)
              : det.scanned_result;

          if (Array.isArray(parsed)) {
            scannedArr = parsed;
          } else if (
            parsed &&
            parsed.locations &&
            Array.isArray(parsed.locations)
          ) {
            scannedArr = parsed.locations;
          } else {
            scannedArr = [];
          }
        } catch (e) {
          scannedArr = [];
        }

        if (scannedArr.length === 0) {
          hasEmptyDepartment = true;
          break;
        }
      }

      if (hasEmptyDepartment) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message:
            "Vui lòng kiểm kê ít nhất một vị trí cho mỗi đơn vị trước khi gửi duyệt.",
        });
      }

      // 3. Update Status -> pending
      const approvalFlowForDB = [
        {
          // ma_nv: "06264",
          ma_nv: "09802",
          step_flow: 0,
          isFinalFlow: 1,
          status_text: "Đang chờ duyệt",
          is_forward: 0,
          display_name: "Trưởng phòng Cơ điện",
          is_flow: 1,
          indexOf: 1,
        },
      ];

      await connection.query(
        `UPDATE tb_inventory_check SET status = 'pending', approval_flow = ?, updated_by = ? WHERE id_inventory_check = ?`,
        [JSON.stringify(approvalFlowForDB), userId, ticket.id_inventory_check]
      );

      // 4. Send to FastWork
      // Lấy thông tin đơn vị từ DB
      const [departmentDetails] = await connection.query(
        `
        SELECT 
          d.id_department,
          d.scanned_result,
          d.list_before_scan,
          dep.name_department,
          dep.uuid_department
        FROM tb_inventory_check_detail d
        JOIN tb_department dep ON dep.id_department = d.id_department
        WHERE d.id_inventory_check = ?
        `,
        [ticket.id_inventory_check]
      );

      let tableRows = [];
      let stt = 1;

      // Build globalScannedUuids từ TOÀN BỘ đơn vị trong phiếu (giống logic frontend)
      const globalScannedUuids = new Set();
      departmentDetails.forEach((dept) => {
        try {
          const parsed =
            typeof dept.scanned_result === "string"
              ? JSON.parse(dept.scanned_result)
              : dept.scanned_result;
          const locations = Array.isArray(parsed)
            ? parsed
            : parsed?.locations || [];
          locations.forEach((loc) => {
            (loc.scanned_machine || []).forEach((m) => {
              const u = m.uuid || m.uuid_machine;
              if (u && !String(u).startsWith("NOT_FOUND")) {
                globalScannedUuids.add(u);
              }
            });
          });
        } catch (e) {
          console.error("Error building globalScannedUuids:", e);
        }
      });

      departmentDetails.forEach((dept) => {
        let locationsArr = [];
        try {
          const parsed =
            typeof dept.scanned_result === "string"
              ? JSON.parse(dept.scanned_result)
              : dept.scanned_result;

          locationsArr = Array.isArray(parsed)
            ? parsed
            : parsed?.locations || [];
        } catch (e) {
          locationsArr = [];
        }

        // Phân loại máy theo cùng đơn vị hoặc khác đơn vị
        const sameDeptMislocations = {};
        const diffDeptMislocations = {};

        locationsArr.forEach((loc) => {
          const locationScannedName = loc.location_name;
          if (loc.scanned_machine && Array.isArray(loc.scanned_machine)) {
            loc.scanned_machine.forEach((m) => {
              const u = m.uuid || m.uuid_machine;
              // Bỏ qua máy không tồn tại hoặc máy đúng vị trí
              if (
                (u && String(u).startsWith("NOT_FOUND")) ||
                m.mislocation !== "1"
              ) {
                return;
              }

              const currentLoc = m.current_location || "Không xác định";
              const groupKey = `${m.name}|${currentLoc}|${locationScannedName}`;
              const isSameDept = m.misdepartment === "0";

              const targetGroup = isSameDept
                ? sameDeptMislocations
                : diffDeptMislocations;

              if (!targetGroup[groupKey]) {
                targetGroup[groupKey] = {
                  name: m.name,
                  current_location: currentLoc,
                  scanned_location: locationScannedName,
                  serials: [],
                  count: 0,
                };
              }

              targetGroup[groupKey].count += 1;
              if (m.serial) {
                targetGroup[groupKey].serials.push(m.serial);
              }
            });
          }
        });

        // Tính danh sách máy chưa xác định: có trong list_before_scan nhưng
        // chưa được quét ở BẤT KỲ ĐÂU trong toàn phiếu (dùng globalScannedUuids)
        const unidentifiedMachines = [];
        try {
          const listBeforeScan =
            typeof dept.list_before_scan === "string"
              ? JSON.parse(dept.list_before_scan)
              : dept.list_before_scan;

          if (Array.isArray(listBeforeScan)) {
            listBeforeScan.forEach((loc) => {
              (loc.machines || []).forEach((m) => {
                if (m.uuid_machine && !globalScannedUuids.has(m.uuid_machine)) {
                  unidentifiedMachines.push({
                    name: `${m.type_machine || ""} ${m.attribute_machine || ""} - ${m.model_machine || ""}`.trim(),
                    serial: m.serial_machine || "",
                    code: m.code_machine || "",
                    location_name: loc.location_name || "",
                  });
                }
              });
            });
          }
        } catch (e) {
          console.error("Error computing unidentified machines:", e);
        }

        const hasMislocations =
          Object.keys(sameDeptMislocations).length > 0 ||
          Object.keys(diffDeptMislocations).length > 0;
        const hasUnidentified = unidentifiedMachines.length > 0;

        if (hasMislocations || hasUnidentified) {
          // Tính tổng số lượng máy từng loại
          const sameDeptTotal = Object.values(sameDeptMislocations).reduce(
            (sum, group) => sum + group.count,
            0
          );
          const diffDeptTotal = Object.values(diffDeptMislocations).reduce(
            (sum, group) => sum + group.count,
            0
          );

          // 1. Thêm hàng tiêu đề đơn vị
          tableRows.push([
            dept.name_department,
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
          ]);

          // 2. Thêm các máy sai vị trí CÙNG đơn vị
          if (Object.keys(sameDeptMislocations).length > 0) {
            tableRows.push([
              "Các máy sai vị trí cùng đơn vị",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
            ]);

            Object.values(sameDeptMislocations).forEach((group) => {
              tableRows.push([
                stt++,
                group.name,
                group.serials.join(", "),
                "Máy",
                group.count,
                group.current_location,
                group.scanned_location,
                "Sai vị trí",
                "",
              ]);
            });
          }

          // 3. Thêm các máy sai vị trí KHÁC đơn vị
          if (Object.keys(diffDeptMislocations).length > 0) {
            tableRows.push([
              "Các máy sai vị trí khác đơn vị",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
            ]);

            Object.values(diffDeptMislocations).forEach((group) => {
              tableRows.push([
                stt++,
                group.name,
                group.serials.join(", "),
                "Máy",
                group.count,
                group.current_location,
                group.scanned_location,
                "Sai vị trí",
                "",
              ]);
            });
          }

          // 4. Thêm hàng thống kê SL máy sai vị trí cùng đơn vị
          if (Object.keys(sameDeptMislocations).length > 0) {
            tableRows.push([
              `Tổng SL máy sai vị trí cùng đơn vị ${dept.name_department}`,
              "",
              "",
              "",
              sameDeptTotal,
              "",
              "",
              "",
              "",
            ]);
          }

          // 5. Thêm hàng thống kê SL máy sai vị trí khác đơn vị
          if (Object.keys(diffDeptMislocations).length > 0) {
            tableRows.push([
              `Tổng SL máy sai vị trí khác đơn vị ${dept.name_department}`,
              "",
              "",
              "",
              diffDeptTotal,
              "",
              "",
              "",
              "",
            ]);
          }

          // 6. Thêm danh sách máy chưa xác định (có trong sổ sách nhưng chưa quét)
          if (hasUnidentified) {
            tableRows.push([
              "Các máy chưa xác định (chưa được quét)",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
            ]);

            unidentifiedMachines.forEach((m) => {
              tableRows.push([
                stt++,
                m.name,
                m.serial || m.code,
                "Máy",
                1,
                m.location_name,
                "",
                "Chưa xác định",
                "",
              ]);
            });

            tableRows.push([
              `Tổng SL máy chưa xác định ${dept.name_department}`,
              "",
              "",
              "",
              unidentifiedMachines.length,
              "",
              "",
              "",
              "",
            ]);
          }
        }
      });

      if (tableRows.length === 0) {
        tableRows.push([
          "",
          "Không có máy sai vị trí hoặc máy chưa xác định",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
        ]);
      }

      const externalPayload = {
        uid_proposal_type: "ead745eb-8499-46de-9740-ce14974f333b",
        ma_nv: ticket.ma_nv_creator || ma_nv_login,
        name_proposal_reality: `Phiếu kiểm kê ngày ${new Date(
          ticket.check_date
        ).toLocaleDateString("vi-VN")}`,
        id_department: "1-14",
        uid_reference_success:
          // "https://sveffmachine.vietlonghung.com.vn/api/tpm/api/test-proposals/callback",
          "http://192.168.1.149:8081/api/test-proposals/callback",
        id_reference_outside: uuid,
        group_people_flow: approvalFlowForDB.map(
          ({ status_text, ...rest }) => rest
        ),
        table: {
          columns: [
            "STT",
            "Tên thiết bị",
            "Số máy/Serial",
            "ĐVT",
            "SL",
            "Vị trí hiện tại",
            "Vị trí quét được",
            "Trạng thái",
            "Ghi chú",
          ],
          columnWidths: [2, 4, 3, 2, 2, 3, 3, 3, 4],
          rows: tableRows,
        },
      };

      try {
        console.log(
          "Sending to External API:",
          JSON.stringify(externalPayload, null, 2)
        );
        const externalResponse = await axios.post(
          // "https://servertienich.vietlonghung.com.vn/api/fw/create-proposal-reality-outdoor",
          "http://192.168.1.80:16002/api/fw/create-proposal-reality-outdoor",
          externalPayload
        );
        console.log("External API Response:", externalResponse.data);
      } catch (extError) {
        console.error("Error calling External API:", extError.message);
        if (extError.response?.data?.message) {
          console.error(
            "Error calling External API detail:",
            extError.response.data.message
          );
        }
        // Nếu gọi Fastwork lỗi thì rollback, KHÔNG gửi và không đổi trạng thái phiếu kiểm kê
        await connection.rollback();
        return res.status(500).json({
          success: false,
          message:
            "Lỗi khi gửi phiếu kiểm kê sang hệ thống Fastwork, phiếu chưa được gửi, vui lòng gửi lại.",
          error: extError.message,
        });
      }

      await connection.commit();
      return res.json({
        success: true,
        message: "Đã gửi phiếu kiểm kê đi duyệt",
      });
    } catch (error) {
      await connection.rollback();
      console.error("Error submitting inventory:", error);
      res.status(500).json({ success: false, message: error.message });
    } finally {
      connection.release();
    }
  }
);

// MARK: AUTO CREATE INVENTORY SCHEDULE
// Tự động tạo phiếu kiểm kê lúc 16:00 thứ 2-6 và 15:00 thứ 7 cho các đơn vị id_department 1,2,3,4,5

const AUTO_INVENTORY_DEPARTMENT_IDS = [2, 3, 4, 5];

async function autoCreateInventoryCheck() {
  const connection = await tpmConnection.getConnection();
  try {
    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const yyyy = vnNow.getFullYear();
    const mm = String(vnNow.getMonth() + 1).padStart(2, "0");
    const dd = String(vnNow.getDate()).padStart(2, "0");
    const checkDate = `${yyyy}-${mm}-${dd}`;

    const [existing] = await connection.query(
      `SELECT id_inventory_check FROM tb_inventory_check 
       WHERE DATE(check_date) = ? AND created_by = 795009 LIMIT 1`,
      [checkDate]
    );

    if (existing.length > 0) {
      console.log(
        `[AutoInventory] Đã có phiếu tự động cho ngày ${checkDate}. Bỏ qua.`
      );
      return;
    }
    await connection.beginTransaction();

    // Tạo master ticket
    const [result] = await connection.query(
      `INSERT INTO tb_inventory_check (check_date, status, note, created_by, updated_by) VALUES (?, 'draft', ?, ?, ?)`,
      [checkDate, "Phiếu tự động tạo theo lịch", 795009, 795009]
    );
    const inventoryId = result.insertId;

    for (const deptId of AUTO_INVENTORY_DEPARTMENT_IDS) {
      // Snapshot tổng số máy của đơn vị
      const [countRes] = await connection.query(
        `SELECT COUNT(m.id_machine) as total
         FROM tb_machine_location ml
         JOIN tb_location tl ON ml.id_location = tl.id_location
         JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))`,
        [deptId]
      );
      const snapshotCount = countRes[0]?.total || 0;

      // Snapshot theo từng vị trí
      const [locSnapshots] = await connection.query(
        `SELECT tl.uuid_location, COUNT(m.id_machine) as count
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
              AND m.current_status != 'liquidation'
              AND m.current_status != 'temporary'
              AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         WHERE tl.id_department = ?
         GROUP BY tl.id_location`,
        [deptId]
      );
      const locationSnapshotsMap = {};
      locSnapshots.forEach((l) => {
        locationSnapshotsMap[l.uuid_location] = l.count;
      });

      // Snapshot danh sách máy theo vị trí
      const [machinesByLocation] = await connection.query(
        `SELECT
          tl.uuid_location,
          tl.name_location,
          m.uuid_machine,
          m.code_machine,
          m.serial_machine,
          m.type_machine,
          m.model_machine,
          m.attribute_machine,
          m.RFID_machine,
          m.NFC_machine
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         ORDER BY tl.uuid_location, m.code_machine`,
        [deptId]
      );

      const machinesByLocationMap = {};
      machinesByLocation.forEach((row) => {
        if (!machinesByLocationMap[row.uuid_location]) {
          machinesByLocationMap[row.uuid_location] = {
            location_uuid: row.uuid_location,
            location_name: row.name_location,
            machines: [],
          };
        }
        if (row.uuid_machine) {
          machinesByLocationMap[row.uuid_location].machines.push({
            uuid_machine: row.uuid_machine,
            code_machine: row.code_machine,
            serial_machine: row.serial_machine,
            type_machine: row.type_machine,
            model_machine: row.model_machine,
            attribute_machine: row.attribute_machine,
            RFID_machine: row.RFID_machine,
            NFC_machine: row.NFC_machine,
          });
        }
      });

      const listBeforeScan = Object.values(machinesByLocationMap);
      const initialData = {
        snapshot_count: snapshotCount,
        location_snapshots: locationSnapshotsMap,
        locations: [],
      };

      await connection.query(
        `INSERT INTO tb_inventory_check_detail (id_inventory_check, id_department, created_by, updated_by, scanned_result, list_before_scan) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          inventoryId,
          deptId,
          795009,
          795009,
          JSON.stringify(initialData),
          JSON.stringify(listBeforeScan),
        ]
      );
    }

    await connection.commit();
    console.log(
      `[AutoInventory] Đã tự động tạo phiếu kiểm kê ngày ${checkDate} cho ${AUTO_INVENTORY_DEPARTMENT_IDS.length} đơn vị.`
    );
  } catch (error) {
    await connection.rollback();
    console.error("[AutoInventory] Lỗi khi tự động tạo phiếu kiểm kê:", error);
  } finally {
    connection.release();
  }
}

async function autoRefreshInventorySnapshot() {
  const connection = await tpmConnection.getConnection();
  try {
    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const yyyy = vnNow.getFullYear();
    const mm = String(vnNow.getMonth() + 1).padStart(2, "0");
    const dd = String(vnNow.getDate()).padStart(2, "0");
    const checkDate = `${yyyy}-${mm}-${dd}`;
    // Tìm tất cả phiếu kiểm kê hôm nay đang ở trạng thái draft (cả tự động lẫn thủ công)
    const [invRows] = await connection.query(
      `SELECT id_inventory_check
       FROM tb_inventory_check
       WHERE DATE(check_date) = ?
         AND status = 'draft'`,
      [checkDate]
    );
    if (invRows.length === 0) {
      console.log(
        `[AutoRefreshSnapshot] Không có phiếu kiểm kê hôm nay (${checkDate}) cần cập nhật.`
      );
      return;
    }
    console.log(
      `[AutoRefreshSnapshot] Tìm thấy ${invRows.length} phiếu kiểm kê ngày ${checkDate}, bắt đầu cập nhật...`
    );
    await connection.beginTransaction();
    let totalUpdatedDepts = 0;
    let totalUpdatedTickets = 0;
    for (const inv of invRows) {
      const idInventory = inv.id_inventory_check;
      // Lấy tất cả detail của phiếu (theo từng department)
      const [details] = await connection.query(
        `SELECT id_department, list_before_scan, scanned_result
         FROM tb_inventory_check_detail
         WHERE id_inventory_check = ?`,
        [idInventory]
      );
      if (details.length === 0) {
        console.log(
          `[AutoRefreshSnapshot] Phiếu #${idInventory} không có detail nào, bỏ qua.`
        );
        continue;
      }
      let updatedCount = 0;
      // Lấy vị trí hiện tại của TẤT CẢ máy (dùng để cập nhật current_location cho máy đã chuyển đơn vị)
      const [allMachineRows] = await connection.query(
        `SELECT m.uuid_machine, tl.name_location
         FROM tb_machine_location ml
         JOIN tb_location tl ON ml.id_location = tl.id_location
         JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE m.current_status != 'liquidation'
           AND m.current_status != 'temporary'`
      );
      const globalMachineLocMap = new Map();
      allMachineRows.forEach((r) => {
        if (r.uuid_machine)
          globalMachineLocMap.set(r.uuid_machine, r.name_location);
      });

      for (const detail of details) {
        const deptId = detail.id_department;
        // === 1. Lấy snapshot mới từ liveDB ===
        // Snapshot tổng số máy
        const [countRes] = await connection.query(
          `SELECT COUNT(m.id_machine) as total
         FROM tb_machine_location ml
         JOIN tb_location tl ON ml.id_location = tl.id_location
         JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))`,
          [deptId]
        );
        const newSnapshotCount = countRes[0]?.total || 0;
        // Snapshot theo từng vị trí
        const [locSnapshots] = await connection.query(
          `SELECT tl.uuid_location, COUNT(m.id_machine) as count
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
              AND m.current_status != 'liquidation'
              AND m.current_status != 'temporary'
              AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         WHERE tl.id_department = ?
         GROUP BY tl.id_location`,
          [deptId]
        );
        const newLocationSnapshotsMap = {};
        locSnapshots.forEach((l) => {
          newLocationSnapshotsMap[l.uuid_location] = l.count;
        });
        // Snapshot danh sách máy theo vị trí (list_before_scan mới)
        const [machinesByLocation] = await connection.query(
          `SELECT
          tl.uuid_location,
          tl.name_location,
          m.uuid_machine,
          m.code_machine,
          m.serial_machine,
          m.type_machine,
          m.model_machine,
          m.attribute_machine,
          m.RFID_machine,
          m.NFC_machine
         FROM tb_location tl
         LEFT JOIN tb_machine_location ml ON tl.id_location = ml.id_location
         LEFT JOIN tb_machine m ON ml.id_machine = m.id_machine
         WHERE tl.id_department = ?
           AND m.current_status != 'liquidation'
           AND m.current_status != 'temporary'
           AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return'))
         ORDER BY tl.uuid_location, m.code_machine`,
          [deptId]
        );
        const machinesByLocationMap = {};
        machinesByLocation.forEach((row) => {
          if (!machinesByLocationMap[row.uuid_location]) {
            machinesByLocationMap[row.uuid_location] = {
              location_uuid: row.uuid_location,
              location_name: row.name_location,
              machines: [],
            };
          }
          if (row.uuid_machine) {
            machinesByLocationMap[row.uuid_location].machines.push({
              uuid_machine: row.uuid_machine,
              code_machine: row.code_machine,
              serial_machine: row.serial_machine,
              type_machine: row.type_machine,
              model_machine: row.model_machine,
              attribute_machine: row.attribute_machine,
              RFID_machine: row.RFID_machine,
              NFC_machine: row.NFC_machine,
            });
          }
        });
        const newListBeforeScan = Object.values(machinesByLocationMap);
        // Tập uuid_machine có mặt trong list_before_scan mới (đúng đơn vị)
        const newSnapshotUuids = new Set();
        for (const loc of newListBeforeScan) {
          for (const m of loc.machines || []) {
            if (m.uuid_machine) newSnapshotUuids.add(m.uuid_machine);
          }
        }
        // Map: uuid_machine -> { location_uuid, location_name } từ snapshot mới
        const newSnapshotLocMap = new Map();
        for (const loc of newListBeforeScan) {
          for (const m of loc.machines || []) {
            if (m.uuid_machine) {
              newSnapshotLocMap.set(m.uuid_machine, {
                location_uuid: loc.location_uuid,
                location_name: loc.location_name,
              });
            }
          }
        }
        // === 2. Cập nhật scanned_result nếu có ===
        // Với mỗi máy đã quét trong scanned_result:
        //   - Nếu máy B từ x5 vào x2 đã bị đánh mislocation=1:
        //     + Nếu bây giờ máy B có trong snapshot mới (thuộc đúng đơn vị) và vị trí trong snapshot mới = vị trí đã quét -> reset mislocation=0
        //   - Cập nhật current_location theo snapshot mới
        let parsedScannedResult = null;
        try {
          parsedScannedResult =
            detail.scanned_result != null
              ? typeof detail.scanned_result === "string"
                ? JSON.parse(detail.scanned_result)
                : detail.scanned_result
              : null;
        } catch {
          parsedScannedResult = null;
        }
        if (
          parsedScannedResult &&
          typeof parsedScannedResult === "object" &&
          !Array.isArray(parsedScannedResult)
        ) {
          const locations = parsedScannedResult.locations || [];
          const updatedLocations = locations.map((loc) => {
            const updatedMachines = (loc.scanned_machine || [])
              .map((m) => {
                const uuid = m.uuid || m.uuid_machine;
                if (!uuid) return m;

                // Máy không xác định (NOT_FOUND_) -> giữ nguyên hoàn toàn
                if (typeof uuid === "string" && uuid.startsWith("NOT_FOUND_")) {
                  return m;
                }

                const inNewSnapshot = newSnapshotUuids.has(uuid);
                const newLocInfo = newSnapshotLocMap.get(uuid);

                if (!inNewSnapshot) {
                  // Máy KHÔNG có trong snapshot mới của đơn vị này
                  if (m.misdepartment === "0" || m.misdepartment === 0) {
                    // Trước đây thuộc đơn vị này, nay đã chuyển sang đơn vị khác
                    // -> cập nhật misdepartment=1 + mislocation=1
                    // -> tra globalMachineLocMap để lấy current_location thực tế mới
                    const actualLocation =
                      globalMachineLocMap.get(uuid) || m.current_location;
                    return {
                      ...m,
                      mislocation: "1",
                      misdepartment: "1",
                      current_location: actualLocation,
                    };
                  }

                  // Trước đây đã là máy khách (misdepartment=1), vẫn không thuộc đơn vị -> giữ nguyên
                  return m;
                }

                // Máy CÓ trong snapshot mới của đơn vị này -> misdepartment=0
                const newCurrentLocation =
                  newLocInfo?.location_name || m.current_location;
                const newLocUuid = newLocInfo?.location_uuid;
                // Recalculate mislocation: vị trí liveDB mới vs vị trí đang quét (loc.location_uuid)
                const newMislocation =
                  newLocUuid && loc.location_uuid
                    ? newLocUuid === loc.location_uuid
                      ? "0"
                      : "1"
                    : m.mislocation;
                return {
                  ...m,
                  current_location: newCurrentLocation,
                  mislocation: newMislocation,
                  misdepartment: "0",
                };
              })
              .filter(Boolean);

            return {
              ...loc,
              scanned_machine: updatedMachines,
            };
          });
          // Cập nhật snapshot_count và location_snapshots trong scanned_result
          parsedScannedResult = {
            ...parsedScannedResult,
            snapshot_count: newSnapshotCount,
            location_snapshots: newLocationSnapshotsMap,
            locations: updatedLocations,
          };
        } else if (parsedScannedResult === null) {
          // Chưa có scanned_result - chỉ tạo cấu trúc rỗng với snapshot mới
          parsedScannedResult = {
            snapshot_count: newSnapshotCount,
            location_snapshots: newLocationSnapshotsMap,
            locations: [],
          };
        }
        // === 3. Lưu vào DB ===
        await connection.query(
          `UPDATE tb_inventory_check_detail
           SET list_before_scan = ?,
             scanned_result = ?,
             updated_by = 795009,
             updated_at = CURRENT_TIMESTAMP
           WHERE id_inventory_check = ? AND id_department = ?`,
          [
            JSON.stringify(newListBeforeScan),
            JSON.stringify(parsedScannedResult),
            idInventory,
            deptId,
          ]
        );
        updatedCount++;
        totalUpdatedDepts++;
      } // end for detail
      totalUpdatedTickets++;
      console.log(
        `[AutoRefreshSnapshot] Phiếu #${idInventory}: đã cập nhật ${updatedCount} đơn vị.`
      );
    }
    await connection.commit();
    console.log(
      `[AutoRefreshSnapshot] Hoàn tất ngày ${checkDate}: cập nhật ${totalUpdatedTickets} phiếu, ${totalUpdatedDepts} đơn vị.`
    );
  } catch (error) {
    try {
      await connection.rollback();
    } catch {}
    console.error(
      "[AutoRefreshSnapshot] Lỗi khi làm mới snapshot kiểm kê:",
      error
    );
  } finally {
    connection.release();
  }
}
autoRefreshInventorySnapshot();

// async function autoCancelInternalTransfers() {
//   const connection = await tpmConnection.getConnection();
//   try {
//     await connection.beginTransaction();

//     const [pendingTransfers] = await connection.query(
//       `
//       SELECT id_machine_internal_transfer, approval_flow
//       FROM tb_machine_internal_transfer
//       WHERE status IN ('pending_confirmation', 'pending_approval')
//         AND transfer_date <= CURDATE()
//       `
//     );

//     if (!pendingTransfers || pendingTransfers.length === 0) {
//       await connection.commit();
//       console.log(
//         "[AutoCancelInternalTransfer] Không có phiếu điều chuyển nội bộ nào cần hủy."
//       );
//       return;
//     }

//     const systemCancelStep = {
//       ma_nv: "SYSTEM",
//       ten_nv: "Hệ thống",
//       step_flow: 999,
//       isFinalFlow: true,
//       status_text: "Hệ thống tự động hủy",
//       is_forward: 0,
//     };

//     for (const transfer of pendingTransfers) {
//       let currentFlow = [];
//       try {
//         currentFlow =
//           typeof transfer.approval_flow === "string"
//             ? JSON.parse(transfer.approval_flow)
//             : transfer.approval_flow || [];
//         if (!Array.isArray(currentFlow)) currentFlow = [];
//       } catch {
//         currentFlow = [];
//       }

//       const newFlow = [...currentFlow, systemCancelStep];

//       await connection.query(
//         `
//         UPDATE tb_machine_internal_transfer
//         SET status = 'cancelled',
//             approval_flow = ?,
//             updated_by = 795009,
//             updated_at = CURRENT_TIMESTAMP
//         WHERE id_machine_internal_transfer = ?
//         `,
//         [JSON.stringify(newFlow), transfer.id_machine_internal_transfer]
//       );
//     }

//     await connection.commit();
//     console.log(
//       `[AutoCancelInternalTransfer] Đã tự động hủy ${pendingTransfers.length} phiếu điều chuyển nội bộ hết hạn.`
//     );
//   } catch (error) {
//     await connection.rollback();
//     console.error(
//       "[AutoCancelInternalTransfer] Lỗi khi tự động hủy phiếu điều chuyển nội bộ:",
//       error
//     );
//   } finally {
//     connection.release();
//   }
// }

// 16:30 thứ 2-6 tạo phiếu kiểm kê tự động
cron.schedule("30 16 * * 1-5", autoCreateInventoryCheck, {
  timezone: "Asia/Ho_Chi_Minh",
});

// 15:00 thứ 7 tạo phiếu kiểm kê tự động
cron.schedule("00 15 * * 6", autoCreateInventoryCheck, {
  timezone: "Asia/Ho_Chi_Minh",
});

// // 16:29 thứ 2-6 huỷ phiếu điều chuyển
// cron.schedule("29 16 * * 1-5", autoCancelInternalTransfers, {
//   timezone: "Asia/Ho_Chi_Minh",
// });

// // 14:59 thứ 7 huỷ phiếu điều chuyển
// cron.schedule("59 14 * * 6", autoCancelInternalTransfers, {
//   timezone: "Asia/Ho_Chi_Minh",
// });

// 16:00-17:50 thứ 2-6 làm mới snapshot kiểm kê
cron.schedule("*/10 16-17 * * 1-5", autoRefreshInventorySnapshot, {
  timezone: "Asia/Ho_Chi_Minh",
});

// 13:00-16:50 thứ 7 làm mới snapshot kiểm kê
cron.schedule("*/10 13-16 * * 6", autoRefreshInventorySnapshot, {
  timezone: "Asia/Ho_Chi_Minh",
});

// MARK: MAINTENANCE SCHEDULE DETAIL

// Dọn dẹp các dòng lịch bảo dưỡng pending không còn hợp lệ (bị bỏ chọn nội dung hoặc bỏ chọn tháng)
async function cleanupObsoleteMaintenanceScheduleDetails() {
  try {
    const [result] = await tpmConnection.query(`
      DELETE msd FROM tb_maintenance_schedule_detail msd
      JOIN tb_machine m ON m.id_machine = msd.id_machine
      LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
      LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
      LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
        ON mcata.id_machine_type = mt.id_machine_type 
        AND mcata.id_machine_attribute <=> ma.id_machine_attribute
      LEFT JOIN tb_maintenance_schedule ms 
        ON ms.id_machine_type = mt.id_machine_type 
        AND ms.id_machine_attribute <=> ma.id_machine_attribute
      WHERE msd.status = 'pending'
        AND (
          ms.id_machine_type IS NULL 
          OR mcata.id_machine_type IS NULL
          OR (mcata.maintenance_content NOT LIKE '%: 1%' AND mcata.maintenance_content NOT LIKE '%:1%')
          OR (CASE msd.month
            WHEN 1 THEN ms.january
            WHEN 2 THEN ms.february
            WHEN 3 THEN ms.march
            WHEN 4 THEN ms.april
            WHEN 5 THEN ms.may
            WHEN 6 THEN ms.june
            WHEN 7 THEN ms.july
            WHEN 8 THEN ms.august
            WHEN 9 THEN ms.september
            WHEN 10 THEN ms.october
            WHEN 11 THEN ms.november
            WHEN 12 THEN ms.december
            ELSE 0
          END) != 1
        )
    `);
    if (result.affectedRows > 0) {
      console.log(
        `[CleanupMaintenanceSchedule] Đã dọn dẹp ${result.affectedRows} dòng lịch bảo dưỡng pending không còn hợp lệ.`
      );
    }
    return result.affectedRows;
  } catch (error) {
    console.error(
      "[CleanupMaintenanceSchedule] Lỗi khi dọn dẹp lịch bảo dưỡng không hợp lệ:",
      error
    );
    return 0;
  }
}

const MONTH_COLUMNS = [
  { col: "january", num: 1 },
  { col: "february", num: 2 },
  { col: "march", num: 3 },
  { col: "april", num: 4 },
  { col: "may", num: 5 },
  { col: "june", num: 6 },
  { col: "july", num: 7 },
  { col: "august", num: 8 },
  { col: "september", num: 9 },
  { col: "october", num: 10 },
  { col: "november", num: 11 },
  { col: "december", num: 12 },
];

async function autoCreateMaintenanceScheduleDetail() {
  await cleanupObsoleteMaintenanceScheduleDetails();
  const connection = await tpmConnection.getConnection();
  try {
    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const currentYear = vnNow.getFullYear();

    // Lấy các cặp (id_machine, month) đã có lịch trong năm này — per-(machine,month) idempotent
    // Máy đã có tháng X → bỏ qua tháng X, tháng mới vẫn được tạo bình thường
    const [existingRows] = await connection.query(
      `SELECT DISTINCT id_machine, month FROM tb_maintenance_schedule_detail WHERE year = ?`,
      [currentYear]
    );
    const existingMonthsByMachine = new Map();
    for (const row of existingRows) {
      if (!existingMonthsByMachine.has(row.id_machine)) {
        existingMonthsByMachine.set(row.id_machine, new Set());
      }
      existingMonthsByMachine.get(row.id_machine).add(row.month);
    }

    // Lấy ngày nghỉ lễ, Tết, chủ nhật năm hiện tại từ MSSQL eGMF
    // holidaysByMonth: Map<month(1-12), Set<dayNumber>>
    const holidaysByMonth = new Map();
    try {
      if (!higmfConnection.connected) {
        await higmfConnection.connect();
      }
      const holidayResult = await higmfConnection.request().query(`
        SELECT NgayThang FROM [dbo].[Lib_NgayNghi_ChiTiet]
        WHERE NgayThang IS NOT NULL
          AND YEAR(NgayThang) = ${currentYear}
      `);
      for (const row of holidayResult.recordset) {
        const d = new Date(row.NgayThang);
        const m = d.getMonth() + 1;
        const day = d.getDate();
        if (!holidaysByMonth.has(m)) holidaysByMonth.set(m, new Set());
        holidaysByMonth.get(m).add(day);
      }
      console.log(
        `[AutoMaintenanceSchedule] Lấy ${holidayResult.recordset.length} ngày nghỉ từ eGMF cho năm ${currentYear}.`
      );
    } catch (err) {
      console.warn(
        "[AutoMaintenanceSchedule] Không thể lấy ngày nghỉ từ eGMF, tiếp tục không trừ ngày nghỉ:",
        err.message
      );
    }

    // Lấy danh sách máy có nội dung bảo dưỡng và lịch bảo dưỡng
    // Thêm id_machine_type, id_machine_attribute để nhóm theo lịch
    const [machines] = await connection.query(`
      SELECT
        m.id_machine,
        m.created_at,
        mt.id_machine_type,
        mt.name_machine_type,
        ma.id_machine_attribute,
        ma.name_machine_attribute,
        mcata.maintenance_content,
        ms.january, ms.february, ms.march, ms.april, ms.may, ms.june,
        ms.july, ms.august, ms.september, ms.october, ms.november, ms.december
      FROM tb_machine m
      LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
      LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = m.attribute_machine
      LEFT JOIN tb_maintenance_content_machine_type_attribute mcata
        ON mcata.id_machine_type = mt.id_machine_type
        AND mcata.id_machine_attribute <=> ma.id_machine_attribute
      LEFT JOIN tb_maintenance_schedule ms
        ON ms.id_machine_type = mt.id_machine_type
        AND ms.id_machine_attribute <=> ma.id_machine_attribute
      WHERE (m.type_machine IS NOT NULL AND m.type_machine != '')
        AND m.current_status NOT IN ('liquidation', 'temporary')
        AND (
          m.is_borrowed_or_rented_or_borrowed_out IS NULL
          OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return','borrowed_out')
        )
        AND mcata.id_machine_type IS NOT NULL
        AND ms.id_machine_type IS NOT NULL
    `);

    if (!machines || machines.length === 0) {
      const msg = "Không có máy nào đủ điều kiện tạo lịch bảo dưỡng.";
      console.log(`[AutoMaintenanceSchedule] ${msg}`);
      return {
        success: true,
        year: currentYear,
        inserted: 0,
        messages: [msg],
        pass1: [],
        pass2: [],
      };
    }

    // Helper: phân chia danh sách máy vào các ngày làm việc của MỘT QUÝ
    // (chỉ tính các tháng được chọn trong quý đó)
    const distributeToQuarterWorkingDays = (
      machinesInQuarter,
      selectedMonthsInQuarter,
      maintenanceContent
    ) => {
      // Gộp ngày làm việc của tất cả tháng được chọn trong quý
      // workingSlots: mỗi phần tử là { month, day }
      const workingSlots = [];
      for (const monthNum of selectedMonthsInQuarter) {
        const totalDays = new Date(currentYear, monthNum, 0).getDate();
        const holidays = holidaysByMonth.get(monthNum) ?? new Set();
        for (let d = 1; d <= totalDays; d++) {
          const dateCheck = new Date(currentYear, monthNum - 1, d);
          const isSunday = dateCheck.getDay() === 0;
          if (!holidays.has(d) && !isSunday) {
            workingSlots.push({ month: monthNum, day: d, assignedCount: 0 });
          }
        }
      }
      const D = workingSlots.length;
      if (D === 0) return [];

      // Map each machine to its creation date value YYYYMMDD and preferred month in this quarter
      const machinesWithMeta = machinesInQuarter.map((m) => {
        let createdDateVal = 0; // 0 means no constraint (created in past year or null)
        let prefMonth = null;

        let createdYear = null;
        let createdMonth = null;
        let createdDay = null;

        if (m.created_at) {
          const createdDate = new Date(m.created_at);
          const vnCreated = new Date(
            createdDate.toLocaleString("en-US", {
              timeZone: "Asia/Ho_Chi_Minh",
            })
          );
          createdYear = vnCreated.getFullYear();
          createdMonth = vnCreated.getMonth() + 1;
          createdDay = vnCreated.getDate();

          if (createdYear === currentYear) {
            createdDateVal =
              createdYear * 10000 + createdMonth * 100 + createdDay;
          } else if (createdYear > currentYear) {
            createdDateVal = 99999999;
          }
        }

        if (selectedMonthsInQuarter.length > 0) {
          const firstMonth = selectedMonthsInQuarter[0];
          const q = Math.ceil(firstMonth / 3);

          let offset;
          if (createdYear === currentYear) {
            // New machines created in current year: align offset with creation month
            offset = (createdMonth - 1) % 3;
          } else {
            // Old machines or null created_at: use machine ID to distribute offset evenly
            offset = m.id_machine % 3;
          }
          prefMonth = (q - 1) * 3 + 1 + offset;
        }

        return { machine: m, createdDateVal, prefMonth };
      });

      // Sort machines by createdDateVal descending (most constrained/latest created comes first)
      machinesWithMeta.sort((a, b) => b.createdDateVal - a.createdDateVal);

      const result = [];
      for (const { machine, createdDateVal, prefMonth } of machinesWithMeta) {
        // Find all working slots where slot's dateVal >= machine's createdDateVal
        // AND if prefMonth is in selectedMonthsInQuarter, slot.month === prefMonth
        const hasPrefMonth =
          prefMonth && selectedMonthsInQuarter.includes(prefMonth);

        let bestSlot = null;
        for (const slot of workingSlots) {
          const slotDateVal = currentYear * 10000 + slot.month * 100 + slot.day;
          if (slotDateVal >= createdDateVal) {
            if (!hasPrefMonth || slot.month === prefMonth) {
              if (!bestSlot || slot.assignedCount < bestSlot.assignedCount) {
                bestSlot = slot;
              }
            }
          }
        }

        // Fallback: if no slot in preferred month (e.g. all slots full), relax constraint
        if (!bestSlot && hasPrefMonth) {
          for (const slot of workingSlots) {
            const slotDateVal =
              currentYear * 10000 + slot.month * 100 + slot.day;
            if (slotDateVal >= createdDateVal) {
              if (!bestSlot || slot.assignedCount < bestSlot.assignedCount) {
                bestSlot = slot;
              }
            }
          }
        }

        if (bestSlot) {
          bestSlot.assignedCount++;
          result.push([
            machine.id_machine,
            currentYear,
            bestSlot.month,
            bestSlot.day,
            maintenanceContent,
          ]);
        }
      }
      return result;
    };

    // Bảng quý → danh sách tháng
    const QUARTERS = [
      { q: 1, months: [1, 2, 3] },
      { q: 2, months: [4, 5, 6] },
      { q: 3, months: [7, 8, 9] },
      { q: 4, months: [10, 11, 12] },
    ];

    // Helper: build group metadata từ danh sách máy
    const buildGroups = (machineList) => {
      const groups = new Map();
      for (const machine of machineList) {
        const key = `${machine.id_machine_type}_${machine.id_machine_attribute ?? "null"}`;
        if (!groups.has(key)) {
          const monthFlags = {};
          for (const { col, num } of MONTH_COLUMNS) {
            monthFlags[num] = !!machine[col];
          }
          const rawContent = machine.maintenance_content;
          let maintenanceContent = null;
          if (rawContent != null) {
            const contentObj =
              typeof rawContent === "string"
                ? JSON.parse(rawContent)
                : rawContent;
            const filtered = Object.entries(contentObj)
              .filter(([, val]) => val === 1)
              .map(([name]) => ({
                name,
                is_check: 0,
                checked_by: null,
                checked_at: null,
              }));
            maintenanceContent =
              filtered.length > 0 ? JSON.stringify(filtered) : null;
          }
          const groupLabel = machine.name_machine_attribute
            ? `${machine.name_machine_type} ${machine.name_machine_attribute}`
            : machine.name_machine_type;
          groups.set(key, {
            monthFlags,
            maintenanceContent,
            groupLabel,
            machinesInGroup: [],
          });
        }
        groups.get(key).machinesInGroup.push(machine);
      }
      return groups;
    };

    // ── Pass 1: Máy hoàn toàn mới (chưa có record nào trong năm này) ──────────
    // Hành vi giống code cũ: xử lý tất cả các tháng được cấu hình
    const newMachines = machines.filter(
      (m) => !existingMonthsByMachine.has(m.id_machine)
    );
    const existingMachines = machines.filter((m) =>
      existingMonthsByMachine.has(m.id_machine)
    );

    const rows = [];
    const pass1ActiveGroups = [];

    if (newMachines.length > 0) {
      if (existingMachines.length > 0) {
        console.log(
          `[AutoMaintenanceSchedule] Bỏ qua ${existingMachines.length} máy đã có lịch, xử lý ${newMachines.length} máy mới.`
        );
      }
      const newGroups = buildGroups(newMachines);
      for (const group of newGroups.values()) {
        const { monthFlags, maintenanceContent, groupLabel, machinesInGroup } =
          group;
        if (machinesInGroup.length === 0) continue;
        const rowsBefore = rows.length;
        const quarterDescs = [];
        for (const { q, months } of QUARTERS) {
          const selected = months.filter((m) => monthFlags[m]);
          if (selected.length === 0) continue;

          // Filter machines in this group that were created in or before this quarter
          const machinesForQuarter = machinesInGroup.filter((m) => {
            if (!m.created_at) return true;
            const createdDate = new Date(m.created_at);
            const vnCreated = new Date(
              createdDate.toLocaleString("en-US", {
                timeZone: "Asia/Ho_Chi_Minh",
              })
            );
            const createdYear = vnCreated.getFullYear();
            if (createdYear < currentYear) return true;
            if (createdYear > currentYear) return false;
            const createdMonth = vnCreated.getMonth() + 1;
            return createdMonth <= Math.max(...selected);
          });

          if (machinesForQuarter.length === 0) continue;

          rows.push(
            ...distributeToQuarterWorkingDays(
              machinesForQuarter,
              selected,
              maintenanceContent
            )
          );
          quarterDescs.push(`Q${q} (tháng ${selected.join(",")})`);
        }
        if (rows.length > rowsBefore) {
          pass1ActiveGroups.push({
            groupLabel,
            machineCount: machinesInGroup.length,
            activeQuarters: quarterDescs.join(" + "),
          });
        }
      }
    }

    // ── Pass 2: Máy đã có record nhưng có tháng mới được thêm vào ─────────────
    // Xử lý riêng, không ảnh hưởng log của Pass 1
    const pass2ActiveGroups = [];

    if (existingMachines.length > 0) {
      const existingGroups = buildGroups(existingMachines);
      for (const group of existingGroups.values()) {
        const { monthFlags, maintenanceContent, groupLabel, machinesInGroup } =
          group;
        if (machinesInGroup.length === 0) continue;
        const newQuarterDescs = [];
        for (const { q, months } of QUARTERS) {
          const selected = months.filter((m) => monthFlags[m]);
          if (selected.length === 0) continue;

          // Filter machines in this group that were created in or before this quarter
          const machinesForQuarter = machinesInGroup.filter((m) => {
            if (!m.created_at) return true;
            const createdDate = new Date(m.created_at);
            const vnCreated = new Date(
              createdDate.toLocaleString("en-US", {
                timeZone: "Asia/Ho_Chi_Minh",
              })
            );
            const createdYear = vnCreated.getFullYear();
            if (createdYear < currentYear) return true;
            if (createdYear > currentYear) return false;
            const createdMonth = vnCreated.getMonth() + 1;
            return createdMonth <= Math.max(...selected);
          });

          if (machinesForQuarter.length === 0) continue;

          // Idempotent ở mức (máy, quý): chỉ chia lịch cho máy CHƯA có record
          // ở bất kỳ tháng nào của quý này. Máy đã có phiếu trong quý giữ nguyên,
          // không bị chia lại — và không chặn các máy khác cùng nhóm.
          const machinesMissingQuarter = machinesForQuarter.filter((m) => {
            const set = existingMonthsByMachine.get(m.id_machine);
            if (!set) return true;
            return months.every((month) => !set.has(month));
          });
          if (machinesMissingQuarter.length === 0) continue;
          rows.push(
            ...distributeToQuarterWorkingDays(
              machinesMissingQuarter,
              selected,
              maintenanceContent
            )
          );
          newQuarterDescs.push(
            `Q${q} (tháng ${selected.join(",")}: ${machinesMissingQuarter.length} máy)`
          );
        }
        if (newQuarterDescs.length > 0) {
          pass2ActiveGroups.push({
            groupLabel,
            machineCount: machinesInGroup.length,
            newQuarters: newQuarterDescs.join(" + "),
          });
        }
      }
    }

    const messages = [];

    if (rows.length === 0) {
      const msg = `Tất cả lịch bảo dưỡng cho năm ${currentYear} đã được tạo đầy đủ. Bỏ qua.`;
      console.log(`[AutoMaintenanceSchedule] ${msg}`);
      return {
        success: true,
        year: currentYear,
        inserted: 0,
        messages: [msg],
        pass1: [],
        pass2: [],
      };
    }

    await connection.beginTransaction();
    const [insertResult] = await connection.query(
      `INSERT IGNORE INTO tb_maintenance_schedule_detail
         (id_machine, year, month, day, maintenance_content_detail)
       VALUES ?`,
      [rows]
    );
    await connection.commit();

    const actualInserted = insertResult.affectedRows;

    if (pass1ActiveGroups.length > 0) {
      const msg = `Đã tạo ${actualInserted} dòng lịch bảo dưỡng cho năm ${currentYear} cho các loại máy: ${pass1ActiveGroups.map((g) => `\n ● ${g.groupLabel} (${g.machineCount} máy x ${g.activeQuarters})`).join("; ")}.`;
      console.log(`[AutoMaintenanceSchedule] ${msg}`);
      messages.push(msg);
    }
    if (pass2ActiveGroups.length > 0) {
      const msg = `Thêm ${actualInserted} dòng lịch bảo dưỡng mới cho năm ${currentYear}: ${pass2ActiveGroups.map((g) => `\n ● ${g.groupLabel} (${g.machineCount} máy x ${g.newQuarters})`).join("; ")}.`;
      console.log(`[AutoMaintenanceSchedule] ${msg}`);
      messages.push(msg);
    }

    return {
      success: true,
      year: currentYear,
      inserted: actualInserted,
      messages,
      pass1: pass1ActiveGroups,
      pass2: pass2ActiveGroups,
    };
  } catch (error) {
    await connection.rollback();
    console.error(
      "[AutoMaintenanceSchedule] Lỗi khi tự động tạo lịch bảo dưỡng:",
      error
    );
    return {
      success: false,
      message: error.message,
    };
  } finally {
    connection.release();
  }
}
autoCreateMaintenanceScheduleDetail();

// POST /api/admin/auto-create-maintenance-schedule — Trigger thủ công
app.post(
  "/api/admin/auto-create-maintenance-schedule",
  authenticateToken,
  async (req, res) => {
    try {
      const result = await autoCreateMaintenanceScheduleDetail();
      if (!result?.success) {
        return res.status(500).json({
          success: false,
          message: result?.message || "Có lỗi khi tạo lịch bảo dưỡng",
        });
      }
      res.json(result);
    } catch (error) {
      console.error("API error:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// Phân bổ lại máy chưa bảo dưỡng (pending) từ các ngày đã qua trong tháng vào các ngày làm việc còn lại
async function autoRedistributeOverdueMaintenanceInMonth() {
  await cleanupObsoleteMaintenanceScheduleDetails();
  const connection = await tpmConnection.getConnection();
  try {
    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const currentYear = vnNow.getFullYear();
    const currentMonth = vnNow.getMonth() + 1;
    const today = vnNow.getDate();
    const totalDays = new Date(currentYear, currentMonth, 0).getDate();

    const holidaysByMonth = new Map();
    try {
      if (!higmfConnection.connected) {
        await higmfConnection.connect();
      }
      const holidayResult = await higmfConnection.request().query(`
        SELECT NgayThang FROM [dbo].[Lib_NgayNghi_ChiTiet]
        WHERE NgayThang IS NOT NULL
          AND YEAR(NgayThang) = ${currentYear}
      `);
      for (const row of holidayResult.recordset) {
        const d = new Date(row.NgayThang);
        const m = d.getMonth() + 1;
        const day = d.getDate();
        if (!holidaysByMonth.has(m)) holidaysByMonth.set(m, new Set());
        holidaysByMonth.get(m).add(day);
      }
    } catch (err) {
      console.warn(
        "[RedistributeMaintenance] Không thể lấy ngày nghỉ từ eGMF, tiếp tục không trừ ngày nghỉ:",
        err.message
      );
    }

    const holidays = holidaysByMonth.get(currentMonth) ?? new Set();
    const availableDays = [];
    for (let d = today; d <= totalDays; d++) {
      const dateCheck = new Date(currentYear, currentMonth - 1, d);
      const isSunday = dateCheck.getDay() === 0;
      if (!holidays.has(d) && !isSunday) availableDays.push(d);
    }

    if (availableDays.length === 0) {
      const msg = `Tháng ${currentMonth}/${currentYear}: không còn ngày làm việc để phân bổ.`;
      console.log(`[RedistributeMaintenance] ${msg}`);
      return {
        success: true,
        year: currentYear,
        month: currentMonth,
        moved: 0,
        messages: [msg],
      };
    }

    const [overdueRows] = await connection.query(
      `SELECT msd.id_maintenance_schedule_detail, msd.id_machine, msd.day
       FROM tb_maintenance_schedule_detail msd
       JOIN tb_machine m ON m.id_machine = msd.id_machine
       LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
       LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
       LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
         ON mcata.id_machine_type = mt.id_machine_type 
         AND mcata.id_machine_attribute <=> ma.id_machine_attribute
       LEFT JOIN tb_maintenance_schedule ms 
         ON ms.id_machine_type = mt.id_machine_type 
         AND ms.id_machine_attribute <=> ma.id_machine_attribute
       WHERE msd.year = ? AND msd.month = ? AND msd.day < ? AND msd.status = 'pending'
         AND m.current_status NOT IN ('liquidation', 'temporary')
         AND (
           m.is_borrowed_or_rented_or_borrowed_out IS NULL
           OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return', 'borrowed_out')
         )
         AND ms.id_machine_type IS NOT NULL
         AND mcata.id_machine_type IS NOT NULL
         AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
         AND (CASE msd.month
           WHEN 1 THEN ms.january
           WHEN 2 THEN ms.february
           WHEN 3 THEN ms.march
           WHEN 4 THEN ms.april
           WHEN 5 THEN ms.may
           WHEN 6 THEN ms.june
           WHEN 7 THEN ms.july
           WHEN 8 THEN ms.august
           WHEN 9 THEN ms.september
           WHEN 10 THEN ms.october
           WHEN 11 THEN ms.november
           WHEN 12 THEN ms.december
           ELSE 0
         END) = 1
       ORDER BY msd.day ASC, msd.id_machine ASC`,
      [currentYear, currentMonth, today]
    );

    if (!overdueRows.length) {
      const msg = `Tháng ${currentMonth}/${currentYear}: không có máy quá hạn cần điều chỉnh.`;
      console.log(`[RedistributeMaintenance] ${msg}`);
      return {
        success: true,
        year: currentYear,
        month: currentMonth,
        moved: 0,
        messages: [msg],
      };
    }

    const [existingInMonth] = await connection.query(
      `SELECT id_maintenance_schedule_detail, id_machine, day
       FROM tb_maintenance_schedule_detail
       WHERE year = ? AND month = ?`,
      [currentYear, currentMonth]
    );
    const dayByMachine = new Map();
    for (const row of existingInMonth) {
      if (!dayByMachine.has(row.id_machine)) {
        dayByMachine.set(row.id_machine, new Map());
      }
      dayByMachine
        .get(row.id_machine)
        .set(row.day, row.id_maintenance_schedule_detail);
    }

    const isDayFreeForMachine = (idMachine, day, excludeDetailId) => {
      const slots = dayByMachine.get(idMachine);
      if (!slots) return true;
      const existingId = slots.get(day);
      return !existingId || existingId === excludeDetailId;
    };

    const pickTargetDay = (idMachine, preferredDay, excludeDetailId) => {
      if (isDayFreeForMachine(idMachine, preferredDay, excludeDetailId)) {
        return preferredDay;
      }
      for (const d of availableDays) {
        if (isDayFreeForMachine(idMachine, d, excludeDetailId)) return d;
      }
      return null;
    };

    // Công thức chia đều giống autoCreateMaintenanceScheduleDetail
    const D = availableDays.length;
    const N = overdueRows.length;
    const a = Math.floor(N / D);
    const b = N % D;
    const assignments = [];
    let idx = 0;
    const skipped = [];

    for (let wi = 0; wi < D; wi++) {
      const preferredDay = availableDays[wi];
      const count = wi < b ? a + 1 : a;
      for (let i = 0; i < count; i++) {
        const row = overdueRows[idx];
        const detailId = row.id_maintenance_schedule_detail;
        const targetDay = pickTargetDay(row.id_machine, preferredDay, detailId);
        if (targetDay == null) {
          skipped.push({
            id_machine: row.id_machine,
            oldDay: row.day,
          });
          idx++;
          continue;
        }
        assignments.push({
          id: detailId,
          id_machine: row.id_machine,
          oldDay: row.day,
          newDay: targetDay,
        });
        dayByMachine.get(row.id_machine).delete(row.day);
        dayByMachine.get(row.id_machine).set(targetDay, detailId);
        idx++;
      }
    }

    const needsUpdate = assignments.filter(
      (item) => item.oldDay !== item.newDay
    );
    if (needsUpdate.length === 0) {
      const msg = `Tháng ${currentMonth}/${currentYear}: lịch quá hạn đã đúng vị trí, không cần điều chỉnh.`;
      console.log(`[RedistributeMaintenance] ${msg}`);
      return {
        success: true,
        year: currentYear,
        month: currentMonth,
        moved: 0,
        skipped: skipped.length,
        messages: [msg],
      };
    }

    await connection.beginTransaction();
    for (const item of needsUpdate) {
      await connection.query(
        `UPDATE tb_maintenance_schedule_detail
         SET day = ?
         WHERE id_maintenance_schedule_detail = ?`,
        [10000 + item.id, item.id]
      );
    }
    for (const item of needsUpdate) {
      await connection.query(
        `UPDATE tb_maintenance_schedule_detail
         SET day = ?
         WHERE id_maintenance_schedule_detail = ?`,
        [item.newDay, item.id]
      );
    }
    await connection.commit();

    const msg = `Tháng ${currentMonth}/${currentYear}: đã chuyển ${needsUpdate.length}/${overdueRows.length} máy quá hạn vào ${availableDays.length} ngày làm việc còn lại (${availableDays[0]}–${availableDays[availableDays.length - 1]}).`;
    console.log(`[RedistributeMaintenance] ${msg}`);
    if (skipped.length > 0) {
      console.warn(
        `[RedistributeMaintenance] Bỏ qua ${skipped.length} máy do không còn slot trống trong tháng.`
      );
    }

    return {
      success: true,
      year: currentYear,
      month: currentMonth,
      moved: needsUpdate.length,
      totalOverdue: overdueRows.length,
      availableDays,
      skipped: skipped.length,
      messages: [msg],
    };
  } catch (error) {
    await connection.rollback();
    console.error(
      "[RedistributeMaintenance] Lỗi khi điều chỉnh lịch bảo dưỡng:",
      error
    );
    return {
      success: false,
      message: error.message,
    };
  } finally {
    connection.release();
  }
}
autoRedistributeOverdueMaintenanceInMonth();

// POST /api/admin/redistribute-overdue-maintenance — Điều chỉnh lịch quá hạn trong tháng (trigger thủ công)
app.post(
  "/api/admin/redistribute-overdue-maintenance",
  authenticateToken,
  async (req, res) => {
    try {
      const result = await autoRedistributeOverdueMaintenanceInMonth();
      if (!result?.success) {
        return res.status(500).json({
          success: false,
          message: result?.message || "Có lỗi khi điều chỉnh lịch bảo dưỡng",
        });
      }
      res.json(result);
    } catch (error) {
      console.error("API error:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// mỗi 30 phút tạo lịch bảo dưỡng cho các máy mới hoặc có tháng mới được cấu hình trong năm hiện tại
cron.schedule("*/30 * * * 1-6", autoCreateMaintenanceScheduleDetail, {
  timezone: "Asia/Ho_Chi_Minh",
});

// 0h thứ 2-7 sắp xếp lại các máy chưa bảo dưỡng trong tháng vào các ngày làm việc còn lại của tháng đó
cron.schedule("00 00 * * 1-6", autoRedistributeOverdueMaintenanceInMonth, {
  timezone: "Asia/Ho_Chi_Minh",
});

// GET /api/maintenance-schedule-detail — Lịch bảo dưỡng chi tiết theo năm/tháng
app.get("/api/maintenance-schedule-detail", async (req, res) => {
  try {
    const { year, month, include_inactive } = req.query;

    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const targetYear = year ? parseInt(year) : vnNow.getFullYear();
    const targetMonth = month ? parseInt(month) : null;

    let whereClause = `msd.year = ?`;
    const params = [targetYear];

    if (targetMonth) {
      whereClause += ` AND msd.month = ?`;
      params.push(targetMonth);
    }

    if (include_inactive !== "true") {
      whereClause += ` AND m.current_status NOT IN ('liquidation', 'temporary')`;
      whereClause += ` AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return', 'borrowed_out'))`;
    }

    const [rows] = await tpmConnection.query(
      `SELECT
        msd.id_maintenance_schedule_detail,
        msd.uuid_maintenance_schedule_detail,
        msd.id_machine,
        msd.year,
        msd.month,
        msd.day,
        msd.maintenance_content_detail,
        msd.maintenance_breakdown_detail,
        msd.attached_file,
        msd.status,
        m.uuid_machine,
        m.code_machine,
        m.type_machine,
        m.attribute_machine,
        m.model_machine,
        m.manufacturer,
        m.supplier,
        m.serial_machine,
        m.RFID_machine,
        m.NFC_machine,
        m.current_status,
        m.is_borrowed_or_rented_or_borrowed_out,
        m.power,
        m.pressure,
        m.voltage,
        m.air_volume,
        m.price,
        m.note,
        DATE_FORMAT(m.date_of_use, '%d/%m/%Y') AS date_of_use,
        l.name_location,
        d.name_department
      FROM tb_maintenance_schedule_detail msd
      LEFT JOIN tb_machine m ON m.id_machine = msd.id_machine
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location l ON l.id_location = ml.id_location
      LEFT JOIN tb_department d ON d.id_department = l.id_department
      LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
      LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
      LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
        ON mcata.id_machine_type = mt.id_machine_type 
        AND mcata.id_machine_attribute <=> ma.id_machine_attribute
      LEFT JOIN tb_maintenance_schedule ms 
        ON ms.id_machine_type = mt.id_machine_type 
        AND ms.id_machine_attribute <=> ma.id_machine_attribute
      WHERE ${whereClause}
        AND (
          msd.status != 'pending'
          OR (
            ms.id_machine_type IS NOT NULL
            AND mcata.id_machine_type IS NOT NULL
            AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
            AND (CASE msd.month
              WHEN 1 THEN ms.january
              WHEN 2 THEN ms.february
              WHEN 3 THEN ms.march
              WHEN 4 THEN ms.april
              WHEN 5 THEN ms.may
              WHEN 6 THEN ms.june
              WHEN 7 THEN ms.july
              WHEN 8 THEN ms.august
              WHEN 9 THEN ms.september
              WHEN 10 THEN ms.october
              WHEN 11 THEN ms.november
              WHEN 12 THEN ms.december
              ELSE 0
            END) = 1
          )
        )
      ORDER BY msd.month, msd.day, m.type_machine, m.attribute_machine`,
      params
    );

    await resolveBreakdownUsers(rows);

    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("Error fetching maintenance schedule detail:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/maintenance-schedule-detail/:uuid/status — Cập nhật trạng thái lịch bảo dưỡng
app.put(
  "/api/maintenance-schedule-detail/:uuid/status",
  authenticateToken,
  upload.array("attachments"),
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const { status } = req.body;
      const updatedBy = req.user?.id || null;

      if (!["pending", "completed", "confirm_completed"].includes(status)) {
        return res
          .status(400)
          .json({ success: false, message: "Trạng thái không hợp lệ" });
      }

      // confirm_completed chỉ admin mới được duyệt
      if (status === "confirm_completed") {
        const [perms] = await tpmConnection.query(
          `SELECT p.name_permission
           FROM tb_user_permission up
           JOIN tb_permission p ON up.id_permission = p.id_permission
           WHERE up.id_nhan_vien = ?`,
          [updatedBy]
        );
        const isAdmin = perms.some((p) => p.name_permission === "admin");
        if (!isAdmin) {
          return res.status(403).json({
            success: false,
            message: "Chỉ admin mới được duyệt hoàn thành.",
          });
        }
      }

      // Lấy JSON + attached_file hiện tại
      const [[row]] = await tpmConnection.query(
        `SELECT maintenance_content_detail, attached_file
         FROM tb_maintenance_schedule_detail
         WHERE uuid_maintenance_schedule_detail = ?`,
        [uuid]
      );
      if (!row) {
        return res
          .status(404)
          .json({ success: false, message: "Không tìm thấy bản ghi" });
      }

      // Xử lý attached_file theo status
      let newAttachedFile = row.attached_file ?? null;

      if (status === "completed") {
        // Upload files mới (nếu có)
        let uploadedString = null;
        if (req.files && req.files.length > 0) {
          const uploadPromises = req.files.map((file) =>
            uploadFileToDrive(file)
          );
          const fileInfos = await Promise.all(uploadPromises);
          const pairs = fileInfos
            .filter((fi) => fi && fi.link)
            .map((fi) => `${fi.name}|${fi.link}`);
          if (pairs.length > 0) uploadedString = pairs.join("; ");
        }

        // Bắt buộc phải có ảnh minh chứng để hoàn thành — append vào ảnh cũ
        // (không ghi đè để giữ lại lịch sử ảnh đã upload trước đó, nếu có)
        if (uploadedString) {
          newAttachedFile = newAttachedFile
            ? `${newAttachedFile}; ${uploadedString}`
            : uploadedString;
        } else if (!newAttachedFile) {
          return res.status(400).json({
            success: false,
            message:
              "Phải có ảnh minh chứng mới được đánh dấu hoàn thành bảo dưỡng.",
          });
        }
      } else if (status === "confirm_completed") {
        // Admin duyệt hoàn thành — giữ nguyên ảnh minh chứng, không xoá
        newAttachedFile = row.attached_file ?? null;
      } else {
        // status === "pending": xoá ảnh minh chứng trên Drive trước, rồi clear field
        // (lần hoàn thành sau bắt buộc upload mới)
        if (row.attached_file) {
          const { total, deleted } = await deleteAttachedFilesFromDrive(
            row.attached_file
          );
          console.log(
            `[AutoMaintenanceSchedule] Đã xoá ${deleted}/${total} ảnh minh chứng trên Drive cho uuid=${uuid}.`
          );
        }
        newAttachedFile = null;
      }

      // Bước 1: UPDATE status (+ updated_by + attached_file).
      // confirm_completed: chỉ update status, GIỮ NGUYÊN updated_by và updated_at
      // (đè trick "updated_at = updated_at" để chặn ON UPDATE CURRENT_TIMESTAMP)
      if (status === "confirm_completed") {
        await tpmConnection.query(
          `UPDATE tb_maintenance_schedule_detail
           SET status = ?, updated_at = updated_at
           WHERE uuid_maintenance_schedule_detail = ?`,
          [status, uuid]
        );
      } else {
        await tpmConnection.query(
          `UPDATE tb_maintenance_schedule_detail
           SET status = ?, updated_by = ?, attached_file = ?
           WHERE uuid_maintenance_schedule_detail = ?`,
          [status, updatedBy, newAttachedFile, uuid]
        );
      }

      // Bước 2: Lấy updated_at vừa được DB set, dùng DATE_FORMAT để nhận đúng format string
      const [[{ updatedAt }]] = await tpmConnection.query(
        `SELECT DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
         FROM tb_maintenance_schedule_detail
         WHERE uuid_maintenance_schedule_detail = ?`,
        [uuid]
      );

      // Bước 3 & 4: Cập nhật JSON content
      // - completed: set is_check=1, checked_by/at = người thao tác
      // - pending: clear is_check, checked_by/at
      // - confirm_completed: GIỮ NGUYÊN JSON cũ (admin chỉ duyệt, không phải người thực hiện)
      let updatedContent;
      try {
        const raw = row.maintenance_content_detail;
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        updatedContent = Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        updatedContent = [];
      }

      if (status !== "confirm_completed") {
        const isCompleted = status === "completed";
        updatedContent = updatedContent.map((item) => ({
          ...item,
          is_check: isCompleted ? 1 : 0,
          checked_at: isCompleted ? updatedAt : null,
          checked_by: isCompleted ? updatedBy : null,
        }));

        await tpmConnection.query(
          `UPDATE tb_maintenance_schedule_detail
           SET maintenance_content_detail = ?, updated_at = updated_at
           WHERE uuid_maintenance_schedule_detail = ?`,
          [JSON.stringify(updatedContent), uuid]
        );
      }

      res.json({
        success: true,
        status,
        updated_by: updatedBy,
        maintenance_content_detail: updatedContent,
        attached_file: newAttachedFile,
      });
    } catch (error) {
      console.error(
        "Error updating maintenance schedule detail status:",
        error
      );
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/maintenance-schedule-detail/machine/:id_machine — Lịch sử bảo dưỡng của 1 máy (tất cả năm)
app.get(
  "/api/maintenance-schedule-detail/machine/:id_machine",
  authenticateToken,
  async (req, res) => {
    try {
      const { id_machine } = req.params;
      const [rows] = await tpmConnection.query(
        `SELECT
          msd.uuid_maintenance_schedule_detail,
          msd.year,
          msd.month,
          msd.day,
          msd.status,
          msd.maintenance_breakdown_detail,
          DATE_FORMAT(msd.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
          msd.updated_by,
          CASE
            WHEN msd.updated_by = 99999 THEN '99999'
            WHEN msd.updated_by = 99990 THEN '99990'
            WHEN msd.updated_by = 99900 THEN '99900'
            WHEN msd.updated_by = 99991 THEN '99991'
            WHEN msd.updated_by = 99992 THEN '99992'
            WHEN msd.updated_by = 99993 THEN '99993'
            WHEN msd.updated_by = 99994 THEN '99994'
            WHEN msd.updated_by = 99995 THEN '99995'
            ELSE updater.ma_nv
          END AS updater_ma_nv,
          CASE
            WHEN msd.updated_by = 99999 THEN 'Quản Trị Viên (Test)'
            WHEN msd.updated_by = 99990 THEN 'Phòng Cơ Điện (Test)'
            WHEN msd.updated_by = 99900 THEN 'Phòng Cơ Điện (Test)'
            WHEN msd.updated_by = 99991 THEN 'Cơ Điện Xưởng 1 (Test)'
            WHEN msd.updated_by = 99992 THEN 'Cơ Điện Xưởng 2 (Test)'
            WHEN msd.updated_by = 99993 THEN 'Cơ Điện Xưởng 3 (Test)'
            WHEN msd.updated_by = 99994 THEN 'Cơ Điện Xưởng 4 (Test)'
            WHEN msd.updated_by = 99995 THEN 'Viewer (Test)'
            ELSE updater.ten_nv
          END AS updater_ten_nv
        FROM tb_maintenance_schedule_detail msd
        LEFT JOIN ${process.env.DATA_HITIMESHEET_DATABASE}.sync_nhan_vien updater
          ON updater.id = msd.updated_by
        WHERE msd.id_machine = ?
        ORDER BY msd.year ASC, msd.month ASC`,
        [id_machine]
      );
      await resolveBreakdownUsers(rows);
      res.json({ success: true, data: rows });
    } catch (error) {
      console.error("Error fetching machine maintenance history:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/maintenance-schedule-detail/by-serial/:serial — Tra cứu máy theo Serial Number
app.get(
  "/api/maintenance-schedule-detail/by-serial/:serial",
  authenticateToken,
  async (req, res) => {
    try {
      const { serial } = req.params;
      const code = String(serial || "").trim();

      if (!code) {
        return res
          .status(400)
          .json({ success: false, message: "Số serial không hợp lệ" });
      }

      const [mrows] = await tpmConnection.query(
        `SELECT
           m.id_machine,
           m.uuid_machine,
           m.code_machine,
           m.type_machine,
           m.attribute_machine,
           m.model_machine,
           m.manufacturer,
           m.supplier,
           m.serial_machine,
           m.RFID_machine,
           m.NFC_machine,
           m.current_status,
           m.power,
           m.pressure,
           m.voltage,
           m.air_volume,
           m.price,
           m.note,
           DATE_FORMAT(m.date_of_use, '%d/%m/%Y') AS date_of_use,
           l.name_location,
           d.name_department
         FROM tb_machine m
         LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
         LEFT JOIN tb_location l ON l.id_location = ml.id_location
         LEFT JOIN tb_department d ON d.id_department = l.id_department
         WHERE m.serial_machine = ?
         LIMIT 1`,
        [code]
      );

      if (!mrows.length) {
        return res.status(404).json({
          success: false,
          message: `Không tìm thấy máy với serial "${code}"`,
        });
      }

      const machine = mrows[0];

      // Lấy bản ghi lịch bảo dưỡng phù hợp với THÁNG / NĂM yêu cầu (mặc định THÁNG hiện tại của VN)
      const reqY = req.query.year ? parseInt(req.query.year, 10) : null;
      const reqM = req.query.month ? parseInt(req.query.month, 10) : null;

      const now = new Date();
      const vnNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
      );
      const curY = reqY || vnNow.getFullYear();
      const curM = reqM || vnNow.getMonth() + 1;

      const [srows] = await tpmConnection.query(
        `SELECT
           msd.id_maintenance_schedule_detail,
           msd.uuid_maintenance_schedule_detail,
           msd.year,
           msd.month,
           msd.day,
           msd.status,
           msd.maintenance_content_detail,
           msd.maintenance_breakdown_detail,
           msd.attached_file,
           (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%') AS has_content_active,
           (CASE msd.month
             WHEN 1 THEN ms.january
             WHEN 2 THEN ms.february
             WHEN 3 THEN ms.march
             WHEN 4 THEN ms.april
             WHEN 5 THEN ms.may
             WHEN 6 THEN ms.june
             WHEN 7 THEN ms.july
             WHEN 8 THEN ms.august
             WHEN 9 THEN ms.september
             WHEN 10 THEN ms.october
             WHEN 11 THEN ms.november
             WHEN 12 THEN ms.december
             ELSE 0
           END) AS is_month_active
         FROM tb_maintenance_schedule_detail msd
         JOIN tb_machine m ON m.id_machine = msd.id_machine
         LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
         LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
         LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
           ON mcata.id_machine_type = mt.id_machine_type 
           AND mcata.id_machine_attribute <=> ma.id_machine_attribute
         LEFT JOIN tb_maintenance_schedule ms 
           ON ms.id_machine_type = mt.id_machine_type 
           AND ms.id_machine_attribute <=> ma.id_machine_attribute
         WHERE msd.id_machine = ? AND msd.year = ? AND msd.month = ?
         LIMIT 1`,
        [machine.id_machine, curY, curM]
      );

      if (
        !srows.length ||
        (srows[0].status === "pending" && !srows[0].is_month_active)
      ) {
        return res.status(404).json({
          success: false,
          code: "NO_SCHEDULE",
          message: `Máy "${
            machine.type_machine || machine.serial_machine || code
          }" không có lịch bảo dưỡng trong Tháng ${curM}/${curY}`,
          machine: {
            type_machine: machine.type_machine,
            attribute_machine: machine.attribute_machine,
            model_machine: machine.model_machine,
            serial_machine: machine.serial_machine,
          },
        });
      }

      await resolveBreakdownUsers(srows);

      const current = srows[0];

      if (current.status === "pending" && !current.has_content_active) {
        return res.status(404).json({
          success: false,
          code: "NO_CONTENT",
          message: `Máy "${
            machine.type_machine || machine.serial_machine || code
          }" chưa có nội dung bảo dưỡng`,
          machine: {
            type_machine: machine.type_machine,
            attribute_machine: machine.attribute_machine,
            model_machine: machine.model_machine,
            serial_machine: machine.serial_machine,
          },
        });
      }

      res.json({
        success: true,
        data: { ...machine, ...current },
      });
    } catch (error) {
      console.error("Error looking up machine by serial:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// GET /api/maintenance-schedule-detail/by-rfid/:rfid — Tra cứu máy theo RFID/NFC/Serial
app.get(
  "/api/maintenance-schedule-detail/by-rfid/:rfid",
  authenticateToken,
  async (req, res) => {
    try {
      const { rfid } = req.params;
      const code = String(rfid || "").trim();

      if (!code) {
        return res
          .status(400)
          .json({ success: false, message: "Mã RFID không hợp lệ" });
      }

      const [mrows] = await tpmConnection.query(
        `SELECT
           m.id_machine,
           m.uuid_machine,
           m.code_machine,
           m.type_machine,
           m.attribute_machine,
           m.model_machine,
           m.manufacturer,
           m.supplier,
           m.serial_machine,
           m.RFID_machine,
           m.NFC_machine,
           m.current_status,
           m.power,
           m.pressure,
           m.voltage,
           m.air_volume,
           m.price,
           m.note,
           DATE_FORMAT(m.date_of_use, '%d/%m/%Y') AS date_of_use,
           l.name_location,
           d.name_department
         FROM tb_machine m
         LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
         LEFT JOIN tb_location l ON l.id_location = ml.id_location
         LEFT JOIN tb_department d ON d.id_department = l.id_department
         WHERE m.RFID_machine = ?
         LIMIT 1`,
        [code]
      );

      if (!mrows.length) {
        return res.status(404).json({
          success: false,
          message: `Không tìm thấy máy với mã "${code}"`,
        });
      }

      const machine = mrows[0];

      // Lấy bản ghi lịch bảo dưỡng phù hợp với THÁNG / NĂM yêu cầu (mặc định THÁNG hiện tại của VN)
      const reqY = req.query.year ? parseInt(req.query.year, 10) : null;
      const reqM = req.query.month ? parseInt(req.query.month, 10) : null;

      const now = new Date();
      const vnNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
      );
      const curY = reqY || vnNow.getFullYear();
      const curM = reqM || vnNow.getMonth() + 1;

      const [srows] = await tpmConnection.query(
        `SELECT
           msd.id_maintenance_schedule_detail,
           msd.uuid_maintenance_schedule_detail,
           msd.year,
           msd.month,
           msd.day,
           msd.status,
           msd.maintenance_content_detail,
           msd.maintenance_breakdown_detail,
           msd.attached_file,
           (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%') AS has_content_active,
           (CASE msd.month
             WHEN 1 THEN ms.january
             WHEN 2 THEN ms.february
             WHEN 3 THEN ms.march
             WHEN 4 THEN ms.april
             WHEN 5 THEN ms.may
             WHEN 6 THEN ms.june
             WHEN 7 THEN ms.july
             WHEN 8 THEN ms.august
             WHEN 9 THEN ms.september
             WHEN 10 THEN ms.october
             WHEN 11 THEN ms.november
             WHEN 12 THEN ms.december
             ELSE 0
           END) AS is_month_active
         FROM tb_maintenance_schedule_detail msd
         JOIN tb_machine m ON m.id_machine = msd.id_machine
         LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
         LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
         LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
           ON mcata.id_machine_type = mt.id_machine_type 
           AND mcata.id_machine_attribute <=> ma.id_machine_attribute
         LEFT JOIN tb_maintenance_schedule ms 
           ON ms.id_machine_type = mt.id_machine_type 
           AND ms.id_machine_attribute <=> ma.id_machine_attribute
         WHERE msd.id_machine = ? AND msd.year = ? AND msd.month = ?
         LIMIT 1`,
        [machine.id_machine, curY, curM]
      );

      // Kiểm tra có lịch bảo dưỡng hay không
      if (
        !srows.length ||
        (srows[0].status === "pending" && !srows[0].is_month_active)
      ) {
        return res.status(404).json({
          success: false,
          code: "NO_SCHEDULE",
          message: `Máy "${
            machine.type_machine || machine.serial_machine || code
          }" không có lịch bảo dưỡng trong Tháng ${curM}/${curY}`,
          machine: {
            type_machine: machine.type_machine,
            attribute_machine: machine.attribute_machine,
            model_machine: machine.model_machine,
            serial_machine: machine.serial_machine,
          },
        });
      }

      await resolveBreakdownUsers(srows);

      const current = srows[0];

      // Kiểm tra có nội dung bảo dưỡng hay không
      if (current.status === "pending" && !current.has_content_active) {
        return res.status(404).json({
          success: false,
          code: "NO_CONTENT",
          message: `Máy "${
            machine.type_machine || machine.serial_machine || code
          }" chưa có nội dung bảo dưỡng`,
          machine: {
            type_machine: machine.type_machine,
            attribute_machine: machine.attribute_machine,
            model_machine: machine.model_machine,
            serial_machine: machine.serial_machine,
          },
        });
      }

      res.json({
        success: true,
        data: { ...machine, ...current },
      });
    } catch (error) {
      console.error("Error looking up machine by RFID:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// POST /api/maintenance-schedule-detail/by-rfid-list — Tra cứu và kiểm tra bảo dưỡng hàng loạt RFID
app.post(
  "/api/maintenance-schedule-detail/by-rfid-list",
  authenticateToken,
  async (req, res) => {
    try {
      const { rfid_list, year, month } = req.body;
      const targetYear = year ? parseInt(year) : new Date().getFullYear();
      const targetMonth = month ? parseInt(month) : new Date().getMonth() + 1;

      if (!rfid_list || !Array.isArray(rfid_list) || rfid_list.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Danh sách mã RFID là bắt buộc",
        });
      }

      // Lọc ra các mã độc nhất và không rỗng
      const uniqueRfids = [
        ...new Set(
          rfid_list.map((r) => String(r || "").trim()).filter(Boolean)
        ),
      ];

      if (uniqueRfids.length === 0) {
        return res.json({ success: true, data: [] });
      }

      // 1. Tìm thông tin máy từ các RFID này
      const [machines] = await tpmConnection.query(
        `SELECT
           m.id_machine,
           m.uuid_machine,
           m.code_machine,
           m.type_machine,
           m.attribute_machine,
           m.model_machine,
           m.serial_machine,
           m.RFID_machine,
           m.NFC_machine,
           m.current_status,
           l.name_location,
           d.name_department,
           m.manufacturer,
           m.supplier,
           m.serial_machine,
           m.RFID_machine,
           m.NFC_machine,
           m.current_status,
           m.power,
           m.pressure,
           m.voltage,
           m.air_volume,
           m.price,
           m.note,
           DATE_FORMAT(m.date_of_use, '%d/%m/%Y') AS date_of_use
         FROM tb_machine m
         LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
         LEFT JOIN tb_location l ON l.id_location = ml.id_location
         LEFT JOIN tb_department d ON d.id_department = l.id_department
         WHERE m.RFID_machine IN (?) OR m.NFC_machine IN (?)`,
        [uniqueRfids, uniqueRfids]
      );

      // Map để tra cứu thông tin máy theo RFID/NFC nhanh chóng
      const machineMap = new Map();
      const machineIds = [];
      machines.forEach((m) => {
        if (m.RFID_machine)
          machineMap.set(m.RFID_machine.trim().toLowerCase(), m);
        if (m.NFC_machine)
          machineMap.set(m.NFC_machine.trim().toLowerCase(), m);
        machineIds.push(m.id_machine);
      });

      // 2. Tìm lịch bảo dưỡng cho các máy này trong tháng/năm chỉ định
      let scheduleMap = new Map();
      if (machineIds.length > 0) {
        const [schedules] = await tpmConnection.query(
          `SELECT
             msd.id_maintenance_schedule_detail,
             msd.uuid_maintenance_schedule_detail,
             msd.id_machine,
             msd.year,
             msd.month,
             msd.day,
             msd.status,
             msd.maintenance_content_detail,
             msd.maintenance_breakdown_detail,
             msd.attached_file
           FROM tb_maintenance_schedule_detail msd
           JOIN tb_machine m ON m.id_machine = msd.id_machine
           LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
           LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
           LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
             ON mcata.id_machine_type = mt.id_machine_type 
             AND mcata.id_machine_attribute <=> ma.id_machine_attribute
           LEFT JOIN tb_maintenance_schedule ms 
             ON ms.id_machine_type = mt.id_machine_type 
             AND ms.id_machine_attribute <=> ma.id_machine_attribute
           WHERE msd.id_machine IN (?) AND msd.year = ? AND msd.month = ?
             AND (
               msd.status != 'pending'
               OR (
                 ms.id_machine_type IS NOT NULL
                 AND mcata.id_machine_type IS NOT NULL
                 AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
                 AND (CASE msd.month
                   WHEN 1 THEN ms.january
                   WHEN 2 THEN ms.february
                   WHEN 3 THEN ms.march
                   WHEN 4 THEN ms.april
                   WHEN 5 THEN ms.may
                   WHEN 6 THEN ms.june
                   WHEN 7 THEN ms.july
                   WHEN 8 THEN ms.august
                   WHEN 9 THEN ms.september
                   WHEN 10 THEN ms.october
                   WHEN 11 THEN ms.november
                   WHEN 12 THEN ms.december
                   ELSE 0
                 END) = 1
               )
             )`,
          [machineIds, targetYear, targetMonth]
        );
        await resolveBreakdownUsers(schedules);
        schedules.forEach((s) => {
          scheduleMap.set(s.id_machine, s);
        });
      }

      // 3. Kết hợp kết quả theo thứ tự của danh sách rfid_list đầu vào
      const result = rfid_list.map((rfidRaw) => {
        const rfid = String(rfidRaw || "").trim();
        const rfidKey = rfid.toLowerCase();
        const machine = machineMap.get(rfidKey);

        if (!machine) {
          return {
            rfid,
            found: false,
            has_schedule: false,
          };
        }

        const schedule = scheduleMap.get(machine.id_machine);

        return {
          rfid,
          found: true,
          has_schedule: !!schedule,
          machine,
          schedule: schedule || null,
        };
      });

      res.json({
        success: true,
        data: result,
      });
    } catch (error) {
      console.error("Error bulk checking RFID maintenance schedule:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// Helper function to resolve employee names for breakdown details
const resolveBreakdownUsers = async (rows) => {
  if (!rows || rows.length === 0) return;

  const userIds = new Set();
  rows.forEach((row) => {
    try {
      const details =
        typeof row.maintenance_breakdown_detail === "string"
          ? JSON.parse(row.maintenance_breakdown_detail)
          : row.maintenance_breakdown_detail;
      if (Array.isArray(details)) {
        details.forEach((item) => {
          if (item && item.noted_by) {
            userIds.add(Number(item.noted_by));
          }
        });
      }
    } catch (_) {}
  });

  const idsArray = Array.from(userIds).filter(Boolean);
  const userMap = new Map();

  const virtualUsers = {
    99999: { ma_nv: "99999", ten_nv: "Quản Trị Viên (Test)" },
    99990: { ma_nv: "99990", ten_nv: "Phòng Cơ Điện (Test)" },
    99900: { ma_nv: "99900", ten_nv: "Phòng Cơ Điện (Test)" },
    99991: { ma_nv: "99991", ten_nv: "Cơ Điện Xưởng 1 (Test)" },
    99992: { ma_nv: "99992", ten_nv: "Cơ Điện Xưởng 2 (Test)" },
    99993: { ma_nv: "99993", ten_nv: "Cơ Điện Xưởng 3 (Test)" },
    99994: { ma_nv: "99994", ten_nv: "Cơ Điện Xưởng 4 (Test)" },
    99995: { ma_nv: "99995", ten_nv: "Viewer (Test)" },
  };
  Object.entries(virtualUsers).forEach(([id, u]) => {
    userMap.set(Number(id), `${u.ma_nv}: ${u.ten_nv}`);
  });

  const realUserIds = idsArray.filter((id) => !virtualUsers[id]);
  if (realUserIds.length > 0) {
    try {
      const [users] = await dataHiTimesheetConnection.query(
        `SELECT id, ma_nv, ten_nv FROM sync_nhan_vien WHERE id IN (?)`,
        [realUserIds]
      );
      users.forEach((u) => {
        userMap.set(Number(u.id), `${u.ma_nv}: ${u.ten_nv}`);
      });
    } catch (err) {
      console.error("Error resolving breakdown user names:", err);
    }
  }

  rows.forEach((row) => {
    try {
      const details =
        typeof row.maintenance_breakdown_detail === "string"
          ? JSON.parse(row.maintenance_breakdown_detail)
          : row.maintenance_breakdown_detail;
      if (Array.isArray(details)) {
        const resolved = details.map((item) => {
          if (item && item.noted_by) {
            const userId = Number(item.noted_by);
            return {
              ...item,
              noted_by_name: userMap.get(userId) || `ID: ${userId}`,
            };
          }
          return item;
        });
        row.maintenance_breakdown_detail = resolved;
      } else {
        row.maintenance_breakdown_detail = [];
      }
    } catch (_) {
      row.maintenance_breakdown_detail = [];
    }
  });
};

// GET /api/maintenance-breakdowns — Lấy danh sách lỗi bảo dưỡng đã khai báo
app.get("/api/maintenance-breakdowns", authenticateToken, async (req, res) => {
  try {
    const [rows] = await tpmConnection.query(
      `SELECT id_maintenance_breakdown, uuid_maintenance_breakdown, name_maintenance_breakdown 
       FROM tb_maintenance_breakdown
       ORDER BY id_maintenance_breakdown ASC`
    );
    res.json({ success: true, data: rows });
  } catch (error) {
    console.error("Error fetching maintenance breakdowns:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/admin/maintenance-breakdowns — Thêm lỗi bảo dưỡng mới
app.post("/api/admin/maintenance-breakdowns", async (req, res) => {
  try {
    const { name_maintenance_breakdown } = req.body;
    const userId = req.user?.id || 0;
    if (!name_maintenance_breakdown) {
      return res
        .status(400)
        .json({ success: false, message: "Tên lỗi không được trống" });
    }
    await tpmConnection.query(
      `INSERT INTO tb_maintenance_breakdown (name_maintenance_breakdown, created_by, updated_by)
       VALUES (?, ?, ?)`,
      [name_maintenance_breakdown, userId, userId]
    );
    res.json({ success: true, message: "Thêm lỗi bảo dưỡng thành công" });
  } catch (error) {
    console.error("Error creating maintenance breakdown:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/admin/maintenance-breakdowns/:uuid — Cập nhật lỗi bảo dưỡng
app.put("/api/admin/maintenance-breakdowns/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    const { name_maintenance_breakdown } = req.body;
    const userId = req.user?.id || 0;
    if (!name_maintenance_breakdown) {
      return res
        .status(400)
        .json({ success: false, message: "Tên lỗi không được trống" });
    }
    await tpmConnection.query(
      `UPDATE tb_maintenance_breakdown
       SET name_maintenance_breakdown = ?, updated_by = ?
       WHERE uuid_maintenance_breakdown = ?`,
      [name_maintenance_breakdown, userId, uuid]
    );
    res.json({ success: true, message: "Cập nhật lỗi bảo dưỡng thành công" });
  } catch (error) {
    console.error("Error updating maintenance breakdown:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /api/admin/maintenance-breakdowns/:uuid — Xóa lỗi bảo dưỡng
app.delete("/api/admin/maintenance-breakdowns/:uuid", async (req, res) => {
  try {
    const { uuid } = req.params;
    await tpmConnection.query(
      `DELETE FROM tb_maintenance_breakdown
       WHERE uuid_maintenance_breakdown = ?`,
      [uuid]
    );
    res.json({ success: true, message: "Xóa lỗi bảo dưỡng thành công" });
  } catch (error) {
    console.error("Error deleting maintenance breakdown:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /api/maintenance-schedule-detail/:uuid/breakdown-detail — Cập nhật chi tiết lỗi hư hỏng
app.put(
  "/api/maintenance-schedule-detail/:uuid/breakdown-detail",
  authenticateToken,
  async (req, res) => {
    try {
      const { uuid } = req.params;
      const { breakdown_detail } = req.body;

      if (!Array.isArray(breakdown_detail)) {
        return res
          .status(400)
          .json({ success: false, message: "Dữ liệu không đúng định dạng" });
      }

      // Strip noted_by_name so we only store DB audit fields
      const cleanDetails = breakdown_detail.map(
        ({ noted_by_name, ...rest }) => rest
      );

      await tpmConnection.query(
        `UPDATE tb_maintenance_schedule_detail
         SET maintenance_breakdown_detail = ?, updated_at = updated_at
         WHERE uuid_maintenance_schedule_detail = ?`,
        [JSON.stringify(cleanDetails), uuid]
      );

      res.json({
        success: true,
        message: "Cập nhật lịch sử sửa chữa thành công",
      });
    } catch (error) {
      console.error("Error updating maintenance breakdown detail:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  }
);

// MARK: REPORTS

// GET /api/reports/monthly-summary — Báo cáo tổng hợp tháng
app.get("/api/reports/monthly-summary", authenticateToken, async (req, res) => {
  try {
    const { year, month } = req.query;
    const now = new Date();
    const vnNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Ho_Chi_Minh" })
    );
    const targetYear = year ? parseInt(year) : vnNow.getFullYear();
    const targetMonth = month ? parseInt(month) : vnNow.getMonth() + 1;

    // 1. Fetch all inventory checks for the month
    const [tickets] = await tpmConnection.query(
      `SELECT 
        i.id_inventory_check,
        i.uuid_inventory_check,
        i.check_date,
        i.status,
        i.note,
        i.created_at
      FROM tb_inventory_check i
      WHERE YEAR(i.check_date) = ? AND MONTH(i.check_date) = ?
      ORDER BY i.check_date DESC, i.created_at DESC`,
      [targetYear, targetMonth]
    );

    let inventorySummary = [];

    if (tickets.length > 0) {
      const ticketIds = tickets.map((t) => t.id_inventory_check);
      // Fetch details for all these tickets
      const [details] = await tpmConnection.query(
        `SELECT 
          d.id_inventory_check,
          d.id_department,
          d.is_completed,
          d.scanned_result,
          d.list_before_scan,
          dep.name_department,
          dep.uuid_department
        FROM tb_inventory_check_detail d
        JOIN tb_department dep ON dep.id_department = d.id_department
        WHERE d.id_inventory_check IN (?)`,
        [ticketIds]
      );

      // Group details by ticket ID
      const detailsByTicket = {};
      details.forEach((d) => {
        if (!detailsByTicket[d.id_inventory_check]) {
          detailsByTicket[d.id_inventory_check] = [];
        }
        detailsByTicket[d.id_inventory_check].push(d);
      });

      inventorySummary = tickets.map((ticket) => {
        const ticketDetails = detailsByTicket[ticket.id_inventory_check] || [];

        // Build global scanned uuid set for this ticket (from all departments)
        const globalScannedUuids = new Set();
        ticketDetails.forEach((dept) => {
          try {
            const parsed =
              typeof dept.scanned_result === "string"
                ? JSON.parse(dept.scanned_result)
                : dept.scanned_result;
            const locations = Array.isArray(parsed)
              ? parsed
              : parsed?.locations || [];
            locations.forEach((loc) => {
              (loc.scanned_machine || []).forEach((m) => {
                const u = m.uuid || m.uuid_machine;
                if (u && !String(u).startsWith("NOT_FOUND")) {
                  globalScannedUuids.add(u);
                }
              });
            });
          } catch (e) {
            // ignore
          }
        });

        // Compute department breakdown
        const departmentSummary = ticketDetails.map((dept) => {
          let scannedArr = [];
          let systemSnapshot = 0;
          let listBeforeScan = [];
          let scannedResultData = null;

          try {
            scannedResultData =
              typeof dept.scanned_result === "string"
                ? JSON.parse(dept.scanned_result)
                : dept.scanned_result;

            if (Array.isArray(scannedResultData)) {
              scannedArr = scannedResultData;
              systemSnapshot = 0;
            } else if (scannedResultData && scannedResultData.locations) {
              scannedArr = scannedResultData.locations;
              systemSnapshot = scannedResultData.snapshot_count || 0;
            } else {
              scannedArr = [];
              systemSnapshot = 0;
            }
          } catch {
            scannedArr = [];
            systemSnapshot = 0;
          }

          try {
            listBeforeScan =
              typeof dept.list_before_scan === "string"
                ? JSON.parse(dept.list_before_scan)
                : dept.list_before_scan || [];
          } catch {
            listBeforeScan = [];
          }

          const checkedCount = scannedArr.length;
          // Helper count function
          let totalLocs = 0;
          if (scannedResultData && !Array.isArray(scannedResultData)) {
            const snapshots = scannedResultData.location_snapshots;
            if (snapshots && typeof snapshots === "object") {
              totalLocs = Object.values(snapshots).filter(
                (count) => Number(count) > 0
              ).length;
            }
          }

          let totalScanned = 0;
          let correctDeptCount = 0;
          let misDeptCount = 0;

          scannedArr.forEach((loc) => {
            if (loc.scanned_machine && Array.isArray(loc.scanned_machine)) {
              loc.scanned_machine.forEach((m) => {
                const u = m.uuid || m.uuid_machine;
                if (u && String(u).startsWith("NOT_FOUND")) {
                  return; // Skip unregistered machines (NOT_FOUND) from count
                }
                totalScanned++;
                if (m.misdepartment === "1") {
                  misDeptCount++;
                } else {
                  correctDeptCount++;
                }
              });
            }
          });

          const allDeptUuids = listBeforeScan.flatMap((loc) =>
            (loc.machines || []).map((m) => m.uuid_machine)
          );
          const missingCount =
            allDeptUuids.length > 0
              ? allDeptUuids.filter((uuid) => !globalScannedUuids.has(uuid))
                  .length
              : Math.max(0, systemSnapshot - correctDeptCount);

          return {
            id_department: dept.id_department,
            uuid_department: dept.uuid_department,
            name_department: dept.name_department,
            is_completed: dept.is_completed,
            checked_locations: checkedCount,
            total_locations: totalLocs,
            system_count: systemSnapshot,
            scanned_count: totalScanned,
            correct_dept_count: correctDeptCount,
            mis_dept_count: misDeptCount,
            missing_count: missingCount,
          };
        });

        return {
          uuid_inventory_check: ticket.uuid_inventory_check,
          check_date: ticket.check_date,
          status: ticket.status,
          note: ticket.note,
          created_at: ticket.created_at,
          departments: departmentSummary,
        };
      });
    }

    // 2. Fetch maintenance schedule stats for the month
    const [maintenanceRows] = await tpmConnection.query(
      `SELECT
        d.id_department,
        d.name_department,
        msd.status,
        msd.day
      FROM tb_maintenance_schedule_detail msd
      LEFT JOIN tb_machine m ON m.id_machine = msd.id_machine
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      LEFT JOIN tb_location l ON l.id_location = ml.id_location
      LEFT JOIN tb_department d ON d.id_department = l.id_department
      LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m.type_machine
      LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m.attribute_machine, '')
      LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
        ON mcata.id_machine_type = mt.id_machine_type 
        AND mcata.id_machine_attribute <=> ma.id_machine_attribute
      LEFT JOIN tb_maintenance_schedule ms 
        ON ms.id_machine_type = mt.id_machine_type 
        AND ms.id_machine_attribute <=> ma.id_machine_attribute
      WHERE msd.year = ? AND msd.month = ?
        AND m.current_status NOT IN ('liquidation', 'temporary')
        AND (
          m.is_borrowed_or_rented_or_borrowed_out IS NULL
          OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return', 'borrowed_out')
        )
        AND (
          msd.status != 'pending'
          OR (
            ms.id_machine_type IS NOT NULL
            AND mcata.id_machine_type IS NOT NULL
            AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
            AND (CASE msd.month
              WHEN 1 THEN ms.january
              WHEN 2 THEN ms.february
              WHEN 3 THEN ms.march
              WHEN 4 THEN ms.april
              WHEN 5 THEN ms.may
              WHEN 6 THEN ms.june
              WHEN 7 THEN ms.july
              WHEN 8 THEN ms.august
              WHEN 9 THEN ms.september
              WHEN 10 THEN ms.october
              WHEN 11 THEN ms.november
              WHEN 12 THEN ms.december
              ELSE 0
            END) = 1
          )
        )
      ORDER BY d.id_department ASC`,
      [targetYear, targetMonth]
    );

    // Aggregate maintenance stats by department
    const isCurrentMonth =
      targetYear === vnNow.getFullYear() &&
      targetMonth === vnNow.getMonth() + 1;
    const todayDay = isCurrentMonth ? vnNow.getDate() : null;

    const maintDeptMap = {};
    let maintTotal = 0;
    let maintPending = 0;
    let maintCompleted = 0;
    let maintConfirmed = 0;
    let maintTotalToday = 0;
    let maintDoneToday = 0;

    maintenanceRows.forEach((r) => {
      const deptName = r.name_department || "Không xác định";
      if (!maintDeptMap[deptName]) {
        maintDeptMap[deptName] = {
          name_department: deptName,
          total: 0,
          pending: 0,
          completed: 0,
          confirmed: 0,
          totalToday: 0,
          doneToday: 0,
        };
      }

      maintTotal++;
      maintDeptMap[deptName].total++;

      const status = r.status || "pending";
      if (status === "confirm_completed") {
        maintConfirmed++;
        maintDeptMap[deptName].confirmed++;
      } else if (status === "completed") {
        maintCompleted++;
        maintDeptMap[deptName].completed++;
      } else {
        maintPending++;
        maintDeptMap[deptName].pending++;
      }

      // Check if this schedule is for today
      if (todayDay !== null && r.day === todayDay) {
        maintTotalToday++;
        maintDeptMap[deptName].totalToday++;
        if (status === "completed" || status === "confirm_completed") {
          maintDoneToday++;
          maintDeptMap[deptName].doneToday++;
        }
      }
    });

    // 3. Fetch air consumption report statistics (Lưu lượng khí nén)
    const [airSummaryRows] = await tpmConnection.query(
      `SELECT 
        COUNT(CASE 
          WHEN ml.id_location != 1 
           AND m.current_status != 'broken'
          THEN 1 
        END) as total_machines,

        COALESCE(SUM(CASE 
          WHEN ml.id_location != 1 
           AND m.current_status != 'broken'
          THEN CAST(m.air_volume AS DECIMAL(10,2)) 
        END), 0) as total_volume,

        COALESCE(AVG(CASE 
          WHEN ml.id_location != 1 
           AND m.current_status != 'broken'
          THEN CAST(m.air_volume AS DECIMAL(10,2)) 
        END), 0) as avg_volume,

        COALESCE(MAX(CASE 
          WHEN ml.id_location != 1 
           AND m.current_status != 'broken'
          THEN CAST(m.air_volume AS DECIMAL(10,2)) 
        END), 0) as max_volume,

        COALESCE(MIN(CASE 
          WHEN ml.id_location != 1 
           AND m.current_status != 'broken'
          THEN CAST(m.air_volume AS DECIMAL(10,2)) 
        END), 0) as min_volume,

        COUNT(*) as all_total_machines,

        COALESCE(SUM(CAST(m.air_volume AS DECIMAL(10,2))), 0) as all_total_volume
      FROM tb_machine m
      LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
      WHERE (m.air_volume IS NOT NULL AND m.air_volume != '')
        AND (m.type_machine IS NOT NULL AND m.type_machine != '')
        AND CAST(m.air_volume AS DECIMAL(10,2)) > 0
        AND m.current_status NOT IN ('temporary', 'liquidation')
        AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL 
          OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return', 'borrowed_out'))`
    );
    const airSummary = airSummaryRows[0] || {
      total_machines: 0,
      total_volume: 0,
      avg_volume: 0,
      max_volume: 0,
      min_volume: 0,
      all_total_machines: 0,
      all_total_volume: 0,
    };

    const [airHierarchyRows] = await tpmConnection.query(
      `SELECT 
        id_department,
        name_department,
        id_location,
        name_location,
        formatted_type as type_machine,
        COUNT(DISTINCT id_machine) as machine_count,
        COALESCE(SUM(CAST(air_volume AS DECIMAL(10,2))), 0) as total_volume,
        COALESCE(AVG(CAST(air_volume AS DECIMAL(10,2))), 0) as avg_volume,
        COALESCE(MIN(CAST(air_volume AS DECIMAL(10,2))), 0) as min_volume,
        COALESCE(MAX(CAST(air_volume AS DECIMAL(10,2))), 0) as max_volume
      FROM (
        SELECT 
          m.id_machine,
          m.air_volume,
          COALESCE(d.id_department, 0) as id_department,
          COALESCE(d.name_department, 'Chưa gán đơn vị') as name_department,
          COALESCE(l.id_location, 0) as id_location,
          COALESCE(l.name_location, 'Chưa gán vị trí') as name_location,
          COALESCE(
            NULLIF(
              TRIM(
                CASE
                  WHEN m.attribute_machine IS NOT NULL AND TRIM(m.attribute_machine) != '' 
                    THEN CONCAT(TRIM(COALESCE(m.type_machine, '')), ' ', TRIM(m.attribute_machine))
                  ELSE TRIM(COALESCE(m.type_machine, ''))
                END
              ), ''
            ), 'Chưa phân loại'
          ) as formatted_type
        FROM tb_machine m
        LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
        LEFT JOIN tb_location l ON l.id_location = ml.id_location
        LEFT JOIN tb_department d ON d.id_department = l.id_department
        WHERE (m.air_volume IS NOT NULL AND m.air_volume != '')
          AND (m.type_machine IS NOT NULL AND m.type_machine != '')
          AND CAST(m.air_volume AS DECIMAL(10,2)) > 0
          AND ml.id_location != 1
          AND m.current_status NOT IN ('temporary', 'liquidation', 'broken')
          AND (m.is_borrowed_or_rented_or_borrowed_out IS NULL 
            OR m.is_borrowed_or_rented_or_borrowed_out NOT IN ('borrowed_return', 'rented_return', 'borrowed_out'))
      ) sub
      GROUP BY id_department, name_department, id_location, name_location, formatted_type
      ORDER BY id_department ASC, id_location ASC`
    );

    // Build 3-level hierarchy tree: Department -> Location -> Machine Type
    const deptTreeMap = {};
    airHierarchyRows.forEach((r) => {
      const deptId = r.id_department;
      if (!deptTreeMap[deptId]) {
        deptTreeMap[deptId] = {
          id_department: r.id_department,
          name_department: r.name_department,
          machine_count: 0,
          total_volume: 0,
          locations_map: {},
        };
      }
      deptTreeMap[deptId].machine_count += Number(r.machine_count || 0);
      deptTreeMap[deptId].total_volume += Number(r.total_volume || 0);

      const locMap = deptTreeMap[deptId].locations_map;
      const locId = r.id_location;
      if (!locMap[locId]) {
        locMap[locId] = {
          id_location: r.id_location,
          name_location: r.name_location,
          machine_count: 0,
          total_volume: 0,
          types: [],
        };
      }
      locMap[locId].machine_count += Number(r.machine_count || 0);
      locMap[locId].total_volume += Number(r.total_volume || 0);
      locMap[locId].types.push({
        type_machine: r.type_machine,
        machine_count: Number(r.machine_count || 0),
        total_volume: Number(r.total_volume || 0),
        avg_volume: Number(r.avg_volume || 0),
        min_volume: Number(r.min_volume || 0),
        max_volume: Number(r.max_volume || 0),
      });
    });

    const hierarchyTree = Object.values(deptTreeMap).map((d) => ({
      id_department: d.id_department,
      name_department: d.name_department,
      machine_count: d.machine_count,
      total_volume: d.total_volume,
      avg_volume: d.machine_count > 0 ? d.total_volume / d.machine_count : 0,
      locations: Object.values(d.locations_map).map((l) => ({
        id_location: l.id_location,
        name_location: l.name_location,
        machine_count: l.machine_count,
        total_volume: l.total_volume,
        avg_volume: l.machine_count > 0 ? l.total_volume / l.machine_count : 0,
        types: l.types.sort((a, b) => b.total_volume - a.total_volume),
      })),
    }));

    // 4. Fetch machine overview statistics (Tổng quan máy móc)
    // Gộp: trạng thái máy, tình trạng mượn/thuê/cho mượn, vị trí và tình trạng bảo dưỡng của tháng
    const [machineOverviewRows] = await tpmConnection.query(
      `SELECT
        id_department,
        name_department,
        id_location,
        name_location,
        current_status,
        source_type,
        maint_state,
        COUNT(*) as machine_count
      FROM (
        SELECT
          m.id_machine,
          COALESCE(d.id_department, 0) as id_department,
          COALESCE(d.name_department, 'Chưa gán đơn vị') as name_department,
          COALESCE(l.id_location, 0) as id_location,
          COALESCE(l.name_location, 'Chưa gán vị trí') as name_location,
          COALESCE(m.current_status, 'available') as current_status,
          COALESCE(m.is_borrowed_or_rented_or_borrowed_out, 'internal') as source_type,
          CASE
            WHEN ms.id_machine IS NULL THEN 'no_schedule'
            WHEN ms.done_tasks >= ms.total_tasks THEN 'done'
            WHEN ms.done_tasks > 0 THEN 'partial'
            ELSE 'pending'
          END as maint_state
        FROM tb_machine m
        LEFT JOIN tb_machine_location ml ON ml.id_machine = m.id_machine
        LEFT JOIN tb_location l ON l.id_location = ml.id_location
        LEFT JOIN tb_department d ON d.id_department = l.id_department
        LEFT JOIN (
          SELECT
            msd.id_machine,
            COUNT(*) as total_tasks,
            SUM(CASE WHEN msd.status IN ('completed', 'confirm_completed') THEN 1 ELSE 0 END) as done_tasks
          FROM tb_maintenance_schedule_detail msd
          JOIN tb_machine m_inner ON m_inner.id_machine = msd.id_machine
          LEFT JOIN tb_machine_type mt ON mt.name_machine_type = m_inner.type_machine
          LEFT JOIN tb_machine_attribute ma ON ma.name_machine_attribute = NULLIF(m_inner.attribute_machine, '')
          LEFT JOIN tb_maintenance_content_machine_type_attribute mcata 
            ON mcata.id_machine_type = mt.id_machine_type 
            AND mcata.id_machine_attribute <=> ma.id_machine_attribute
          LEFT JOIN tb_maintenance_schedule ms_check 
            ON ms_check.id_machine_type = mt.id_machine_type 
            AND ms_check.id_machine_attribute <=> ma.id_machine_attribute
          WHERE msd.year = ? AND msd.month = ?
            AND (
              msd.status != 'pending'
              OR (
                ms_check.id_machine_type IS NOT NULL
                AND mcata.id_machine_type IS NOT NULL
                AND (mcata.maintenance_content LIKE '%: 1%' OR mcata.maintenance_content LIKE '%:1%')
                AND (CASE msd.month
                  WHEN 1 THEN ms_check.january
                  WHEN 2 THEN ms_check.february
                  WHEN 3 THEN ms_check.march
                  WHEN 4 THEN ms_check.april
                  WHEN 5 THEN ms_check.may
                  WHEN 6 THEN ms_check.june
                  WHEN 7 THEN ms_check.july
                  WHEN 8 THEN ms_check.august
                  WHEN 9 THEN ms_check.september
                  WHEN 10 THEN ms_check.october
                  WHEN 11 THEN ms_check.november
                  WHEN 12 THEN ms_check.december
                  ELSE 0
                END) = 1
              )
            )
          GROUP BY msd.id_machine
        ) ms ON ms.id_machine = m.id_machine
        WHERE (m.current_status IS NULL OR m.current_status <> 'temporary')
      ) sub
      GROUP BY
        id_department, name_department, id_location, name_location,
        current_status, source_type, maint_state
      ORDER BY id_department ASC, id_location ASC`,
      [targetYear, targetMonth]
    );

    const MACHINE_STATUS_KEYS = [
      "available",
      "in_use",
      "maintenance",
      "broken",
      "disabled",
      "pending_liquidation",
      "liquidation",
    ];
    const MACHINE_SOURCE_KEYS = [
      "internal",
      "borrowed",
      "rented",
      "borrowed_out",
      "borrowed_return",
      "rented_return",
    ];
    const MACHINE_MAINT_KEYS = ["no_schedule", "pending", "partial", "done"];

    const createMachineBucket = () => {
      const bucket = {
        total: 0,
        by_status: {},
        by_source: {},
        maintenance: {},
      };
      MACHINE_STATUS_KEYS.forEach((k) => (bucket.by_status[k] = 0));
      MACHINE_SOURCE_KEYS.forEach((k) => (bucket.by_source[k] = 0));
      MACHINE_MAINT_KEYS.forEach((k) => (bucket.maintenance[k] = 0));
      return bucket;
    };

    const addToMachineBucket = (bucket, row, count) => {
      bucket.total += count;
      bucket.by_status[row.current_status] =
        (bucket.by_status[row.current_status] || 0) + count;
      bucket.by_source[row.source_type] =
        (bucket.by_source[row.source_type] || 0) + count;
      bucket.maintenance[row.maint_state] =
        (bucket.maintenance[row.maint_state] || 0) + count;
    };

    const machineSummary = createMachineBucket();
    const machineDeptMap = {};

    // Ma trận trạng thái x nguồn máy (giống /api/machines/matrix-stats)
    const machineMatrix = {};
    MACHINE_STATUS_KEYS.forEach((status) => {
      machineMatrix[status] = {};
      MACHINE_SOURCE_KEYS.forEach((source) => {
        machineMatrix[status][source] = 0;
      });
    });

    machineOverviewRows.forEach((r) => {
      const count = Number(r.machine_count || 0);
      addToMachineBucket(machineSummary, r, count);

      if (!machineMatrix[r.current_status])
        machineMatrix[r.current_status] = {};
      machineMatrix[r.current_status][r.source_type] =
        (machineMatrix[r.current_status][r.source_type] || 0) + count;

      if (!machineDeptMap[r.id_department]) {
        machineDeptMap[r.id_department] = {
          id_department: r.id_department,
          name_department: r.name_department,
          ...createMachineBucket(),
          locations_map: {},
        };
      }
      const dept = machineDeptMap[r.id_department];
      addToMachineBucket(dept, r, count);

      if (!dept.locations_map[r.id_location]) {
        dept.locations_map[r.id_location] = {
          id_location: r.id_location,
          name_location: r.name_location,
          ...createMachineBucket(),
        };
      }
      addToMachineBucket(dept.locations_map[r.id_location], r, count);
    });

    // Số máy đang quản lý = tổng - thanh lý - đã trả (mượn/thuê)
    const machineActiveTotal = (bucket) =>
      bucket.total -
      (bucket.by_status.liquidation || 0) -
      (bucket.by_source.borrowed_return || 0) -
      (bucket.by_source.rented_return || 0);

    // Chi tiết (đơn vị x vị trí x trạng thái x nguồn máy) cho drill-down khi bấm
    // vào một ô của bảng "Trạng thái chi tiết". matrix/by_status/by_source chỉ là
    // các tổng biên nên không suy ngược ra được phân bố theo vị trí.
    const machineBreakdownMap = {};
    machineOverviewRows.forEach((r) => {
      const key = `${r.id_department}|${r.id_location}|${r.current_status}|${r.source_type}`;
      if (!machineBreakdownMap[key]) {
        machineBreakdownMap[key] = {
          id_department: r.id_department,
          name_department: r.name_department,
          id_location: r.id_location,
          name_location: r.name_location,
          status: r.current_status,
          source: r.source_type,
          count: 0,
        };
      }
      machineBreakdownMap[key].count += Number(r.machine_count || 0);
    });

    const machineOverviewData = {
      summary: {
        ...machineSummary,
        active_total: machineActiveTotal(machineSummary),
      },
      matrix: machineMatrix,
      breakdown: Object.values(machineBreakdownMap),
      departments: Object.values(machineDeptMap).map((d) => ({
        id_department: d.id_department,
        name_department: d.name_department,
        total: d.total,
        active_total: machineActiveTotal(d),
        by_status: d.by_status,
        by_source: d.by_source,
        maintenance: d.maintenance,
        locations: Object.values(d.locations_map)
          .map((l) => ({
            id_location: l.id_location,
            name_location: l.name_location,
            total: l.total,
            active_total: machineActiveTotal(l),
            by_status: l.by_status,
            by_source: l.by_source,
            maintenance: l.maintenance,
          }))
          .sort((a, b) => b.total - a.total),
      })),
    };

    const airConsumptionData = {
      summary: {
        total_machines: Number(airSummary.total_machines || 0),
        total_volume: Number(airSummary.total_volume || 0),
        avg_volume: Number(airSummary.avg_volume || 0),
        max_volume: Number(airSummary.max_volume || 0),
        min_volume: Number(airSummary.min_volume || 0),
        all_total_machines: Number(airSummary.all_total_machines || 0),
        all_total_volume: Number(airSummary.all_total_volume || 0),
      },
      hierarchy: hierarchyTree,
    };

    res.json({
      success: true,
      data: {
        year: targetYear,
        month: targetMonth,
        inventory: inventorySummary,
        maintenance: {
          summary: {
            total: maintTotal,
            pending: maintPending,
            completed: maintCompleted,
            confirmed: maintConfirmed,
            totalToday: maintTotalToday,
            doneToday: maintDoneToday,
          },
          departments: Object.values(maintDeptMap),
        },
        air_consumption: airConsumptionData,
        machine_overview: machineOverviewData,
      },
    });
  } catch (error) {
    console.error("Error generating monthly report summary:", error);
    res.status(500).json({ success: false, message: error.message });
  }
});
