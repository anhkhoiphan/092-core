-- VinClassroom Agent Module Migration
-- Date: 2026-04-22

-- ============================================
-- 1. AGENTS TABLE
-- ============================================

CREATE TABLE agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  system_prompt TEXT NOT NULL DEFAULT 'You are a helpful assistant.',
  model TEXT DEFAULT 'gemini-2.0-flash',
  avatar_url TEXT,
  status TEXT DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  is_public BOOLEAN DEFAULT true,
  config JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),

  UNIQUE(owner_id, slug)
);

-- Indexes for agents
CREATE INDEX idx_agents_owner_id ON agents(owner_id);
CREATE INDEX idx_agents_status ON agents(status);
CREATE INDEX idx_agents_slug ON agents(slug);
CREATE INDEX idx_agents_is_public ON agents(is_public) WHERE is_public = true;

-- Trigger for updated_at
CREATE TRIGGER update_agents_updated_at BEFORE UPDATE ON agents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================
-- 2. AGENT SPACE MEMBERS TABLE
-- ============================================

CREATE TABLE agent_space_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES agents(id) ON DELETE CASCADE NOT NULL,
  space_id UUID REFERENCES spaces(id) ON DELETE CASCADE NOT NULL,
  added_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
  added_at TIMESTAMPTZ DEFAULT NOW(),

  UNIQUE(agent_id, space_id)
);

-- Indexes for agent_space_members
CREATE INDEX idx_agent_space_members_space_id ON agent_space_members(space_id);
CREATE INDEX idx_agent_space_members_agent_id ON agent_space_members(agent_id);

-- ============================================
-- 3. ROW LEVEL SECURITY
-- ============================================

ALTER TABLE agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_space_members ENABLE ROW LEVEL SECURITY;

-- Agents: Public agents viewable by all, all agents viewable by owner
CREATE POLICY "Agents viewable by owner" ON agents
  FOR SELECT USING (auth.uid() = owner_id);

CREATE POLICY "Public agents viewable by all" ON agents
  FOR SELECT USING (is_public = true);

CREATE POLICY "Agents insertable by authenticated users" ON agents
  FOR INSERT WITH CHECK (auth.uid() = owner_id);

CREATE POLICY "Agents updatable by owner" ON agents
  FOR UPDATE USING (auth.uid() = owner_id);

CREATE POLICY "Agents deletable by owner" ON agents
  FOR DELETE USING (auth.uid() = owner_id);

-- Agent Space Members: Viewable by space members
CREATE POLICY "Agent space members viewable by space members" ON agent_space_members
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM space_members 
      WHERE space_id = agent_space_members.space_id AND user_id = auth.uid()
    )
  );

CREATE POLICY "Agent space members insertable by space members" ON agent_space_members
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM space_members 
      WHERE space_id = agent_space_members.space_id AND user_id = auth.uid()
    )
  );

CREATE POLICY "Agent space members deletable by space members" ON agent_space_members
  FOR DELETE USING (
    EXISTS (
      SELECT 1 FROM space_members 
      WHERE space_id = agent_space_members.space_id AND user_id = auth.uid()
    )
  );
