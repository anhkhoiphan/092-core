-- ============================================
-- Migration: Performance Indexes for Messaging
-- Date: 2026-04-24
-- Purpose: Optimize query performance for chat/DM
-- ============================================

-- Index for messages: room + user + created_at (for admin/owner queries)
CREATE INDEX IF NOT EXISTS idx_messages_room_user_created 
ON messages(room_id, user_id, created_at DESC);

-- Index for DM messages: conversation + is_read + created_at (for unread count)
CREATE INDEX IF NOT EXISTS idx_dm_messages_conversation_read 
ON dm_messages(conversation_id, is_read, created_at DESC);

-- Index for DM messages: conversation + created_at (for message list)
CREATE INDEX IF NOT EXISTS idx_dm_messages_conversation_created 
ON dm_messages(conversation_id, created_at DESC);

-- Index for profiles: status + last_seen (for online users query)
CREATE INDEX IF NOT EXISTS idx_profiles_status_lastseen 
ON profiles(status, last_seen DESC) 
WHERE status = 'online';

-- Index for space_members: user_id (for getUserSpaces)
CREATE INDEX IF NOT EXISTS idx_space_members_user_id 
ON space_members(user_id);

-- Index for notifications: user_id + is_read + created_at (for unread notifications)
CREATE INDEX IF NOT EXISTS idx_notifications_user_read 
ON notifications(user_id, is_read, created_at DESC);
