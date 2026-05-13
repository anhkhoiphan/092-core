-- Migration 017: TA Dashboard Foundation
-- Created for AI TA Copilot - Path B

-- 1. AI Summary Drafts (Approval Queue)
CREATE TABLE IF NOT EXISTS ai_summary_drafts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    room_id  UUID REFERENCES rooms(id) ON DELETE CASCADE,
    content  TEXT NOT NULL,
    draft_type TEXT DEFAULT 'evening_recap', -- 'morning_digest' | 'evening_recap'
    status TEXT DEFAULT 'pending',           -- 'pending' | 'approved' | 'rejected'
    approved_by UUID REFERENCES profiles(id),
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. At-Risk Snapshots (Alert History)
CREATE TABLE IF NOT EXISTS at_risk_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id    UUID REFERENCES spaces(id) ON DELETE CASCADE,
    user_id     UUID REFERENCES profiles(id) ON DELETE CASCADE,
    level       TEXT NOT NULL,  -- 'critical' | 'warning' | 'normal'
    reason      TEXT,           -- e.g., 'offline_48h', 'missed_deadline'
    hours_since_active INTEGER,
    is_resolved BOOLEAN DEFAULT false,
    resolved_by UUID REFERENCES profiles(id),
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- 3. TA Action Logs (Audit Trail)
CREATE TABLE IF NOT EXISTS ta_action_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ta_id        UUID REFERENCES profiles(id) ON DELETE CASCADE,
    student_id   UUID REFERENCES profiles(id) ON DELETE CASCADE,
    action_type  TEXT NOT NULL, -- 'sent_dm' | 'approved_summary' | 'dismissed_alert'
    snapshot_id  UUID REFERENCES at_risk_snapshots(id) ON DELETE SET NULL,
    notes        TEXT,
    created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_summary_drafts_space ON ai_summary_drafts(space_id);
CREATE INDEX IF NOT EXISTS idx_summary_drafts_status ON ai_summary_drafts(status);
CREATE INDEX IF NOT EXISTS idx_at_risk_snapshots_space ON at_risk_snapshots(space_id);
CREATE INDEX IF NOT EXISTS idx_at_risk_snapshots_user ON at_risk_snapshots(user_id);
CREATE INDEX IF NOT EXISTS idx_at_risk_snapshots_resolved ON at_risk_snapshots(is_resolved);
CREATE INDEX IF NOT EXISTS idx_ta_action_logs_ta ON ta_action_logs(ta_id);
CREATE INDEX IF NOT EXISTS idx_ta_action_logs_student ON ta_action_logs(student_id);

-- Enable RLS
ALTER TABLE ai_summary_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE at_risk_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE ta_action_logs ENABLE ROW LEVEL SECURITY;

-- Simple Policies (Access restricted to space owners/admins)
-- Note: These policies assume the space_members table is used to check roles.
-- For simplicity in MVP, we often use Service Role for TA Dashboard, 
-- but these are good for security best practices.

CREATE POLICY "TA Dashboard: drafts viewable by space admins" ON ai_summary_drafts
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM space_members 
            WHERE space_id = ai_summary_drafts.space_id 
            AND user_id = auth.uid() 
            AND (role = 'owner' OR role = 'admin')
        )
    );

CREATE POLICY "TA Dashboard: snapshots viewable by space admins" ON at_risk_snapshots
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM space_members 
            WHERE space_id = at_risk_snapshots.space_id 
            AND user_id = auth.uid() 
            AND (role = 'owner' OR role = 'admin')
        )
    );
