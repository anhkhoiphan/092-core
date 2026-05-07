-- Migration 021: Bổ sung cột metadata cho bảng messages
-- Phục vụ các tính năng mở rộng như AI Recap, Bot signals, v.v.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
