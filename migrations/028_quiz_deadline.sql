-- Migration: Add Quiz Deadline Feature
-- Created: 2026-05-15
-- Purpose: Add due_at timestamp to quizzes to limit quiz submission deadline
--
-- Business Logic:
-- - Quiz now has an optional due_at timestamp
-- - At-risk scoring only counts quiz attempts submitted BEFORE due_at
-- - Attempts after deadline are excluded from average calculation
-- - If due_at is null, all attempts are counted (unlimited deadline)

-- Add due_at column to quizzes table
ALTER TABLE quizzes
ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;

-- Add index for efficient deadline queries
CREATE INDEX IF NOT EXISTS idx_quizzes_due_at ON quizzes(due_at) WHERE due_at IS NOT NULL;

-- Document the new field:
-- quizzes.due_at:
--   - NULL (default): No deadline, all attempts count toward average
--   - Timestamp: Only attempts with submitted_at <= due_at count toward average
--   - Attempts after deadline are still recorded but excluded from at-risk scoring

-- Update existing quizzes to have null due_at (no deadline by default)
UPDATE quizzes SET due_at = NULL WHERE due_at IS NULL;