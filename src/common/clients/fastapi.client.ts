import axios, { AxiosInstance } from 'axios';
import { Logger } from '@nestjs/common';

export interface FastApiQuizResponse {
  title?: string;
  description?: string;
  passing_score?: number;
  questions: Array<{
    order: number;
    topic: string;
    difficulty: 'easy' | 'medium' | 'hard';
    question_text: string;
    options: Array<{ id: string; text: string }>;
    correct_answer: string;
    explanation?: string;
  }>;
  metadata?: Record<string, unknown>;
}

export interface AtRiskAnalysisResponse {
  students: Array<{
    sender_id: string;
    sender_name: string;
    signals?: {
      stuck_phrases?: Array<{ text: string; suggested_points: number }>;
      frustration_phrases?: Array<{ text: string; suggested_points: number }>;
      unanswered_questions?: Array<{ text: string; suggested_points: number }>;
    };
  }>;
}

export class FastApiClient {
  private readonly client: AxiosInstance;

  constructor(logger: Logger, fastApiUrl?: string, private readonly defaultTimeout = 60000) {
    const baseUrl = fastApiUrl || process.env.FASTAPI_URL || 'http://localhost:8000';
    this.client = axios.create({
      baseURL: baseUrl,
      timeout: this.defaultTimeout,
    });
    this.logger = logger;
  }

  private readonly logger: Logger;

  async genQuiz(content: string, kQuestion: number): Promise<FastApiQuizResponse> {
    const response = await this.client.post('/api/v1/gen_quiz', {
      content,
      k_question: kQuestion,
    });
    return response.data;
  }

  async analyzeAtRisk(roomIds: string[], hours: number): Promise<AtRiskAnalysisResponse> {
    const response = await this.client.post('/api/v1/at-risk/analyze', {
      room_ids: roomIds,
      hours,
    });
    return response.data;
  }
}