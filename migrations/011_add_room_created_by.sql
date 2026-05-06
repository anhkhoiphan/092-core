-- Migration 011: Add created_by column to rooms table
-- Created: 2026-05-05

-- Add created_by column to track room creator
ALTER TABLE rooms 
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES profiles(id);

-- Add index for faster lookups
CREATE INDEX IF NOT EXISTS idx_rooms_created_by ON rooms(created_by);

-- Update existing rooms to set created_by from room_members (first member = creator)
-- This is a best-effort migration for existing data
UPDATE rooms 
SET created_by = (
  SELECT user_id 
  FROM room_members 
  WHERE room_members.room_id = rooms.id 
  ORDER BY joined_at ASC 
  LIMIT 1
)
WHERE created_by IS NULL;
