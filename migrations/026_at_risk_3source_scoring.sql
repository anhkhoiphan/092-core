-- Migration: 3-Source At-Risk Scoring with Normalization and Weights
-- Created: 2026-05-15

-- ============================================
-- Part 1: Create at_risk_settings table
-- ============================================

CREATE TABLE IF NOT EXISTS at_risk_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
  weights JSONB NOT NULL DEFAULT '{
    "last_seen": 0.3,
    "fastapi_signals": 0.4,
    "quiz_avg_score": 0.3
  }'::jsonb,
  thresholds JSONB NOT NULL DEFAULT '{
    "warning": 3.0,
    "critical": 6.0
  }'::jsonb,
  updated_by UUID REFERENCES profiles(id),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(space_id)
);

-- Create index for faster lookups
CREATE INDEX IF NOT EXISTS idx_at_risk_settings_space_id ON at_risk_settings(space_id);

-- ============================================
-- Part 2: Add score_breakdown and weights_applied to at_risk_snapshots
-- ============================================

ALTER TABLE at_risk_snapshots
ADD COLUMN IF NOT EXISTS score_breakdown JSONB,
ADD COLUMN IF NOT EXISTS weights_applied JSONB;

-- ============================================
-- Part 3: Add quiz_avg_score field to signals
-- ============================================

-- No schema change needed - signals JSONB already flexible
-- Just document the new structure:
-- {
--   "absence_points": number,
--   "stuck_points": number,
--   "unanswered_q_points": number,
--   "frustration_points": number,
--   "stuck_phrases": [],
--   "unanswered_questions": [],
--   "frustration_phrases": [],
--   "quiz_avg_score": number,  -- NEW: actual quiz average (0-100)
--   "quiz_normalized": number  -- NEW: normalized to 0-10 (inverted)
-- }

-- ============================================
-- Part 4: Insert default settings for existing spaces
-- ============================================

INSERT INTO at_risk_settings (space_id, updated_at)
SELECT DISTINCT space_id, NOW()
FROM at_risk_snapshots
WHERE space_id NOT IN (SELECT space_id FROM at_risk_settings)
ON CONFLICT (space_id) DO NOTHING;