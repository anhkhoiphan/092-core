import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { AgentFastApiService } from './agent-fastapi.service';
import { Agent, AgentResponse, AgentChatPayload } from './interfaces';

@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly fastApiService: AgentFastApiService,
  ) {}

  // ============================================
  // CRUD OPERATIONS
  // ============================================

  async createAgent(
    userId: string,
    dto: {
      name: string;
      slug: string;
      systemPrompt?: string;
      model?: string;
      description?: string;
      config?: Record<string, any>;
    },
  ): Promise<AgentResponse> {
    // Check if slug already exists for this user
    const { data: existing } = await this.supabaseService
      .from('agents')
      .select('id')
      .eq('owner_id', userId)
      .eq('slug', dto.slug)
      .single();

    if (existing) {
      throw new ConflictException(
        `Agent with slug "${dto.slug}" already exists`,
      );
    }

    const { data: agent, error } = await this.supabaseService
      .from('agents')
      .insert({
        owner_id: userId,
        name: dto.name,
        slug: dto.slug,
        system_prompt: dto.systemPrompt || 'You are a helpful assistant.',
        model: dto.model || 'gemini-2.0-flash',
        description: dto.description || null,
        config: dto.config || {},
      })
      .select()
      .single();

    if (error) {
      this.logger.error('Failed to create agent:', error.message);
      throw new ConflictException('Failed to create agent');
    }

    return this.transformAgent(agent);
  }

  async getUserAgents(
    userId: string,
    query: { status?: string; page?: number; limit?: number },
  ): Promise<{ agents: AgentResponse[]; total: number; hasMore: boolean }> {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const offset = (page - 1) * limit;

    let dbQuery = this.supabaseService
      .from('agents')
      .select('*', { count: 'exact' })
      .eq('owner_id', userId);

    if (query.status) {
      dbQuery = dbQuery.eq('status', query.status);
    }

    const { data, error, count } = await dbQuery
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      this.logger.error('Failed to fetch agents:', error.message);
      throw new ConflictException('Failed to fetch agents');
    }

    return {
      agents: (data || []).map((a: Agent) => this.transformAgent(a)),
      total: count || 0,
      hasMore: (count || 0) > offset + limit,
    };
  }

  async getAgentById(agentId: string): Promise<AgentResponse> {
    const { data: agent, error } = await this.supabaseService
      .from('agents')
      .select('*')
      .eq('id', agentId)
      .single();

    if (error || !agent) {
      throw new NotFoundException('Agent not found');
    }

    return this.transformAgent(agent);
  }

  async updateAgent(
    agentId: string,
    userId: string,
    dto: {
      name?: string;
      slug?: string;
      systemPrompt?: string;
      model?: string;
      description?: string;
      config?: Record<string, any>;
      status?: string;
    },
  ): Promise<AgentResponse> {
    // Verify ownership
    const isOwner = await this.isAgentOwner(agentId, userId);
    if (!isOwner) {
      throw new ForbiddenException('You are not the owner of this agent');
    }

    const updateData: any = {};
    if (dto.name !== undefined) updateData.name = dto.name;
    if (dto.slug !== undefined) updateData.slug = dto.slug;
    if (dto.systemPrompt !== undefined)
      updateData.system_prompt = dto.systemPrompt;
    if (dto.model !== undefined) updateData.model = dto.model;
    if (dto.description !== undefined)
      updateData.description = dto.description;
    if (dto.config !== undefined) updateData.config = dto.config;
    if (dto.status !== undefined) updateData.status = dto.status;

    const { data: agent, error } = await this.supabaseService
      .from('agents')
      .update(updateData)
      .eq('id', agentId)
      .select()
      .single();

    if (error) {
      this.logger.error('Failed to update agent:', error.message);
      throw new ConflictException('Failed to update agent');
    }

    return this.transformAgent(agent);
  }

  async deleteAgent(agentId: string, userId: string): Promise<void> {
    const isOwner = await this.isAgentOwner(agentId, userId);
    if (!isOwner) {
      throw new ForbiddenException('You are not the owner of this agent');
    }

    // Soft delete - change status to archived
    const { error } = await this.supabaseService
      .from('agents')
      .update({ status: 'archived' })
      .eq('id', agentId);

    if (error) {
      this.logger.error('Failed to delete agent:', error.message);
      throw new ConflictException('Failed to delete agent');
    }
  }

  async exploreAgents(query: {
    q?: string;
    page?: number;
    limit?: number;
  }): Promise<{ agents: AgentResponse[]; total: number; hasMore: boolean }> {
    const page = query.page || 1;
    const limit = query.limit || 20;
    const offset = (page - 1) * limit;

    let dbQuery = this.supabaseService
      .from('agents')
      .select('*, owner:profiles!agents_owner_id_fkey(id, display_name, avatar_url)', {
        count: 'exact',
      })
      .eq('is_public', true)
      .eq('status', 'active');

    if (query.q) {
      dbQuery = dbQuery.or(`name.ilike.%${query.q}%,description.ilike.%${query.q}%`);
    }

    const { data, error, count } = await dbQuery
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      this.logger.error('Failed to explore agents:', error.message);
      throw new ConflictException('Failed to explore agents');
    }

    return {
      agents: (data || []).map((a: any) => ({
        ...this.transformAgent(a),
        owner: a.owner,
      })),
      total: count || 0,
      hasMore: (count || 0) > offset + limit,
    };
  }

  // ============================================
  // OWNERSHIP CHECK
  // ============================================

  async isAgentOwner(agentId: string, userId: string): Promise<boolean> {
    const { data, error } = await this.supabaseService
      .from('agents')
      .select('id')
      .eq('id', agentId)
      .eq('owner_id', userId)
      .single();

    return !error && !!data;
  }

  // ============================================
  // SPACE INTEGRATION
  // ============================================

  async addAgentToSpace(
    agentId: string,
    spaceId: string,
    addedBy: string,
  ): Promise<void> {
    // Verify agent exists and is public
    const agent = await this.getAgentById(agentId);
    if (!agent.isPublic) {
      throw new ForbiddenException('Cannot add private agent to space');
    }

    // Check if already in space
    const { data: existing } = await this.supabaseService
      .from('agent_space_members')
      .select('id')
      .eq('agent_id', agentId)
      .eq('space_id', spaceId)
      .single();

    if (existing) {
      throw new ConflictException('Agent already in this space');
    }

    const { error } = await this.supabaseService
      .from('agent_space_members')
      .insert({
        agent_id: agentId,
        space_id: spaceId,
        added_by: addedBy,
      });

    if (error) {
      this.logger.error('Failed to add agent to space:', error.message);
      throw new ConflictException('Failed to add agent to space');
    }
  }

  async removeAgentFromSpace(
    agentId: string,
    spaceId: string,
    userId: string,
  ): Promise<void> {
    const { error } = await this.supabaseService
      .from('agent_space_members')
      .delete()
      .eq('agent_id', agentId)
      .eq('space_id', spaceId);

    if (error) {
      this.logger.error('Failed to remove agent from space:', error.message);
      throw new ConflictException('Failed to remove agent from space');
    }
  }

  async getSpaceAgents(spaceId: string): Promise<any[]> {
    const { data, error } = await this.supabaseService
      .from('agent_space_members')
      .select(
        `
        agent_id,
        added_at,
        agent:agents!agent_space_members_agent_id_fkey(
          id, name, slug, avatar_url, description,
          owner:profiles!agents_owner_id_fkey(id, display_name)
        )
      `,
      )
      .eq('space_id', spaceId);

    if (error) {
      this.logger.error('Failed to get space agents:', error.message);
      return [];
    }

    return (data || []).map((item: any) => ({
      id: item.agent?.id,
      name: item.agent?.name,
      slug: item.agent?.slug,
      avatarUrl: item.agent?.avatar_url,
      description: item.agent?.description,
      owner: item.agent?.owner,
      addedAt: item.added_at,
    }));
  }

  async isAgentInSpace(agentId: string, spaceId: string): Promise<boolean> {
    const { data, error } = await this.supabaseService
      .from('agent_space_members')
      .select('id')
      .eq('agent_id', agentId)
      .eq('space_id', spaceId)
      .single();

    return !error && !!data;
  }

  // ============================================
  // CHAT & TRIGGER
  // ============================================

  async chatWithAgent(
    agentId: string,
    userId: string,
    content: string,
  ): Promise<{ userMessage: any; agentMessage: any }> {
    // Get agent config
    const agent = await this.getAgentById(agentId);

    // Call FastAPI
    const payload: AgentChatPayload = {
      agentId,
      userId,
      message: content,
    };

    const response = await this.fastApiService.chat(payload);

    // Return simplified response
    // Note: Actual DM message creation should be handled by DMsService
    // This method returns the AI response for the controller to handle
    return {
      userMessage: {
        senderId: userId,
        content,
        createdAt: new Date().toISOString(),
      },
      agentMessage: {
        senderId: agentId,
        content: response.content,
        createdAt: new Date().toISOString(),
        metadata: {
          model: agent.model,
          tokens: response.usage?.totalTokens,
          processingTime: response.processingTime,
        },
      },
    };
  }

  async handleAgentMention(payload: {
    agentId: string;
    userId: string;
    roomId: string;
    spaceId: string;
    messageId: string;
    content: string;
  }): Promise<any> {
    // Verify agent is in space
    const isInSpace = await this.isAgentInSpace(payload.agentId, payload.spaceId);
    if (!isInSpace) {
      throw new ForbiddenException('Agent is not in this space');
    }

    // Get agent config
    const agent = await this.getAgentById(payload.agentId);

    // Call FastAPI
    const chatPayload: AgentChatPayload = {
      agentId: payload.agentId,
      userId: payload.userId,
      message: payload.content,
      roomId: payload.roomId,
      spaceId: payload.spaceId,
    };

    const response = await this.fastApiService.chat(chatPayload);

    // Return agent message data for MessagesService to create
    return {
      roomId: payload.roomId,
      senderId: payload.agentId,
      content: response.content,
      metadata: {
        model: agent.model,
        tokens: response.usage?.totalTokens,
        processingTime: response.processingTime,
        replyingTo: payload.messageId,
      },
    };
  }

  // ============================================
  // TRANSFORMERS
  // ============================================

  private transformAgent(agent: Agent): AgentResponse {
    return {
      id: agent.id,
      ownerId: agent.owner_id,
      name: agent.name,
      slug: agent.slug,
      description: agent.description,
      systemPrompt: agent.system_prompt,
      model: agent.model,
      avatarUrl: agent.avatar_url,
      status: agent.status,
      isPublic: agent.is_public,
      config: agent.config,
      createdAt: agent.created_at,
      updatedAt: agent.updated_at,
    };
  }
}
