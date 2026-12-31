import jwt from "jsonwebtoken";
import Admin from "../models/Admin.js";

export const protectAdmin = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  } else if (req.cookies && req.cookies.adminToken) {
    token = req.cookies.adminToken;
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized. Please login to access this resource.",
    });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.admin = await Admin.findById(decoded.id).select("-password");

    if (!req.admin) {
      return res.status(401).json({
        success: false,
        message: "Admin account not found.",
      });
    }

    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token.",
    });
  }
};

/**
 * Auth middleware for native browser streaming CSV exports.
 * Accepts standard Bearer header / cookie OR a short-lived single-purpose downloadToken JWT.
 */
export const protectAdminExport = async (req, res, next) => {
  let token;
  let isDownloadToken = false;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  } else if (req.cookies && req.cookies.adminToken) {
    token = req.cookies.adminToken;
  } else if (typeof req.query.downloadToken === "string" && req.query.downloadToken.trim() !== "") {
    token = req.query.downloadToken.trim();
    isDownloadToken = true;
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized. Please login to export survey data.",
    });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (isDownloadToken && decoded.purpose !== "survey_csv_export") {
      return res.status(401).json({
        success: false,
        message: "Invalid download token scope.",
      });
    }

    req.admin = await Admin.findById(decoded.id).select("-password");

    if (!req.admin) {
      return res.status(401).json({
        success: false,
        message: "Admin account not found.",
      });
    }

    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Export link expired or invalid. Please click Export CSV again.",
    });
  }
};
