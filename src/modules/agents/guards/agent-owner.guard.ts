import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ForbiddenException,
} from '@nestjs/common';
import { AgentsService } from '../agents.service';

@Injectable()
export class AgentOwnerGuard implements CanActivate {
  constructor(private readonly agentsService: AgentsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const userId = request.user?.id;
    const agentId = request.params.agentId;

    if (!userId || !agentId) {
      throw new ForbiddenException('Invalid request');
    }

    const isOwner = await this.agentsService.isAgentOwner(agentId, userId);
    if (!isOwner) {
      throw new ForbiddenException('You are not the owner of this agent');
    }

    return true;
  }
}
