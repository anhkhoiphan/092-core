export interface Agent {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  description: string | null;
  system_prompt: string;
  model: string;
  avatar_url: string | null;
  status: 'active' | 'paused' | 'archived';
  is_public: boolean;
  config: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface AgentResponse {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string | null;
  systemPrompt: string;
  model: string;
  avatarUrl: string | null;
  status: string;
  isPublic: boolean;
  config: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSpaceMember {
  id: string;
  agent_id: string;
  space_id: string;
  added_by: string | null;
  added_at: string;
}
