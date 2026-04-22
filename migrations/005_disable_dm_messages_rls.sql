-- Migration: Disable RLS for dm_messages
-- Date: 2026-04-22
-- Description: Disable Row Level Security on dm_messages table
-- Reason: Backend uses service role key which causes auth.uid() conflicts
--         when multiple users send messages. Backend already handles
--         authorization checks (conversation membership, block checks).

ALTER TABLE dm_messages DISABLE ROW LEVEL SECURITY;
