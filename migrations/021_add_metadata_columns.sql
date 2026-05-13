-- Migration 021: Bổ sung cột metadata cho bảng messages và ai_summary_drafts
-- Phục vụ các tính năng mở rộng như AI Recap, Thông báo AI, Bot signals, v.v.

-- 1. Thêm metadata cho bảng messages
ALTER TABLE messages ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

-- 2. Thêm metadata cho bảng ai_summary_drafts (để lưu mục đích thông báo, v.v.)
ALTER TABLE ai_summary_drafts ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;

-- 3. Đảm bảo loại bản thảo có thể chứa giá trị 'announcement'
-- (Trong Postgres, cột TEXT không cần thay đổi gì thêm để chứa giá trị mới)
