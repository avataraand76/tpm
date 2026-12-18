// frontend/src/api/api.jsx

import axios from "axios";

// Get API URL from environment variables
const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8081";

const httpConnect = axios.create({
  baseURL: API_URL,
  headers: {
    "Content-Type": "application/json",
  },
});

// Add authorization header to all requests if token exists
httpConnect.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem("token");
    if (token) {
      config.headers["Authorization"] = `Bearer ${token}`;
    }

    // Nếu data là FormData, KHÔNG set Content-Type
    // (để axios tự động set 'multipart/form-data' cùng với 'boundary')
    if (config.data instanceof FormData) {
      // Xóa Content-Type 'application/json' đã set ở trên
      delete config.headers["Content-Type"];
    } else {
      // Nếu không phải FormData, giữ nguyên 'application/json'
      config.headers["Content-Type"] = "application/json";
    }

    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

httpConnect.interceptors.response.use(
  (response) => {
    // Bất kỳ status code nào trong 2xx đều đi vào đây
    return response;
  },
  (error) => {
    // Bất kỳ status code nào ngoài 2xx đều đi vào đây
    if (
      error.response &&
      (error.response.status === 401 || error.response.status === 403)
    ) {
      // 1. Lấy thông báo lỗi (nếu có)
      const message =
        error.response.data?.message || "Phiên đăng nhập hết hạn.";

      // 2. Chỉ thực hiện logout nếu không phải là lỗi từ trang Login
      // (tránh vòng lặp vô tận nếu gõ sai mật khẩu)
      if (!error.config.url.includes("/api/auth/login")) {
        console.error("Authentication Error:", message);

        // 3. Xóa token và user
        localStorage.removeItem("token");
        localStorage.removeItem("user");

        // 4. Tải lại trang để về trang Login
        // Dùng window.location.href để reset toàn bộ state của React (trong AuthContext)
        window.location.href = "/login";

        // (Tùy chọn: Hiển thị thông báo trước khi reload)
        // alert("Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại.");
      }
    }

    // Trả về lỗi để các hàm (ví dụ: .catch() trong handleSubmit) có thể xử lý tiếp
    return Promise.reject(error);
  }
);

// API functions for all endpoints
export const api = {
  // MARK: LOGIN
  login: async (data) => {
    const response = await httpConnect.post("/api/auth/login", data);
    return response.data;
  },

  auth: {
    getPermissions: async () => {
      const response = await httpConnect.get("/api/auth/permissions");
      return response.data;
    },
  },

  // MARK: MACHINES
  machines: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/machines", {
        params,
        paramsSerializer: (params) => {
          // Serializer tùy chỉnh để xử lý mảng đúng cách cho Express
          const searchParams = new URLSearchParams();
          for (const key in params) {
            const value = params[key];

            if (Array.isArray(value)) {
              // Nếu là mảng, lặp qua và append từng giá trị
              // Kết quả: &type_machines=A&type_machines=B
              value.forEach((v) => searchParams.append(key, v));
            } else if (value !== undefined && value !== null) {
              // Nếu không phải mảng, append bình thường
              searchParams.append(key, value);
            }
          }
          return searchParams.toString();
        },
      });
      return response.data;
    },
    getStats: async () => {
      const response = await httpConnect.get("/api/machines/stats");
      return response.data;
    },
    getMatrixStats: async () => {
      const response = await httpConnect.get("/api/machines/matrix-stats");
      return response.data;
    },
    getStatsByType: async () => {
      const response = await httpConnect.get("/api/machines/stats-by-type");
      return response.data;
    },
    getDistinctValues: async (params = {}) => {
      // params chứa: field, và tất cả các filters hiện tại (type_machines, ...)
      const response = await httpConnect.get("/api/machines/distinct-values", {
        params,
        // Serializer quan trọng để gửi mảng params đúng định dạng cho Express
        paramsSerializer: (params) => {
          const searchParams = new URLSearchParams();
          for (const key in params) {
            const value = params[key];
            if (Array.isArray(value)) {
              value.forEach((v) => searchParams.append(key, v));
            } else if (value !== undefined && value !== null) {
              searchParams.append(key, value);
            }
          }
          return searchParams.toString();
        },
      });
      return response.data;
    },
    getById: async (uuid) => {
      const response = await httpConnect.get(`/api/machines/${uuid}`);
      return response.data;
    },
    getDefaultSpecs: async (params) => {
      const response = await httpConnect.get("/api/machines/default-specs", {
        params,
      });
      return response.data;
    },
    create: async (data) => {
      const response = await httpConnect.post("/api/machines", data);
      return response.data;
    },
    update: async (uuid, data) => {
      const response = await httpConnect.put(`/api/machines/${uuid}`, data);
      return response.data;
    },
    search: async (searchTerm, params = {}) => {
      // Đảm bảo params bao gồm cả tham số search term
      const allParams = { ...params, search: searchTerm };
      const response = await httpConnect.get(`/api/machines/search`, {
        params: allParams,
      });
      return response.data;
    },
    getBySerial: async (serial, params = {}) => {
      const response = await httpConnect.get(
        `/api/machines/by-serial/${serial}`,
        { params }
      );
      return response.data;
    },
    getByRfidList: async (data) => {
      const response = await httpConnect.post(
        "/api/machines/by-rfid-list",
        data
      );
      return response.data;
    },
    batchImport: async (data) => {
      const response = await httpConnect.post(
        "/api/machines/batch-import",
        data
      );
      return response.data;
    },
    batchCheckSerials: async (data) => {
      // data = { serials: [...] }
      const response = await httpConnect.post(
        "/api/machines/batch-check-serials",
        data
      );
      return response.data;
    },
    batchUpdateRfid: async (data) => {
      // data = { updates: [{ serial, rfid }, ...] }
      const response = await httpConnect.post(
        "/api/machines/batch-update-rfid",
        data
      );
      return response.data;
    },
    getNextCode: async (prefix) => {
      const response = await httpConnect.get("/api/machines/next-code", {
        params: { prefix },
      });
      return response.data;
    },
    resolveTarget: async (keywordOrKeywords) => {
      // Hỗ trợ cả keyword đơn hoặc mảng keywords
      const payload = Array.isArray(keywordOrKeywords)
        ? { keywords: keywordOrKeywords }
        : { keyword: keywordOrKeywords };
      const response = await httpConnect.post(
        "/api/machines/resolve-target",
        payload
      );
      return response.data;
    },
    getMachineTypes: async () => {
      const response = await httpConnect.get("/api/machine-types");
      return response.data;
    },
    getMachineTypeAttributes: async (typeUuid) => {
      const response = await httpConnect.get(
        `/api/machine-types/${typeUuid}/attributes`
      );
      return response.data;
    },
    getMachineManufacturers: async () => {
      const response = await httpConnect.get("/api/machine-manufacturers");
      return response.data;
    },
    getMachineSuppliers: async () => {
      const response = await httpConnect.get("/api/machine-suppliers");
      return response.data;
    },
    getCategories: async () => {
      const response = await httpConnect.get("/api/categories");
      return response.data;
    },
  },

  // MARK: DEPARTMENTS
  departments: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/departments", { params });
      return response.data;
    },
  },

  // MARK: LOCATIONS
  locations: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/locations", { params });
      return response.data;
    },
  },

  // MARK: IMPORTS
  imports: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/imports", { params });
      return response.data;
    },
    getById: async (uuid) => {
      const response = await httpConnect.get(`/api/imports/${uuid}`);
      return response.data;
    },
    create: async (data) => {
      const response = await httpConnect.post("/api/imports", data);
      return response.data;
    },
    update: async (uuid, data) => {
      const response = await httpConnect.put(`/api/imports/${uuid}`, data);
      return response.data;
    },
    complete: async (uuid) => {
      const response = await httpConnect.put(`/api/imports/${uuid}/complete`);
      return response.data;
    },
    updateStatus: async (uuid, status) => {
      const response = await httpConnect.put(`/api/imports/${uuid}/status`, {
        status,
      });
      return response.data;
    },
    getStats: async () => {
      const response = await httpConnect.get("/api/imports/stats");
      return response.data;
    },
  },

  // MARK: EXPORTS
  exports: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/exports", { params });
      return response.data;
    },
    getById: async (uuid) => {
      const response = await httpConnect.get(`/api/exports/${uuid}`);
      return response.data;
    },
    create: async (data) => {
      const response = await httpConnect.post("/api/exports", data);
      return response.data;
    },
    updateStatus: async (uuid, status) => {
      const response = await httpConnect.put(`/api/exports/${uuid}/status`, {
        status,
      });
      return response.data;
    },
    updateVehicleNumber: async (uuid, vehicle_number) => {
      const response = await httpConnect.put(
        `/api/exports/${uuid}/vehicle-number`,
        { vehicle_number }
      );
      return response.data;
    },
    confirm: async (uuid) => {
      const response = await httpConnect.put(`/api/exports/${uuid}/confirm`);
      return response.data;
    },
    getStats: async () => {
      const response = await httpConnect.get("/api/exports/stats");
      return response.data;
    },
  },

  // MARK: INTERNAL TRANSFERS
  internal_transfers: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/internal-transfers", {
        params,
      });
      return response.data;
    },
    getById: async (uuid) => {
      const response = await httpConnect.get(`/api/internal-transfers/${uuid}`);
      return response.data;
    },
    create: async (data) => {
      const response = await httpConnect.post("/api/internal-transfers", data);
      return response.data;
    },
    confirm: async (uuid) => {
      const response = await httpConnect.put(
        `/api/internal-transfers/${uuid}/confirm`
      );
      return response.data;
    },
    approve: async (uuid) => {
      const response = await httpConnect.put(
        `/api/internal-transfers/${uuid}/approve`
      );
      return response.data;
    },
    cancel: async (uuid) => {
      const response = await httpConnect.put(
        `/api/internal-transfers/${uuid}/cancel`
      );
      return response.data;
    },
    getStats: async () => {
      const response = await httpConnect.get("/api/internal-transfers/stats");
      return response.data;
    },
  },

  // MARK: LOCATION TRACKING
  tracking: {
    getMachinesByLocation: async (locationUuid, params = {}) => {
      const response = await httpConnect.get(
        `/api/locations/${locationUuid}/machines`,
        {
          params,
          paramsSerializer: (params) => {
            const searchParams = new URLSearchParams();
            for (const key in params) {
              const value = params[key];
              if (Array.isArray(value)) {
                value.forEach((v) => searchParams.append(key, v));
              } else if (value !== undefined && value !== null) {
                searchParams.append(key, value);
              }
            }
            return searchParams.toString();
          },
        }
      );
      return response.data;
    },
    getMachinesByDepartment: async (departmentUuid, params = {}) => {
      const response = await httpConnect.get(
        `/api/departments/${departmentUuid}/machines`,
        {
          params,
          paramsSerializer: (params) => {
            const searchParams = new URLSearchParams();
            for (const key in params) {
              const value = params[key];
              if (Array.isArray(value)) {
                value.forEach((v) => searchParams.append(key, v));
              } else if (value !== undefined && value !== null) {
                searchParams.append(key, value);
              }
            }
            return searchParams.toString();
          },
        }
      );
      return response.data;
    },
    getMachineStatsByTypeAtLocation: async (locationUuid) => {
      const response = await httpConnect.get(
        `/api/locations/${locationUuid}/stats-by-type`
      );
      return response.data;
    },
    getMachineStatsByTypeAtDepartment: async (departmentUuid) => {
      const response = await httpConnect.get(
        `/api/departments/${departmentUuid}/stats-by-type`
      );
      return response.data;
    },
    getMatrixStatsByLocation: async (locationUuid) => {
      const response = await httpConnect.get(
        `/api/locations/${locationUuid}/matrix-stats`
      );
      return response.data;
    },
    getMatrixStatsByDepartment: async (departmentUuid) => {
      const response = await httpConnect.get(
        `/api/departments/${departmentUuid}/matrix-stats`
      );
      return response.data;
    },
    getMachineHistory: async (machineUuid) => {
      const response = await httpConnect.get(
        `/api/machines/${machineUuid}/history`
      );
      return response.data;
    },
    updateMachineLocationsDirectly: async (data) => {
      const response = await httpConnect.post(
        "/api/locations/update-machines",
        data
      );
      return response.data;
    },
  },

  // MARK: ADMIN
  admin: {
    getCategories: async () => {
      const response = await httpConnect.get("/api/admin/categories");
      return response.data;
    },
    createCategory: async (data) => {
      const response = await httpConnect.post("/api/admin/categories", data);
      return response.data;
    },
    updateCategory: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/categories/${uuid}`,
        data
      );
      return response.data;
    },
    getHiTimeSheetDepartments: async () => {
      const response = await httpConnect.get(
        "/api/admin/hitimesheet-departments"
      );
      return response.data;
    },
    getDepartmentsWithLocations: async () => {
      const response = await httpConnect.get(
        "/api/admin/departments-with-locations"
      );
      return response.data;
    },
    createDepartment: async (data) => {
      const response = await httpConnect.post("/api/admin/departments", data);
      return response.data;
    },
    updateDepartment: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/departments/${uuid}`,
        data
      );
      return response.data;
    },
    createLocation: async (data) => {
      const response = await httpConnect.post("/api/admin/locations", data);
      return response.data;
    },
    updateLocation: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/locations/${uuid}`,
        data
      );
      return response.data;
    },
    getAllPermissions: async () => {
      const response = await httpConnect.get("/api/admin/permissions");
      return response.data;
    },
    searchUsers: async (query) => {
      const response = await httpConnect.get("/api/admin/users/search", {
        params: { query },
      });
      return response.data;
    },
    getUserPermissions: async (ma_nv) => {
      const response = await httpConnect.get("/api/admin/users/permissions", {
        params: { ma_nv },
      });
      return response.data;
    },
    updateUserPermissions: async (ma_nv, permissions) => {
      // permissions là mảng TÊN: ['admin', 'edit']
      const response = await httpConnect.put("/api/admin/users/permissions", {
        ma_nv,
        permissions,
      });
      return response.data;
    },
    // Machine Types
    getMachineTypes: async () => {
      const response = await httpConnect.get("/api/machine-types");
      return response.data;
    },
    createMachineType: async (data) => {
      const response = await httpConnect.post("/api/admin/machine-types", data);
      return response.data;
    },
    updateMachineType: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/machine-types/${uuid}`,
        data
      );
      return response.data;
    },
    deleteMachineType: async (uuid) => {
      const response = await httpConnect.delete(
        `/api/admin/machine-types/${uuid}`
      );
      return response.data;
    },
    // Machine Attributes
    getMachineAttributes: async () => {
      const response = await httpConnect.get("/api/machine-attributes");
      return response.data;
    },
    createMachineAttribute: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/machine-attributes",
        data
      );
      return response.data;
    },
    updateMachineAttribute: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/machine-attributes/${uuid}`,
        data
      );
      return response.data;
    },
    deleteMachineAttribute: async (uuid) => {
      const response = await httpConnect.delete(
        `/api/admin/machine-attributes/${uuid}`
      );
      return response.data;
    },
    linkAttributeToType: async (typeUuid, attributeUuid) => {
      const response = await httpConnect.post(
        `/api/admin/machine-types/${typeUuid}/attributes`,
        { attribute_uuid: attributeUuid }
      );
      return response.data;
    },
    unlinkAttributeFromType: async (typeUuid, attributeUuid) => {
      const response = await httpConnect.delete(
        `/api/admin/machine-types/${typeUuid}/attributes/${attributeUuid}`
      );
      return response.data;
    },
    getMachineTypeAttributeSpecs: async (typeUuid) => {
      const response = await httpConnect.get(
        `/api/admin/machine-type-attribute-specs/${typeUuid}`
      );
      return response.data;
    },
    saveMachineTypeAttributeSpec: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/machine-type-attribute-specs",
        data
      );
      return response.data;
    },
    // Machine Manufacturers
    getMachineManufacturers: async () => {
      const response = await httpConnect.get("/api/machine-manufacturers");
      return response.data;
    },
    createMachineManufacturer: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/machine-manufacturers",
        data
      );
      return response.data;
    },
    updateMachineManufacturer: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/machine-manufacturers/${uuid}`,
        data
      );
      return response.data;
    },
    deleteMachineManufacturer: async (uuid) => {
      const response = await httpConnect.delete(
        `/api/admin/machine-manufacturers/${uuid}`
      );
      return response.data;
    },
    // Machine Suppliers
    getMachineSuppliers: async () => {
      const response = await httpConnect.get("/api/machine-suppliers");
      return response.data;
    },
    createMachineSupplier: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/machine-suppliers",
        data
      );
      return response.data;
    },
    updateMachineSupplier: async (uuid, data) => {
      const response = await httpConnect.put(
        `/api/admin/machine-suppliers/${uuid}`,
        data
      );
      return response.data;
    },
    deleteMachineSupplier: async (uuid) => {
      const response = await httpConnect.delete(
        `/api/admin/machine-suppliers/${uuid}`
      );
      return response.data;
    },
    getMachineRfids: async () => {
      const response = await httpConnect.get("/api/admin/machine-rfids");
      return response.data;
    },
    getMachineRfidHistory: async (uuid) => {
      const response = await httpConnect.get(
        `/api/admin/machine-rfids/${uuid}/history`
      );
      return response.data;
    },
    // Maintenance matrix
    getMaintenanceContents: async () => {
      const response = await httpConnect.get("/api/admin/maintenance-contents");
      return response.data;
    },
    addMaintenanceContent: async (name) => {
      const response = await httpConnect.post(
        "/api/admin/maintenance-contents",
        {
          name_maintenance_content: name,
        }
      );
      return response.data;
    },
    updateMaintenanceContent: async (id, name) => {
      const response = await httpConnect.put(
        `/api/admin/maintenance-contents/${id}`,
        {
          name_maintenance_content: name,
        }
      );
      return response.data;
    },
    deleteMaintenanceContent: async (id) => {
      const response = await httpConnect.delete(
        `/api/admin/maintenance-contents/${id}`
      );
      return response.data;
    },
    getMachineTypesForMatrix: async () => {
      const response = await httpConnect.get(
        "/api/admin/machine-types-for-matrix"
      );
      return response.data;
    },
    getMaintenanceMatrix: async () => {
      const response = await httpConnect.get("/api/admin/maintenance-matrix");
      return response.data;
    },
    saveMaintenanceMatrix: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/maintenance-matrix",
        data
      );
      return response.data;
    },
    getMaintenanceSchedule: async () => {
      const response = await httpConnect.get("/api/admin/maintenance-schedule");
      return response.data;
    },
    saveMaintenanceSchedule: async (data) => {
      const response = await httpConnect.post(
        "/api/admin/maintenance-schedule",
        data
      );
      return response.data;
    },
    autoCreateMaintenanceSchedule: async () => {
      const response = await httpConnect.post(
        "/api/admin/auto-create-maintenance-schedule"
      );
      return response.data;
    },
    addBreakdown: async (name_maintenance_breakdown) => {
      const response = await httpConnect.post(
        "/api/admin/maintenance-breakdowns",
        {
          name_maintenance_breakdown,
        }
      );
      return response.data;
    },
    updateBreakdown: async (uuid, name_maintenance_breakdown) => {
      const response = await httpConnect.put(
        `/api/admin/maintenance-breakdowns/${uuid}`,
        {
          name_maintenance_breakdown,
        }
      );
      return response.data;
    },
    deleteBreakdown: async (uuid) => {
      const response = await httpConnect.delete(
        `/api/admin/maintenance-breakdowns/${uuid}`
      );
      return response.data;
    },
  },

  // MARK: TEST PROPOSALS
  test_proposals: {
    create: async (data) => {
      // data là FormData chứa file và text
      const response = await httpConnect.post(
        "/api/test-proposals/create",
        data
      );
      return response.data;
    },
  },

  // MARK: INVENTORY CHECK
  inventory: {
    getAll: async (params = {}) => {
      const response = await httpConnect.get("/api/inventory-checks", {
        params,
      });
      return response.data;
    },
    getById: async (uuid) => {
      const response = await httpConnect.get(`/api/inventory-checks/${uuid}`);
      return response.data;
    },
    create: async (data) => {
      // data: { check_date, note, department_uuids: [] }
      const response = await httpConnect.post("/api/inventory-checks", data);
      return response.data;
    },
    scanLocation: async (uuid, data) => {
      // data: { department_uuid, location_uuid, scanned_machines: [...] }
      const response = await httpConnect.post(
        `/api/inventory-checks/${uuid}/scan`,
        data
      );
      return response.data;
    },
    submit: async (uuid) => {
      const response = await httpConnect.put(
        `/api/inventory-checks/${uuid}/submit`
      );
      return response.data;
    },
    addDepartments: async (uuid, data) => {
      // data: { department_uuids: [] }
      const response = await httpConnect.post(
        `/api/inventory-checks/${uuid}/add-departments`,
        data
      );
      return response.data;
    },
    getStats: async () => {
      const response = await httpConnect.get("/api/inventory-checks/stats");
      return response.data;
    },
    getRecurringMissed: async (params = {}) => {
      const response = await httpConnect.get(
        "/api/inventory-checks/recurring-missed-machines",
        { params }
      );
      return response.data;
    },
    getMissingMachines: async (uuid, params) => {
      const response = await httpConnect.get(
        `/api/inventory-checks/${uuid}/missing-machines`,
        { params }
      );
      return response.data;
    },
    confirmMissingMachines: async (uuid, data) => {
      // data: { department_uuid, machine_uuids: [] }
      const response = await httpConnect.put(
        `/api/inventory-checks/${uuid}/confirm-missing`,
        data
      );
      return response.data;
    },
  },

  // MARK: MAINTENANCE SCHEDULE DETAIL
  maintenance: {
    getScheduleDetail: async (params = {}) => {
      const response = await httpConnect.get(
        "/api/maintenance-schedule-detail",
        { params }
      );
      return response.data;
    },
    updateScheduleStatus: async (uuid, status, files = []) => {
      const formData = new FormData();
      formData.append("status", status);
      (files || []).forEach((f) => formData.append("attachments", f));
      const response = await httpConnect.put(
        `/api/maintenance-schedule-detail/${uuid}/status`,
        formData,
        { headers: { "Content-Type": "multipart/form-data" } }
      );
      return response.data;
    },
    getMachineHistory: async (id_machine) => {
      const response = await httpConnect.get(
        `/api/maintenance-schedule-detail/machine/${id_machine}`
      );
      return response.data;
    },
    getMachineByRfid: async (rfid, year, month) => {
      const params = {};
      if (year) params.year = year;
      if (month) params.month = month;
      const response = await httpConnect.get(
        `/api/maintenance-schedule-detail/by-rfid/${encodeURIComponent(rfid)}`,
        { params }
      );
      return response.data;
    },
    getMachineBySerial: async (serial, year, month) => {
      const params = {};
      if (year) params.year = year;
      if (month) params.month = month;
      const response = await httpConnect.get(
        `/api/maintenance-schedule-detail/by-serial/${encodeURIComponent(serial)}`,
        { params }
      );
      return response.data;
    },
    getBulkMaintenanceByRfid: async (data) => {
      // data: { rfid_list: [...], year, month }
      const response = await httpConnect.post(
        "/api/maintenance-schedule-detail/by-rfid-list",
        data
      );
      return response.data;
    },
    getBreakdowns: async () => {
      const response = await httpConnect.get("/api/maintenance-breakdowns");
      return response.data;
    },
    updateBreakdownDetail: async (uuid, breakdown_detail) => {
      const response = await httpConnect.put(
        `/api/maintenance-schedule-detail/${uuid}/breakdown-detail`,
        { breakdown_detail }
      );
      return response.data;
    },
  },

  // MARK: REPORTS
  reports: {
    getMonthlySummary: async (year, month) => {
      const response = await httpConnect.get("/api/reports/monthly-summary", {
        params: { year, month },
      });
      return response.data;
    },
  },
};

export default httpConnect;
