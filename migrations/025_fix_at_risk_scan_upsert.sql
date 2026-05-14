-- Migration 025: Ensure at-risk scan upsert can create/update snapshots

ALTER TABLE at_risk_snapshots
ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'at_risk_snapshots_space_user_resolved_unique'
    ) THEN
        ALTER TABLE at_risk_snapshots
        ADD CONSTRAINT at_risk_snapshots_space_user_resolved_unique
        UNIQUE (space_id, user_id, is_resolved);
    END IF;
END $$;
