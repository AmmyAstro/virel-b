
import { Response, NextFunction } from "express";
import { AuthRequest } from "../middleware/auth.middleware";
import { askDocumentQuestion } from "../services/chat.service";

const MAX_QUESTION_LENGTH = 2000;

export async function askQuestion(
  req: AuthRequest,
  res: Response,
  next: NextFunction
) {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const body = req.body;

    if (!body || typeof body !== "object") {
      return res.status(400).json({
        success: false,
        message: "Invalid request body",
      });
    }

    const { documentId, question } = body;

    if (
      typeof documentId !== "string" ||
      !documentId.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid documentId is required",
      });
    }

    if (
      typeof question !== "string" ||
      !question.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "Question is required",
      });
    }

    const normalizedQuestion = question.trim();

    if (normalizedQuestion.length > MAX_QUESTION_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Question cannot exceed ${MAX_QUESTION_LENGTH} characters`,
      });
    }

    const result = await askDocumentQuestion(
      userId,
      documentId.trim(),
      normalizedQuestion
    );

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
