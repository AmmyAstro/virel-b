
import { Router, Response } from "express";
import multer from "multer";
import { AuthRequest, requireAuth } from "../middleware/auth.middleware";
import {
  processPdfUpload,
  listUserDocuments,
  deleteUserDocument,
} from "../services/document.service";

const router = Router();

const MAX_FILE_SIZE = 50 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    const isPdf =
      file.mimetype === "application/pdf" &&
      file.originalname.toLowerCase().endsWith(".pdf");

    if (!isPdf) {
      return callback(
        new Error("Only PDF files are supported currently")
      );
    }

    callback(null, true);
  },
});

router.use(requireAuth);

router.post(
  "/",
  upload.single("file"),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "Please select a PDF file",
        });
      }

      // Basic PDF signature validation; MIME type alone is not trusted.
      if (req.file.buffer.subarray(0, 5).toString() !== "%PDF-") {
        return res.status(400).json({
          success: false,
          message: "The uploaded file is not a valid PDF",
        });
      }

      const document = await processPdfUpload(
        req.user!.id,
        req.file.originalname,
        req.file.buffer
      );

      return res.status(201).json({
        success: true,
        message: "PDF uploaded and indexed successfully",
        document,
      });
    } catch (error) {
      console.error("Document upload failed:", error);

      return res.status(500).json({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Unable to process document",
      });
    }
  }
);

router.get("/", async (req: AuthRequest, res: Response) => {
  try {
    const documents = await listUserDocuments(req.user!.id);

    return res.json({
      success: true,
      documents,
      total: documents.length,
    });
  } catch (error) {
    console.error("Document listing failed:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch documents",
    });
  }
});

router.delete(
  "/:id",
  async (req: AuthRequest, res: Response) => {
    try {
      const documentId = req.params.id;

      if (typeof documentId !== "string" || !documentId.trim()) {
        return res.status(400).json({
          success: false,
          message: "Invalid document ID",
        });
      }

      const deleted = await deleteUserDocument(
        req.user!.id,
        documentId
      );

      if (!deleted) {
        return res.status(404).json({
          success: false,
          message: "Document not found",
        });
      }

      return res.json({
        success: true,
        message: "Document deleted successfully",
      });
    } catch (error) {
      console.error("Document deletion failed:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to delete document",
      });
    }
  }
);

export default router;
