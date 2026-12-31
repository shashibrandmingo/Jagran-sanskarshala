import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import SurveySubmission from "../models/SurveySubmission.js";
import { SURVEY_QUESTIONS } from "../constants/surveyQuestions.js";

const MAX_SELECTED_EXPORT = 500;
const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;
const EXPORT_BATCH_SIZE = 250;

// Reuse a single Intl.DateTimeFormat instance (50-100x faster than calling toLocaleString per row on 300k+ records)
const istDateFormatter = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
  timeZone: "Asia/Kolkata",
});

/**
 * Helper to format createdAt timestamp in IST consistently across endpoints
 */
const formatSubmittedOn = (date) => {
  if (!date) return "-";
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "-";
  return istDateFormatter.format(d);
};

/**
 * Helper to escape CSV fields properly (single-line safe for Excel)
 */
const escapeCsvField = (val) => {
  if (val === null || val === undefined) return '""';
  let str = String(val);
  if (str.includes("\r") || str.includes("\n")) {
    str = str.replace(/[\r\n]+/g, " ");
  }
  if (str.includes('"')) {
    str = str.replace(/"/g, '""');
  }
  return `"${str}"`;
};

/**
 * Helper to format single or multi-select survey answer consistently
 */
const formatAnswerValue = (ans) => {
  if (Array.isArray(ans)) {
    const cleaned = ans
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== "")
      .map((v) => String(v).trim());
    return cleaned.length > 0 ? cleaned.join(", ") : "Not Answered";
  }
  if (ans === null || ans === undefined || String(ans).trim() === "") {
    return "Not Answered";
  }
  return String(ans);
};

/**
 * @desc    Submit a new Survey Response (Student or Parent)
 * @route   POST /api/v1/survey/submit
 * @access  Public
 */
export const submitSurvey = async (req, res) => {
  try {
    const {
      type,
      firstName,
      lastName,
      email,
      mobile,
      dob,
      gender,
      occupation,
      studentClass,
      state,
      city,
      school,
      answers,
      grade,
    } = req.body;

    // Basic Validations
    if (!type || !["Student", "Parent"].includes(type)) {
      return res.status(400).json({
        success: false,
        message: "Invalid or missing survey type. Must be 'Student' or 'Parent'.",
      });
    }

    if (!firstName || !lastName || !email || !state || !city) {
      return res.status(400).json({
        success: false,
        message: "All mandatory profile fields must be provided.",
      });
    }

    const cleanMobile = mobile ? String(mobile).trim() : "";

    if (type === "Parent" && !cleanMobile) {
      return res.status(400).json({
        success: false,
        message: "Mobile number is required for Parent survey.",
      });
    }

    if (cleanMobile && !/^[0-9]{10}$/.test(cleanMobile)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid 10-digit mobile number.",
      });
    }

    // Check duplicate mobile per form type
    if (cleanMobile) {
      const existingSubmission = await SurveySubmission.findOne({
        mobile: cleanMobile,
        type: type,
      }).lean();

      if (existingSubmission) {
        const typeLabelHindi = type === "Student" ? "छात्र" : "अभिभावक";
        return res.status(400).json({
          success: false,
          code: "DUPLICATE_MOBILE",
          message: `You have already submitted a ${type} survey using this mobile number (${cleanMobile}). / आप इस मोबाइल नंबर (${cleanMobile}) से पहले ही ${typeLabelHindi} सर्वेक्षण भर चुके हैं।`,
        });
      }
    }

    // Create Survey Submission Document
    const newSubmission = await SurveySubmission.create({
      type,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.trim().toLowerCase(),
      mobile: cleanMobile || "-",
      dob: dob || "-",
      gender: gender || "-",
      occupation: occupation || "-",
      studentClass: studentClass || "-",
      state: state.trim(),
      city: city.trim(),
      school: school || "-",
      answers: answers || {},
      grade: ["A++", "A+", "A"].includes(grade) ? grade : "A",
    });

    return res.status(201).json({
      success: true,
      message: `${type} Survey submission recorded successfully!`,
      data: newSubmission,
    });
  } catch (error) {
    console.error("Survey submission error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while submitting the survey. Please try again.",
    });
  }
};

const escapeRegex = (string) => {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

/**
 * Helper to build Mongo query filter from request params
 */
const buildSurveyQuery = (params) => {
  const { search, tab, state, city, school, startDate, endDate } = params;
  const query = {};

  if (tab === "student") {
    query.type = "Student";
  } else if (tab === "parent") {
    query.type = "Parent";
  }

  if (state && state !== "all") query.state = state;
  if (city && city !== "all") query.city = city;
  if (school && school !== "all") query.school = school;
  if (params.grade && params.grade !== "all") query.grade = params.grade;

  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) {
      const start = new Date(startDate);
      start.setHours(0, 0, 0, 0);
      query.createdAt.$gte = start;
    }
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.createdAt.$lte = end;
    }
  }

  if (search && search.trim() !== "") {
    const trimmed = search.trim();
    // If search looks like a 10 digit number, match mobile directly
    if (/^\d{10}$/.test(trimmed)) {
      query.mobile = trimmed;
    } else {
      const safePattern = escapeRegex(trimmed);
      const searchRegex = new RegExp(safePattern, "i");
      query.$or = [
        { firstName: searchRegex },
        { lastName: searchRegex },
        { email: searchRegex },
        { mobile: searchRegex },
        { school: searchRegex },
        { city: searchRegex },
        { state: searchRegex },
      ];
    }
  }

  return query;
};

/**
 * @desc    Get Paginated Survey Submissions (Fast & Lean for Admin Table)
 * @route   GET /api/v1/survey/all
 * @access  Protected (Admin)
 */
export const getAllSurveys = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;

    const query = buildSurveyQuery(req.query);

    // Parallel count & paginated fetch without heavy answers field
    const [total, submissions] = await Promise.all([
      SurveySubmission.countDocuments(query),
      SurveySubmission.find(query)
        .select("-answers")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    // Format for Admin Dashboard
    const formattedData = submissions.map((item, idx) => ({
      id: String(item._id).substring(18, 24).toUpperCase() || String(102500 - (skip + idx)),
      _id: item._id,
      firstName: item.firstName,
      lastName: item.lastName,
      email: item.email,
      mobile: item.mobile,
      dob: item.dob,
      gender: item.gender,
      type: item.type,
      occupation: item.occupation,
      studentClass: item.studentClass,
      state: item.state,
      city: item.city,
      school: item.school,
      grade: item.grade || "A",
      submittedOn: item.createdAt
        ? new Date(item.createdAt).toLocaleString("en-IN", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
            timeZone: "Asia/Kolkata",
          })
        : "-",
    }));

    return res.status(200).json({
      success: true,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
      data: formattedData,
    });
  } catch (error) {
    console.error("Get surveys error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching survey submissions.",
    });
  }
};

/**
 * @desc    Get single Survey full details (including answers)
 * @route   GET /api/v1/survey/detail/:id
 * @access  Protected (Admin)
 */
export const getSurveyDetails = async (req, res) => {
  try {
    const { id } = req.params;
    const survey = await SurveySubmission.findById(id).lean();

    if (!survey) {
      return res.status(404).json({
        success: false,
        message: "Survey submission not found.",
      });
    }

    return res.status(200).json({
      success: true,
      data: survey,
    });
  } catch (error) {
    console.error("Get survey detail error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching survey details.",
    });
  }
};

/**
 * @desc    Fetch selected Survey submissions with full Q&A answers (indexed _id lookup, capped batch)
 * @route   POST /api/v1/survey/export-selected
 * @access  Protected (Admin)
 */
export const exportSelectedSurveys = async (req, res) => {
  try {
    const rawIds = req.body?.ids;

    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Please provide a non-empty array of survey IDs.",
      });
    }

    const uniqueIds = Array.from(
      new Set(
        rawIds
          .map((id) => (typeof id === "string" ? id.trim() : String(id || "").trim()))
          .filter((id) => OBJECT_ID_REGEX.test(id))
      )
    );

    if (uniqueIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid survey IDs provided.",
      });
    }

    if (uniqueIds.length > MAX_SELECTED_EXPORT) {
      return res.status(400).json({
        success: false,
        message: `Maximum ${MAX_SELECTED_EXPORT} surveys can be fetched per batch.`,
      });
    }

    const objectIds = uniqueIds.map((id) => new mongoose.Types.ObjectId(id));

    const submissions = await SurveySubmission.find({
      _id: { $in: objectIds },
    })
      .select(
        "_id type firstName lastName email mobile dob gender occupation studentClass state city school grade answers createdAt"
      )
      .sort({ createdAt: -1 })
      .lean();

    const formattedData = submissions.map((item, idx) => ({
      id: String(item._id).substring(18, 24).toUpperCase() || String(idx + 1),
      _id: item._id,
      firstName: item.firstName,
      lastName: item.lastName,
      email: item.email,
      mobile: item.mobile,
      dob: item.dob,
      gender: item.gender,
      type: item.type,
      occupation: item.occupation,
      studentClass: item.studentClass,
      state: item.state,
      city: item.city,
      school: item.school,
      grade: item.grade || "A",
      answers: item.answers && typeof item.answers === "object" ? item.answers : {},
      createdAt: item.createdAt || null,
      submittedOn: formatSubmittedOn(item.createdAt),
    }));

    return res.status(200).json({
      success: true,
      count: formattedData.length,
      data: formattedData,
    });
  } catch (error) {
    console.error("Export selected surveys error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching selected survey responses.",
    });
  }
};

/**
 * @desc    Get Survey Summary Statistics (Total, Parent, Student, Today counts)
 * @route   GET /api/v1/survey/stats
 * @access  Protected (Admin)
 */
export const getSurveyStats = async (req, res) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [total, studentCount, parentCount, todayCount, gradeA2, gradeA1, gradeA0] = await Promise.all([
      SurveySubmission.estimatedDocumentCount(),
      SurveySubmission.countDocuments({ type: "Student" }),
      SurveySubmission.countDocuments({ type: "Parent" }),
      SurveySubmission.countDocuments({ createdAt: { $gte: todayStart } }),
      SurveySubmission.countDocuments({ grade: "A++" }),
      SurveySubmission.countDocuments({ grade: "A+" }),
      SurveySubmission.countDocuments({ grade: "A" }),
    ]);

    return res.status(200).json({
      success: true,
      stats: {
        total,
        studentCount,
        parentCount,
        todayCount,
        gradeA2,
        gradeA1,
        gradeA0,
      },
    });
  } catch (error) {
    console.error("Get survey stats error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching survey stats.",
    });
  }
};

/**
 * @desc    Mint a short-lived (60s), single-purpose token for native browser CSV download
 * @route   POST /api/v1/survey/export-token
 * @access  Protected (Admin)
 */
export const createExportToken = async (req, res) => {
  try {
    const token = jwt.sign(
      { id: req.admin._id, purpose: "survey_csv_export" },
      process.env.JWT_SECRET,
      { expiresIn: "60s" }
    );

    return res.status(200).json({
      success: true,
      token,
      expiresIn: 60,
    });
  } catch (error) {
    console.error("Create export token error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create export download token.",
    });
  }
};

/**
 * @desc    Stream full survey data export WITH Q1-Q15 Q&A as CSV (fast gzip level-1 + Node pipeline)
 *          Handles 328k+ records with ~30MB constant backend RAM and ~12-18MB network transfer.
 * @route   GET /api/v1/survey/export
 * @access  Protected (Admin Bearer/Cookie OR scoped 60s downloadToken)
 */
export const exportSurveysCsv = async (req, res) => {
  let cursor = null;

  try {
    const query = buildSurveyQuery(req.query);

    // Disable per-request Node timeouts so slower downloads never drop mid-stream
    req.setTimeout(0);
    res.setTimeout(0);

    const timestamp = new Date().toISOString().slice(0, 10);
    const acceptsGzip = /\bgzip\b/i.test(req.headers["accept-encoding"] || "");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="Jagran_Sanskarshaala_Grades_${timestamp}.csv"`
    );
    // no-transform skips Express compression's slow Brotli middleware; we handle fast gzip level 1 directly
    res.setHeader("Cache-Control", "no-store, no-transform");
    // Instruct Nginx not to buffer the streamed response
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("Vary", "Accept-Encoding");

    if (acceptsGzip) {
      res.setHeader("Content-Encoding", "gzip");
    }

    res.flushHeaders();

    // CSV Header row: existing 15 basic columns + Q1..Q15 bilingual question columns
    const questionHeaders = SURVEY_QUESTIONS.map(
      (q, idx) => escapeCsvField(`Q${idx + 1}. ${q.question}`)
    );
    const headerLine =
      [
        "ID",
        "Type",
        "First Name",
        "Last Name",
        "Email",
        "Mobile",
        "Gender",
        "Date of Birth",
        "State",
        "City",
        "School",
        "Class",
        "Occupation",
        "Grade",
        "Submitted On",
      ]
        .map(escapeCsvField)
        .concat(questionHeaders)
        .join(",") + "\n";

    // Mongo cursor with explicit projection (includes answers), batchSize 500, and disk-safe sort
    cursor = SurveySubmission.find(query)
      .select(
        "_id type firstName lastName email mobile gender dob state city school studentClass occupation grade answers createdAt"
      )
      .sort({ createdAt: -1 })
      .allowDiskUse(true)
      .lean()
      .cursor({ batchSize: 500 });

    const activeCursor = cursor;

    async function* generateCsvChunks() {
      try {
        // UTF-8 BOM for Microsoft Excel compatibility (Hindi + English)
        yield "\uFEFF" + headerLine;

        let batch = [];
        let count = 0;

        for await (const doc of activeCursor) {
          count++;
          const rowId = doc._id
            ? String(doc._id).substring(18, 24).toUpperCase() || count
            : count;
          const answersObj =
            doc.answers && typeof doc.answers === "object" ? doc.answers : {};

          const row = [
            escapeCsvField(rowId),
            escapeCsvField(doc.type || "-"),
            escapeCsvField(doc.firstName || "-"),
            escapeCsvField(doc.lastName || "-"),
            escapeCsvField(doc.email || "-"),
            escapeCsvField(doc.mobile || "-"),
            escapeCsvField(doc.gender || "-"),
            escapeCsvField(doc.dob || "-"),
            escapeCsvField(doc.state || "-"),
            escapeCsvField(doc.city || "-"),
            escapeCsvField(doc.school || "-"),
            escapeCsvField(doc.studentClass || "-"),
            escapeCsvField(doc.occupation || "-"),
            escapeCsvField(doc.grade || "A"),
            escapeCsvField(formatSubmittedOn(doc.createdAt)),
          ];

          for (let i = 0; i < SURVEY_QUESTIONS.length; i++) {
            row.push(escapeCsvField(formatAnswerValue(answersObj[SURVEY_QUESTIONS[i].id])));
          }

          batch.push(row.join(","));

          if (batch.length >= EXPORT_BATCH_SIZE) {
            const chunk = batch.join("\n") + "\n";
            batch = [];
            yield chunk;
          }
        }

        if (batch.length > 0) {
          yield batch.join("\n") + "\n";
        }
      } finally {
        await activeCursor.close().catch(() => {});
      }
    }

    const csvSource = Readable.from(generateCsvChunks(), { objectMode: false });

    if (acceptsGzip) {
      const gzip = zlib.createGzip({ level: 1, chunkSize: 64 * 1024 });
      await pipeline(csvSource, gzip, res);
    } else {
      await pipeline(csvSource, res);
    }
  } catch (error) {
    // Ignore normal client cancel/disconnect errors
    if (error?.code === "ERR_STREAM_PREMATURE_CLOSE" || error?.code === "ECONNRESET") {
      return;
    }
    console.error("Export surveys CSV error:", error);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        message: "Failed to export surveys CSV.",
      });
    }
    if (!res.destroyed && !res.writableEnded) {
      res.destroy(error);
    }
  } finally {
    if (cursor) {
      await cursor.close().catch(() => {});
    }
  }
};

/**
 * @desc    Get High-Speed Aggregated Analytics (Period A vs Period B)
 * @route   GET /api/v1/survey/analytics
 * @access  Protected (Admin)
 */
export const getSurveyAnalytics = async (req, res) => {
  try {
    const { startA, endA, startB, endB, state, city, viewBy } = req.query;

    const buildFilter = (start, end) => {
      const match = {};
      if (start || end) {
        match.createdAt = {};
        if (start) match.createdAt.$gte = new Date(start);
        if (end) match.createdAt.$lte = new Date(end);
      }
      if (state && state !== "All" && state !== "all") match.state = state;
      if (city && city !== "All" && city !== "all") match.city = city;
      return match;
    };

    const matchA = buildFilter(startA, endA);
    const matchB = buildFilter(startB, endB);

    const groupField = viewBy === "City" ? "$city" : viewBy === "Category" ? "$type" : "$state";

    const [statsA, statsB, breakdownA, breakdownB] = await Promise.all([
      SurveySubmission.aggregate([
        { $match: matchA },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            parentCount: { $sum: { $cond: [{ $eq: ["$type", "Parent"] }, 1, 0] } },
            studentCount: { $sum: { $cond: [{ $eq: ["$type", "Student"] }, 1, 0] } },
          },
        },
      ]),
      SurveySubmission.aggregate([
        { $match: matchB },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            parentCount: { $sum: { $cond: [{ $eq: ["$type", "Parent"] }, 1, 0] } },
            studentCount: { $sum: { $cond: [{ $eq: ["$type", "Student"] }, 1, 0] } },
          },
        },
      ]),
      SurveySubmission.aggregate([
        { $match: matchA },
        {
          $group: {
            _id: groupField,
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 15 },
      ]),
      SurveySubmission.aggregate([
        { $match: matchB },
        {
          $group: {
            _id: groupField,
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 15 },
      ]),
    ]);

    const resultA = statsA[0] || { total: 0, parentCount: 0, studentCount: 0 };
    const resultB = statsB[0] || { total: 0, parentCount: 0, studentCount: 0 };

    return res.status(200).json({
      success: true,
      data: {
        summary: {
          periodA: resultA,
          periodB: resultB,
        },
        breakdownA,
        breakdownB,
      },
    });
  } catch (error) {
    console.error("Get survey analytics error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching survey analytics.",
    });
  }
};
