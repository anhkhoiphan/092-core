-- Migration 014: Disable RLS for all tables managed by backend
-- Created: 2026-05-05
-- Reason: Backend uses Service Role Key, auth handled at API layer
-- RLS policies causing infinite recursion and blocking legitimate operations

-- Spaces & Rooms
ALTER TABLE spaces DISABLE ROW LEVEL SECURITY;
ALTER TABLE space_members DISABLE ROW LEVEL SECURITY;
ALTER TABLE rooms DISABLE ROW LEVEL SECURITY;
ALTER TABLE room_members DISABLE ROW LEVEL SECURITY;

-- Messages
ALTER TABLE messages DISABLE ROW LEVEL SECURITY;
ALTER TABLE message_attachments DISABLE ROW LEVEL SECURITY;
ALTER TABLE reactions DISABLE ROW LEVEL SECURITY;

-- DMs
ALTER TABLE dm_conversations DISABLE ROW LEVEL SECURITY;
ALTER TABLE dm_messages DISABLE ROW LEVEL SECURITY;

-- Notifications & Files
ALTER TABLE notifications DISABLE ROW LEVEL SECURITY;
ALTER TABLE files DISABLE ROW LEVEL SECURITY;
ALTER TABLE blocked_users DISABLE ROW LEVEL SECURITY;
ALTER TABLE space_invitations DISABLE ROW LEVEL SECURITY;

-- Keep RLS only for profiles (user-managed data)
-- ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
