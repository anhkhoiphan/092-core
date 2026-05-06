-- ============================================
-- Migration: Add function to get last DM messages
-- Date: 2026-05-06
-- ============================================

-- Function to get the latest message for each conversation
-- Uses DISTINCT ON for efficient per-conversation latest message retrieval
CREATE OR REPLACE FUNCTION get_dm_last_messages(conversation_ids UUID[])
RETURNS TABLE (
  id UUID,
  conversation_id UUID,
  sender_id UUID,
  content TEXT,
  is_read BOOLEAN,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  reply_to UUID
) AS $$
BEGIN
  RETURN QUERY
  SELECT DISTINCT ON (m.conversation_id)
    m.id,
    m.conversation_id,
    m.sender_id,
    m.content,
    m.is_read,
    m.created_at,
    m.updated_at,
    m.deleted_at,
    m.reply_to
  FROM dm_messages m
  WHERE m.conversation_id = ANY(conversation_ids)
    AND m.deleted_at IS NULL
  ORDER BY m.conversation_id, m.created_at DESC;
END;
$$ LANGUAGE plpgsql;
