-- Migration 024: Fix TA Dashboard Schema
-- 1. Add resolved_at to at_risk_snapshots to support cool-down logic
ALTER TABLE at_risk_snapshots ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

-- 2. Add space_id to ta_action_logs for better filtering and metric accuracy
ALTER TABLE ta_action_logs ADD COLUMN IF NOT EXISTS space_id UUID REFERENCES spaces(id) ON DELETE CASCADE;

-- 3. Create index for performance
CREATE INDEX IF NOT EXISTS idx_ta_action_logs_space ON ta_action_logs(space_id);
