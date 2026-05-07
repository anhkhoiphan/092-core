-- Migration 020: Thêm tính năng đặt lịch cho AI Recap Hub
ALTER TABLE ai_summary_drafts ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;

-- Cập nhật mô tả trạng thái (không bắt buộc bằng code nhưng tốt cho việc quản lý)
-- 'pending' | 'approved' | 'rejected' | 'scheduled'
