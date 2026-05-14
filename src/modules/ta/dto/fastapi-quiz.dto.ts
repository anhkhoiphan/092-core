// FastAPI Quiz Generation Types
export interface FastApiQuizOption {
  id: string;
  text: string;
}

export interface FastApiQuizQuestion {
  order: number;
  topic: string;
  difficulty: 'easy' | 'medium' | 'hard';
  question_text: string;
  options: FastApiQuizOption[];
  correct_answer: string;
  explanation?: string;
}

export interface FastApiQuizResponse {
  title?: string;
  description?: string;
  passing_score?: number;
  questions: FastApiQuizQuestion[];
  metadata?: Record<string, unknown>;
}

// Quiz Data interface (local type for generation process)
export interface QuizData {
  title?: string;
  description?: string;
  passing_score?: number;
  questions?: Array<{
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

// At-Risk Analysis Types
export interface AtRiskStudentSignal {
  text: string;
  suggested_points: number;
}

export interface AtRiskStudentSignals {
  stuck_phrases?: AtRiskStudentSignal[];
  frustration_phrases?: AtRiskStudentSignal[];
  unanswered_questions?: AtRiskStudentSignal[];
}

export interface AtRiskStudent {
  sender_id: string;
  sender_name: string;
  signals?: AtRiskStudentSignals;
}

export interface AtRiskAnalysisResponse {
  students: AtRiskStudent[];
}