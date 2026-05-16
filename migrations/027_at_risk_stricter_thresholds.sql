-- Migration: Stricter At-Risk Thresholds
-- Created: 2026-05-15
-- Purpose: Make at-risk scoring more strict - absence alone should not trigger warning
--
-- Analysis:
-- - 72h+ absence = 10 (normalized) × 0.3 weight = 3.0 total
-- - Old thresholds: warning=3.0, critical=6.0 → 72h absence triggered warning (too soft)
-- - New thresholds: warning=4.0, critical=7.5 → 72h absence alone = safe (requires signals)
--
-- This makes sense because:
-- 1. Someone absent 72h but doing well on quizzes (low quiz risk) = probably fine
-- 2. Someone absent 72h AND stuck on problems = warning
-- 3. Someone absent 72h AND multiple stuck + low quiz score = critical

-- Update default thresholds in at_risk_settings table
ALTER TABLE at_risk_settings
ALTER COLUMN thresholds SET DEFAULT '{
  "warning": 4.0,
  "critical": 7.5
}'::jsonb;

-- Update existing space settings to new defaults
UPDATE at_risk_settings
SET thresholds = '{"warning": 4.0, "critical": 7.5}'::jsonb
WHERE thresholds->>'warning' = '3.0'
   OR thresholds->>'critical' = '6.0';

-- Log the update
DO $$
BEGIN
  RAISE NOTICE 'Updated at_risk_settings thresholds from warning=3.0/critical=6.0 to warning=4.0/critical=7.5';
  RAISE NOTICE 'Affected rows: %', (SELECT COUNT(*) FROM at_risk_settings WHERE thresholds->>'warning' = '4.0');
END $$;