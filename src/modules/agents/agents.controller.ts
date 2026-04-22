import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { AgentsService } from './agents.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AgentOwnerGuard } from './guards/agent-owner.guard';
import { CreateAgentDto, UpdateAgentDto, AgentChatDto } from './dto';

interface RequestWithUser extends Request {
  user: {
    id: string;
    email: string;
  };
}

@ApiTags('Agents')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
@Controller('agents')
export class AgentsController {
  constructor(private readonly agentsService: AgentsService) {}

  // ============================================
  // AGENT MANAGEMENT
  // ============================================

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new agent' })
  async createAgent(
    @Body() dto: CreateAgentDto,
    @Request() req: RequestWithUser,
  ): Promise<any> {
    const agent = await this.agentsService.createAgent(req.user.id, dto);
    return {
      success: true,
      data: agent,
    };
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get current user agents' })
  async getUserAgents(
    @Request() req: RequestWithUser,
    @Query('status') status?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ): Promise<any> {
    const result = await this.agentsService.getUserAgents(req.user.id, {
      status,
      page,
      limit,
    });
    return {
      success: true,
      data: result.agents,
      meta: {
        total: result.total,
        page: page || 1,
        limit: limit || 20,
        hasMore: result.hasMore,
      },
    };
  }

  @Get('me')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Alias for GET /agents' })
  async getMyAgents(
    @Request() req: RequestWithUser,
    @Query('status') status?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ): Promise<any> {
    return this.getUserAgents(req, status, page, limit);
  }

  @Get('explore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Explore public agents (marketplace)' })
  async exploreAgents(
    @Query('q') q?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ): Promise<any> {
    const result = await this.agentsService.exploreAgents({ q, page, limit });
    return {
      success: true,
      data: result.agents,
      meta: {
        total: result.total,
        page: page || 1,
        limit: limit || 20,
        hasMore: result.hasMore,
      },
    };
  }

  @Get(':agentId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get agent details' })
  async getAgentById(@Param('agentId') agentId: string): Promise<any> {
    const agent = await this.agentsService.getAgentById(agentId);
    return {
      success: true,
      data: agent,
    };
  }

  @Patch(':agentId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AgentOwnerGuard)
  @ApiOperation({ summary: 'Update agent (owner only)' })
  async updateAgent(
    @Param('agentId') agentId: string,
    @Body() dto: UpdateAgentDto,
    @Request() req: RequestWithUser,
  ): Promise<any> {
    const agent = await this.agentsService.updateAgent(
      agentId,
      req.user.id,
      dto,
    );
    return {
      success: true,
      data: agent,
    };
  }

  @Delete(':agentId')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AgentOwnerGuard)
  @ApiOperation({ summary: 'Delete agent (soft delete, owner only)' })
  async deleteAgent(
    @Param('agentId') agentId: string,
    @Request() req: RequestWithUser,
  ): Promise<any> {
    await this.agentsService.deleteAgent(agentId, req.user.id);
    return {
      success: true,
      message: 'Agent deleted successfully',
    };
  }

  // ============================================
  // AGENT CHAT
  // ============================================

  @Post(':agentId/chat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Chat with agent via DM' })
  async chatWithAgent(
    @Param('agentId') agentId: string,
    @Body() dto: AgentChatDto,
    @Request() req: RequestWithUser,
  ): Promise<any> {
    const result = await this.agentsService.chatWithAgent(
      agentId,
      req.user.id,
      dto.content,
    );
    return {
      success: true,
      data: result,
    };
  }

  // ============================================
  // INTERNAL: AGENT TRIGGER FROM MESSAGE MODULE
  // ============================================

  @Post('internal/trigger')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Internal: Trigger agent from message mention' })
  async triggerAgent(
    @Body()
    payload: {
      agentId: string;
      userId: string;
      roomId: string;
      spaceId: string;
      messageId: string;
      content: string;
    },
  ): Promise<any> {
    const result = await this.agentsService.handleAgentMention(payload);
    return {
      success: true,
      data: result,
    };
  }
}
