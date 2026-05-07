-- Bổ sung các trường dữ liệu thiếu cho TA Dashboard
ALTER TABLE at_risk_snapshots 
ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}', -- Lưu trữ signals chi tiết và tin nhắn cuối
ADD COLUMN IF NOT EXISTS academic_score FLOAT DEFAULT 0,
ADD COLUMN IF NOT EXISTS quiz_results JSONB DEFAULT '{}',
ADD COLUMN IF NOT EXISTS homework_status VARCHAR DEFAULT 'none', 
ADD COLUMN IF NOT EXISTS attendance_record JSONB DEFAULT '{}',
ADD COLUMN IF NOT EXISTS baseline_comparison FLOAT DEFAULT 0;

-- Bổ sung cột metadata cho bảng tóm tắt nếu thiếu
ALTER TABLE ai_summary_drafts
ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}';

-- Thêm bảng lưu trữ Cấu hình AI
CREATE TABLE IF NOT EXISTS ta_ai_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,
    agent_tone VARCHAR DEFAULT 'professional',
    summary_length VARCHAR DEFAULT 'medium',
    auto_scan_interval INTEGER DEFAULT 24,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Thêm cột feedback vào action logs
ALTER TABLE ta_action_logs
ADD COLUMN IF NOT EXISTS agent_feedback VARCHAR,
ADD COLUMN IF NOT EXISTS feedback_notes TEXT;
