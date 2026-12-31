import express from "express";
import {
  submitSurvey,
  getAllSurveys,
  getSurveyStats,
  getSurveyDetails,
  createExportToken,
  exportSurveysCsv,
  exportSelectedSurveys,
  getSurveyAnalytics,
} from "../controllers/surveyController.js";
import { protectAdmin, protectAdminExport } from "../middlewares/authMiddleware.js";

const router = express.Router();

// Public Route: Submit Survey Response
router.post("/submit", submitSurvey);

// Protected Admin Routes: Fetch Submissions, Stats, Detail, Analytics & Export
router.get("/all", protectAdmin, getAllSurveys);
router.get("/stats", protectAdmin, getSurveyStats);
router.get("/analytics", protectAdmin, getSurveyAnalytics);
router.get("/detail/:id", protectAdmin, getSurveyDetails);
router.post("/export-selected", protectAdmin, exportSelectedSurveys);
router.post("/export-token", protectAdmin, createExportToken);
router.get("/export", protectAdminExport, exportSurveysCsv);

export default router;
