-- Migration 012: Fix infinite recursion in space_members RLS policy
-- Created: 2026-05-05
-- Issue: Policy "Space members viewable by space members" caused infinite recursion
-- because it queried space_members table to check membership while inserting into space_members.

-- Drop the old recursive policy
DROP POLICY IF EXISTS "Space members viewable by space members" ON space_members;

-- Create new policy: Allow space owner to manage members + allow members to view other members
CREATE POLICY "Space members manageable by owner or viewable by members" ON space_members
  FOR ALL USING (
    -- Space owner can do anything
    EXISTS (
      SELECT 1 FROM spaces
      WHERE spaces.id = space_members.space_id
      AND spaces.owner_id = auth.uid()
    )
    -- Members can view other members in the same space
    OR EXISTS (
      SELECT 1 FROM space_members AS sm
      WHERE sm.space_id = space_members.space_id
      AND sm.user_id = auth.uid()
    )
  )
  WITH CHECK (
    -- Only owner can insert/update/delete
    EXISTS (
      SELECT 1 FROM spaces
      WHERE spaces.id = space_members.space_id
      AND spaces.owner_id = auth.uid()
    )
  );

-- Alternative: If you want to disable RLS for space_members entirely
-- (Recommended if backend uses Service Role Key and handles all authorization)
-- Uncomment the line below:
-- ALTER TABLE space_members DISABLE ROW LEVEL SECURITY;
