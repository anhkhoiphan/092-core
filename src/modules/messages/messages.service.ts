import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { RedisService } from '../../redis/redis.service';
import { RedisKeys } from '../../redis/keys';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AgentService } from '../agent/agent.service';
import {
  CreateMessageDto,
  UpdateMessageDto,
  AddReactionDto,
  QueryMessagesDto,
} from './dto';

interface Message {
  id: string;
  room_id: string;
  user_id: string;
  username: string;
  content: string;
  reply_to_id: string | null;
  is_pinned: boolean;
  is_edited: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface MessageWithAuthor extends Message {
  author: {
    id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
  };
  reply_to?: MessageWithAuthor | null;
  reactions?: Reaction[];
  attachments?: Array<{
    file_url: string;
    file_name: string;
    file_type?: string;
    file_size?: number;
  }>;
}

interface Reaction {
  id: string;
  message_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
  user?: {
    id: string;
    display_name: string;
  };
}

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);
  private readonly MESSAGE_CACHE_TTL = 1209600; // 2 weeks
  private readonly RECENT_MESSAGES_LIMIT = 50;

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly redisService: RedisService,
    private readonly agentService: AgentService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  // ==================== WebSocket Event Helpers ====================

  /**
   * Publish message event to Redis for WebSocket broadcast
   */
  private async publishMessageEvent(
    event: string,
    roomId: string,
    data: any,
  ): Promise<void> {
    try {
      const channel = RedisKeys.channel.room(roomId);
      await this.redisService.publish(
        channel,
        JSON.stringify({ event, data, timestamp: new Date().toISOString() }),
      );
    } catch (error) {
      this.logger.error(`Failed to publish message event: ${error.message}`);
    }
  }

  /**
   * Create a system/agent message in a room without membership check.
   * Used by AI agents, bots, and system notifications.
   */
  async createSystemMessage(
    roomId: string,
    senderId: string,
    dto: CreateMessageDto,
  ): Promise<MessageWithAuthor> {
    // Verify room exists
    const { data: room, error: roomError } = await this.supabaseService
      .from('rooms')
      .select('id')
      .eq('id', roomId)
      .single();

    if (roomError || !room) {
      throw new NotFoundException('Room not found');
    }

    // Validate reply_to_id if provided
    if (dto.replyToId) {
      const parentMessage = await this.getMessageById(dto.replyToId);
      if (parentMessage.room_id !== roomId) {
        throw new BadRequestException('Reply message must be in the same room');
      }
    }

    // Create message in database
    const { data: message, error } = await this.supabaseService
      .from('messages')
      .insert({
        room_id: roomId,
        user_id: senderId,
        content: dto.content,
        reply_to_id: dto.replyToId || null,
      })
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
      )
      .single();

    if (error) {
      this.logger.error('Failed to create system message:', error.message);
      throw new ConflictException('Failed to create message');
    }

    // Cache the message with author username
    this.logger.debug(`System message author from DB: ${JSON.stringify(message.author)}`);
    const messageToCache: Message = {
      ...message,
      username: message.author?.username || '',
    };
    this.logger.debug(`System message to cache: ${JSON.stringify(messageToCache)}`);

    // Pipeline Redis operations for better performance
    const pipeline = this.redisService.pipeline();
    const messageKey = RedisKeys.message.byId(message.id);

    // Cache message hash
    pipeline.hset(messageKey, {
      id: messageToCache.id,
      room_id: messageToCache.room_id,
      user_id: messageToCache.user_id,
      content: messageToCache.content,
      username: messageToCache.username || '',
      reply_to_id: messageToCache.reply_to_id || '',
      is_pinned: String(messageToCache.is_pinned || false),
      created_at: messageToCache.created_at,
      updated_at: messageToCache.updated_at || '',
      deleted_at: messageToCache.deleted_at || '',
    });
    pipeline.expire(messageKey, this.MESSAGE_CACHE_TTL);

    // Add to room's recent messages list (Redis sorted set)
    pipeline.zadd(
      RedisKeys.room.messages(roomId),
      new Date(message.created_at).getTime(),
      messageKey,
    );

    // Trim to keep only recent messages
    pipeline.zremrangebyrank(
      RedisKeys.room.messages(roomId),
      0,
      -this.RECENT_MESSAGES_LIMIT - 1,
    );

    // Update room stats
    pipeline.hincrby(
      RedisKeys.room.stats(roomId),
      'messageCount',
      1,
    );

    await pipeline.exec();

    // Handle mentions
    if (dto.mentions && dto.mentions.length > 0) {
      await this.processMentions(message.id, roomId, senderId, dto.mentions);
    }

    // Publish real-time event
    const messageWithAuthor = this.transformMessageWithAuthor(message);
    await this.publishMessageEvent('newMessage', roomId, {
      ...messageWithAuthor,
      tempId: null,
    });

    this.logger.log(`System message ${message.id} created in room ${roomId} by ${senderId}`);
    return messageWithAuthor;
  }

  /**
   * Send a message to a room
   */
  async createMessage(
    roomId: string,
    userId: string,
    dto: CreateMessageDto,
  ): Promise<MessageWithAuthor> {
    // Check if user is a member of the room
    const isMember = await this.isRoomMember(roomId, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    // Validate reply_to_id if provided
    if (dto.replyToId) {
      const parentMessage = await this.getMessageById(dto.replyToId);
      if (parentMessage.room_id !== roomId) {
        throw new BadRequestException('Reply message must be in the same room');
      }
    }

    // Create message in database
    const { data: message, error } = await this.supabaseService
      .from('messages')
      .insert({
        room_id: roomId,
        user_id: userId,
        content: dto.content,
        reply_to_id: dto.replyToId || null,
      })
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
      )
      .single();

    if (error) {
      this.logger.error('Failed to create message:', error.message);
      throw new ConflictException('Failed to create message');
    }

    // Cache the message with author username
    this.logger.debug(`Message author from DB: ${JSON.stringify(message.author)}`);
    const messageToCache: Message = {
      ...message,
      username: message.author?.username || '',
    };
    this.logger.debug(`Message to cache: ${JSON.stringify(messageToCache)}`);

    // Pipeline Redis operations for better performance
    const pipeline = this.redisService.pipeline();
    const messageKey = RedisKeys.message.byId(message.id);

    // Cache message hash
    pipeline.hset(messageKey, {
      id: messageToCache.id,
      room_id: messageToCache.room_id,
      user_id: messageToCache.user_id,
      content: messageToCache.content,
      username: messageToCache.username || '',
      reply_to_id: messageToCache.reply_to_id || '',
      is_pinned: String(messageToCache.is_pinned || false),
      created_at: messageToCache.created_at,
      updated_at: messageToCache.updated_at || '',
      deleted_at: messageToCache.deleted_at || '',
    });
    pipeline.expire(messageKey, this.MESSAGE_CACHE_TTL);

    // Add to room's recent messages list (Redis sorted set)
    pipeline.zadd(
      RedisKeys.room.messages(roomId),
      new Date(message.created_at).getTime(),
      messageKey,
    );

    // Trim to keep only recent messages
    pipeline.zremrangebyrank(
      RedisKeys.room.messages(roomId),
      0,
      -this.RECENT_MESSAGES_LIMIT - 1,
    );

    // Update room stats
    pipeline.hincrby(
      RedisKeys.room.stats(roomId),
      'messageCount',
      1,
    );

    await pipeline.exec();

    // Handle mentions
    if (dto.mentions && dto.mentions.length > 0) {
      await this.processMentions(message.id, roomId, userId, dto.mentions);
    }

    // Save attachment if provided
    let attachments: MessageWithAuthor['attachments'] = [];
    if (dto.attachment) {
      const { error: attachError } = await this.supabaseService
        .from('message_attachments')
        .insert({
          message_id: message.id,
          file_url: dto.attachment.file_url,
          file_name: dto.attachment.file_name,
          file_type: dto.attachment.file_type || null,
          file_size: dto.attachment.file_size || null,
        });
      if (attachError) {
        this.logger.error('Failed to save attachment:', attachError.message);
      } else {
        attachments = [{
          file_url: dto.attachment.file_url,
          file_name: dto.attachment.file_name,
          file_type: dto.attachment.file_type,
          file_size: dto.attachment.file_size,
        }];
      }
    }

    // Publish real-time event
    const messageWithAuthor = this.transformMessageWithAuthor(message);
    const messageToReturn: MessageWithAuthor = attachments.length > 0
      ? { ...messageWithAuthor, attachments }
      : messageWithAuthor;
    await this.publishMessageEvent('newMessage', roomId, messageToReturn);

    this.logger.log(`Message ${message.id} created in room ${roomId}`);

    // Check for bot mention and handle asynchronously (fire-and-forget)
    if (dto.content && this.agentService.containsMention(dto.content)) {
      this.handleAgentMention(
        roomId,
        userId,
        dto.content,
        messageWithAuthor.username,
        dto.attachment?.file_url,
        dto.attachment?.mime_type,
      ).catch((err) => this.logger.error('Agent mention handling failed:', err));
    }

    return messageToReturn;
  }

  /**
   * Get messages in a room
   */
  async getRoomMessages(
    roomId: string,
    userId: string,
    query: QueryMessagesDto,
  ): Promise<{
    messages: MessageWithAuthor[];
    total: number;
    hasMore: boolean;
  }> {
    // Check if user is a member of the room
    const isMember = await this.isRoomMember(roomId, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const { page = 1, limit = 20, before, after, search } = query;
    const offset = (page - 1) * limit;

    // Build query
    let dbQuery = this.supabaseService
      .from('messages')
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
        { count: 'exact' },
      )
      .eq('room_id', roomId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    // Apply cursor pagination if provided
    if (before) {
      const beforeMessage = await this.getMessageById(before);
      dbQuery = dbQuery.lt('created_at', beforeMessage.created_at);
    }

    if (after) {
      const afterMessage = await this.getMessageById(after);
      dbQuery = dbQuery.gt('created_at', afterMessage.created_at);
    }

    // Apply search filter
    if (search) {
      dbQuery = dbQuery.ilike('content', `%${search}%`);
    }

    const { data: messages, error, count } = await dbQuery;

    if (error) {
      this.logger.error('Failed to fetch messages:', error.message);
      throw new ConflictException('Failed to fetch messages');
    }

    // Fetch reactions and attachments in parallel
    const messageIds = messages?.map((m) => m.id) || [];
    const [reactions, attachmentsResult] = await Promise.all([
      this.getReactionsForMessages(messageIds),
      messageIds.length > 0
        ? this.supabaseService
            .from('message_attachments')
            .select('message_id, file_url, file_name, file_type, file_size')
            .in('message_id', messageIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    // Index attachments by message_id
    const attachmentsByMessageId: Record<string, any[]> = {};
    if (!attachmentsResult.error && attachmentsResult.data) {
      for (const att of attachmentsResult.data) {
        if (!attachmentsByMessageId[att.message_id]) {
          attachmentsByMessageId[att.message_id] = [];
        }
        attachmentsByMessageId[att.message_id].push(att);
      }
    }

    // Transform and return
    const transformedMessages = (messages || [])
      .map((msg) => {
        const base = this.transformMessageWithAuthor(msg);
        return {
          ...base,
          reactions: reactions.filter((r) => r.message_id === msg.id),
          attachments: attachmentsByMessageId[msg.id] || [],
        };
      });

    return {
      messages: transformedMessages,
      total: count || 0,
      hasMore: (count || 0) > offset + limit,
    };
  }

  /**
   * Get a single message by ID
   */
  async getMessageById(messageId: string): Promise<Message> {
    // Try cache first
    const cached = await this.getCachedMessage(messageId);
    if (cached) {
      return cached;
    }

    const { data: message, error } = await this.supabaseService
      .from('messages')
      .select('*')
      .eq('id', messageId)
      .single();

    if (error || !message) {
      throw new NotFoundException('Message not found');
    }

    await this.cacheMessage(message);
    return message;
  }

  /**
   * Get message with details
   */
  async getMessageWithDetails(
    messageId: string,
    userId?: string,
  ): Promise<MessageWithAuthor> {
    const { data: message, error } = await this.supabaseService
      .from('messages')
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
      )
      .eq('id', messageId)
      .single();

    if (error || !message) {
      throw new NotFoundException('Message not found');
    }

    // Check membership if userId provided
    if (userId) {
      const isMember = await this.isRoomMember(message.room_id, userId);
      if (!isMember) {
        throw new ForbiddenException(
          'You are not a member of this room',
        );
      }
    }

    const reactions = await this.getReactionsForMessages([messageId]);

    return {
      ...this.transformMessageWithAuthor(message),
      reactions: reactions.filter((r) => r.message_id === messageId),
    };
  }

  /**
   * Update a message
   */
  async updateMessage(
    messageId: string,
    userId: string,
    dto: UpdateMessageDto,
  ): Promise<MessageWithAuthor> {
    const message = await this.getMessageById(messageId);

    // Check ownership
    if (message.user_id !== userId) {
      throw new ForbiddenException('You can only edit your own messages');
    }

    // Check if message is deleted
    if (message.deleted_at) {
      throw new ForbiddenException('Cannot edit deleted messages');
    }

    // Update message in DB first
    const { data: updatedMessage, error } = await this.supabaseService
      .from('messages')
      .update({
        content: dto.content,
        is_edited: true,
        updated_at: new Date().toISOString(),
      })
      .eq('id', messageId)
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
      )
      .single();

    if (error) {
      this.logger.error('Failed to update message:', error.message);
      throw new ConflictException('Failed to update message');
    }

    // Store edit history in Redis AFTER DB update succeeds
    const editHistoryKey = RedisKeys.message.editHistory(messageId);
    await this.redisService.lpush(
      editHistoryKey,
      JSON.stringify({
        content: message.content,
        edited_at: new Date().toISOString(),
      }),
    );
    await this.redisService.expire(editHistoryKey, this.MESSAGE_CACHE_TTL);

    // Update cache
    await this.cacheMessage(updatedMessage);

    // Publish real-time event
    const updatedWithAuthor = this.transformMessageWithAuthor(updatedMessage);
    await this.publishMessageEvent('messageUpdated', message.room_id, updatedWithAuthor);

    this.logger.log(`Message ${messageId} updated`);
    return updatedWithAuthor;
  }

  /**
   * Delete a message (soft delete)
   */
  async deleteMessage(messageId: string, userId: string): Promise<void> {
    const message = await this.getMessageById(messageId);

    // Check ownership
    if (message.user_id !== userId) {
      throw new ForbiddenException('You can only delete your own messages');
    }

    // Soft delete
    const { error } = await this.supabaseService
      .from('messages')
      .update({
        deleted_at: new Date().toISOString(),
        content: '[deleted]',
      })
      .eq('id', messageId);

    if (error) {
      this.logger.error('Failed to delete message:', error.message);
      throw new ConflictException('Failed to delete message');
    }

    // Update cache with deleted status
    await this.redisService.hset(RedisKeys.message.byId(messageId), {
      id: message.id,
      room_id: message.room_id,
      user_id: message.user_id,
      content: '[deleted]',
      reply_to_id: message.reply_to_id || '',
      is_pinned: String(message.is_pinned),
      is_edited: String(message.is_edited),
      created_at: message.created_at,
      updated_at: message.updated_at,
      deleted_at: new Date().toISOString(),
    });

    // Publish real-time event
    await this.publishMessageEvent('messageDeleted', message.room_id, {
      messageId,
      roomId: message.room_id,
      deletedAt: new Date().toISOString(),
    });

    this.logger.log(`Message ${messageId} deleted`);
  }

  /**
   * Get thread replies
   */
  async getThreadReplies(
    parentId: string,
    userId: string,
    query: QueryMessagesDto,
  ): Promise<{
    messages: MessageWithAuthor[];
    total: number;
    hasMore: boolean;
  }> {
    const parentMessage = await this.getMessageById(parentId);

    // Check if user is a member of the room
    const isMember = await this.isRoomMember(parentMessage.room_id, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const { page = 1, limit = 20 } = query;
    const offset = (page - 1) * limit;

    const {
      data: replies,
      error,
      count,
    } = await this.supabaseService
      .from('messages')
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
        { count: 'exact' },
      )
      .eq('reply_to_id', parentId)
      .is('deleted_at', null)
      .order('created_at', { ascending: true })
      .range(offset, offset + limit - 1);

    if (error) {
      this.logger.error('Failed to fetch thread replies:', error.message);
      throw new ConflictException('Failed to fetch thread replies');
    }

    // Cache reply count in Redis
    await this.redisService.set(
      RedisKeys.message.replyCount(parentId),
      String(count || 0),
      this.MESSAGE_CACHE_TTL,
    );

    return {
      messages: (replies || []).map((msg) =>
        this.transformMessageWithAuthor(msg),
      ),
      total: count || 0,
      hasMore: (count || 0) > offset + limit,
    };
  }

  /**
   * Pin a message
   */
  async pinMessage(messageId: string, userId: string): Promise<void> {
    const message = await this.getMessageById(messageId);

    // Check if user can pin (room admin or message owner)
    const canPin = await this.canModerateRoom(message.room_id, userId);
    if (!canPin) {
      throw new ForbiddenException(
        'You do not have permission to pin messages',
      );
    }

    const { error } = await this.supabaseService
      .from('messages')
      .update({ is_pinned: true })
      .eq('id', messageId);

    if (error) {
      this.logger.error('Failed to pin message:', error.message);
      throw new ConflictException('Failed to pin message');
    }

    // Add to pinned set
    await this.redisService.sadd(
      RedisKeys.room.pinned(message.room_id),
      messageId,
    );

    this.logger.log(`Message ${messageId} pinned`);
  }

  /**
   * Unpin a message
   */
  async unpinMessage(messageId: string, userId: string): Promise<void> {
    const message = await this.getMessageById(messageId);

    const canPin = await this.canModerateRoom(message.room_id, userId);
    if (!canPin) {
      throw new ForbiddenException(
        'You do not have permission to unpin messages',
      );
    }

    const { error } = await this.supabaseService
      .from('messages')
      .update({ is_pinned: false })
      .eq('id', messageId);

    if (error) {
      this.logger.error('Failed to unpin message:', error.message);
      throw new ConflictException('Failed to unpin message');
    }

    // Remove from pinned set
    await this.redisService.srem(
      RedisKeys.room.pinned(message.room_id),
      messageId,
    );

    this.logger.log(`Message ${messageId} unpinned`);
  }

  /**
   * Get pinned messages in a room
   */
  async getPinnedMessages(
    roomId: string,
    userId: string,
  ): Promise<MessageWithAuthor[]> {
    const isMember = await this.isRoomMember(roomId, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const { data: messages, error } = await this.supabaseService
      .from('messages')
      .select(
        `*, author:profiles!messages_user_id_fkey ( id, username, display_name, avatar_url )`,
      )
      .eq('room_id', roomId)
      .eq('is_pinned', true)
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    if (error) {
      this.logger.error('Failed to fetch pinned messages:', error.message);
      throw new ConflictException('Failed to fetch pinned messages');
    }

    return (messages || []).map((msg) => this.transformMessageWithAuthor(msg));
  }

  /**
   * Add reaction to a message
   */
  async addReaction(
    messageId: string,
    userId: string,
    dto: AddReactionDto,
  ): Promise<Reaction> {
    const message = await this.getMessageById(messageId);

    // Check if user is a member of the room
    const isMember = await this.isRoomMember(message.room_id, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    // Check if reaction already exists
    const { data: existing } = await this.supabaseService
      .from('reactions')
      .select('*')
      .eq('message_id', messageId)
      .eq('user_id', userId)
      .eq('emoji', dto.emoji)
      .single();

    if (existing) {
      throw new ConflictException('You have already reacted with this emoji');
    }

    const { data: reaction, error } = await this.supabaseService
      .from('reactions')
      .insert({
        message_id: messageId,
        user_id: userId,
        emoji: dto.emoji,
      })
      .select(`*, user:profiles!reactions_user_id_fkey ( id, display_name )`)
      .single();

    if (error) {
      this.logger.error('Failed to add reaction:', error.message);
      throw new ConflictException('Failed to add reaction');
    }

    // Cache reaction
    await this.redisService.sadd(
      RedisKeys.reaction.byMessage(messageId),
      JSON.stringify({ emoji: dto.emoji, user_id: userId }),
    );

    // Publish real-time event
    await this.publishMessageEvent('reactionAdded', message.room_id, {
      reaction: reaction as Reaction,
      messageId,
    });

    this.logger.log(`Reaction added to message ${messageId}`);
    return reaction as Reaction;
  }

  /**
   * Remove reaction from a message
   */
  async removeReaction(
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<void> {
    const message = await this.getMessageById(messageId);

    const isMember = await this.isRoomMember(message.room_id, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a member of this room');
    }

    const { error } = await this.supabaseService
      .from('reactions')
      .delete()
      .eq('message_id', messageId)
      .eq('user_id', userId)
      .eq('emoji', emoji);

    if (error) {
      this.logger.error('Failed to remove reaction:', error.message);
      throw new ConflictException('Failed to remove reaction');
    }

    // Update cache
    await this.redisService.srem(
      RedisKeys.reaction.byMessage(messageId),
      JSON.stringify({ emoji, user_id: userId }),
    );

    // Publish real-time event
    await this.publishMessageEvent('reactionRemoved', message.room_id, {
      messageId,
      userId,
      emoji,
      removedAt: new Date().toISOString(),
    });

    this.logger.log(`Reaction removed from message ${messageId}`);
  }

  /**
   * Get reactions for multiple messages
   */
  private async getReactionsForMessages(
    messageIds: string[],
  ): Promise<Reaction[]> {
    if (messageIds.length === 0) return [];

    const { data: reactions, error } = await this.supabaseService
      .from('reactions')
      .select(`*, user:profiles!reactions_user_id_fkey ( id, display_name )`)
      .in('message_id', messageIds);

    if (error) {
      this.logger.error('Failed to fetch reactions:', error.message);
      return [];
    }

    return (reactions || []) as Reaction[];
  }

  /**
   * Check if user is a room member
   */
  private async isRoomMember(roomId: string, userId: string): Promise<boolean> {
    // Try cache first
    const cached = await this.redisService.sismember(
      RedisKeys.room.members(roomId),
      userId,
    );
    if (cached) {
      return true;
    }

    const { data, error } = await this.supabaseService
      .from('room_members')
      .select('id')
      .eq('room_id', roomId)
      .eq('user_id', userId)
      .single();

    return !error && !!data;
  }

  /**
   * Check if user can moderate room
   */
  private async canModerateRoom(
    roomId: string,
    userId: string,
  ): Promise<boolean> {
    // Get room to find space
    const { data: room } = await this.supabaseService
      .from('rooms')
      .select('space_id')
      .eq('id', roomId)
      .single();

    if (!room) return false;

    // Check if user is space admin/owner
    const { data: member } = await this.supabaseService
      .from('space_members')
      .select('role')
      .eq('space_id', room.space_id)
      .eq('user_id', userId)
      .single();

    return member?.role === 'admin' || member?.role === 'owner';
  }

  /**
   * Process mentions
   */
  private async processMentions(
    messageId: string,
    roomId: string,
    senderId: string,
    mentions: string[],
  ): Promise<void> {
    // Batch insert notifications
    const notifications = mentions.map((mentionedUserId) => ({
      user_id: mentionedUserId,
      type: 'mention',
      title: 'You were mentioned',
      message: `You were mentioned in a message`,
      data: { messageId, roomId, senderId },
    }));
    await this.supabaseService.from('notifications').insert(notifications);

    // Batch Redis operations via pipeline
    const pipeline = this.redisService.pipeline();

    for (const mentionedUserId of mentions) {
      // Increment mention count
      pipeline.incr(RedisKeys.user.mentionCount(mentionedUserId));

      // Publish mention event
      pipeline.publish(
        RedisKeys.channel.user(mentionedUserId),
        JSON.stringify({
          event: 'mention',
          data: { messageId, roomId, mentionedBy: senderId },
          timestamp: new Date().toISOString(),
        }),
      );
    }

    // Store mentions in Redis
    pipeline.sadd(RedisKeys.mention.byMessage(messageId), ...mentions);

    await pipeline.exec();
  }

  /**
   * Cache message
   */
  private async cacheMessage(message: Message): Promise<void> {
    await this.redisService.hset(RedisKeys.message.byId(message.id), {
      id: message.id,
      room_id: message.room_id,
      user_id: message.user_id,
      username: message.username || '',
      content: message.content,
      reply_to_id: message.reply_to_id || '',
      is_pinned: String(message.is_pinned),
      is_edited: String(message.is_edited),
      created_at: message.created_at,
      updated_at: message.updated_at,
      deleted_at: message.deleted_at || '',
    });
    await this.redisService.expire(
      RedisKeys.message.byId(message.id),
      this.MESSAGE_CACHE_TTL,
    );
  }

  /**
   * Get cached message
   */
  private async getCachedMessage(messageId: string): Promise<Message | null> {
    const cached = await this.redisService.hgetall(
      RedisKeys.message.byId(messageId),
    );
    if (!cached || Object.keys(cached).length === 0) {
      return null;
    }

    return {
      id: cached.id,
      room_id: cached.room_id,
      user_id: cached.user_id,
      username: cached.username || '',
      content: cached.content,
      reply_to_id: cached.reply_to_id || null,
      is_pinned: cached.is_pinned === 'true',
      is_edited: cached.is_edited === 'true',
      created_at: cached.created_at,
      updated_at: cached.updated_at,
      deleted_at: cached.deleted_at || null,
    };
  }

  /**
   * Transform message with author
   */
  /**
   * Get room message read receipts with timestamps
   */
  async getRoomMessageReadReceipts(
    messageId: string,
  ): Promise<Array<{ username: string; readAt: string }>> {
    const readAtKey = RedisKeys.message.readAt(messageId);
    const readAtMap = await this.redisService.hgetall(readAtKey);
    return Object.entries(readAtMap).map(([username, readAt]) => ({
      username,
      readAt,
    }));
  }

  /**
   * Get room message read latency (time from send to read)
   */
  async getRoomMessageReadLatency(
    messageId: string,
    userId?: string,
  ): Promise<{
    messageId: string;
    createdAt: string | null;
    readReceipts: Array<{ username: string; readAt: string; latencyMs: number }>;
    averageLatencyMs: number | null;
  }> {
    // Get message created_at from DB
    const { data: message, error } = await this.supabaseService
      .from('messages')
      .select('id, created_at, room_id')
      .eq('id', messageId)
      .single();

    // Check membership if userId provided
    if (userId && message) {
      const isMember = await this.isRoomMember(message.room_id, userId);
      if (!isMember) {
        throw new ForbiddenException(
          'You are not a member of this room',
        );
      }
    }

    if (error || !message) {
      this.logger.warn(`Message not found for latency: ${messageId}`);
      return {
        messageId,
        createdAt: null,
        readReceipts: [],
        averageLatencyMs: null,
      };
    }

    const createdAt = new Date(message.created_at).getTime();

    // Get read timestamps from Redis
    const readAtKey = RedisKeys.message.readAt(messageId);
    const readAtMap = await this.redisService.hgetall(readAtKey);

    const readReceipts = Object.entries(readAtMap).map(([username, readAt]) => {
      const readAtMs = new Date(readAt).getTime();
      const latencyMs = readAtMs - createdAt;
      return {
        username,
        readAt,
        latencyMs: Math.max(0, latencyMs),
      };
    });

    const averageLatencyMs =
      readReceipts.length > 0
        ? Math.round(
            readReceipts.reduce((sum, r) => sum + r.latencyMs, 0) /
              readReceipts.length,
          )
        : null;

    return {
      messageId,
      createdAt: message.created_at,
      readReceipts,
      averageLatencyMs,
    };
  }

  private transformMessageWithAuthor(msg: any): MessageWithAuthor {
    return {
      id: msg.id,
      room_id: msg.room_id,
      user_id: msg.user_id,
      username: msg.username || msg.author?.username || '',
      content: msg.content,
      reply_to_id: msg.reply_to_id,
      is_pinned: msg.is_pinned,
      is_edited: msg.is_edited,
      created_at: msg.created_at,
      updated_at: msg.updated_at,
      deleted_at: msg.deleted_at,
      author: msg.author || {
        id: msg.user_id,
        username: 'unknown',
        display_name: 'Unknown',
        avatar_url: null,
      },
    };
  }

  /**
   * Handle agent mention: call agent API and send reply to room.
   * Passes fileUrl/mimeType so the agent can process image or PDF attachments.
   */
  private async handleAgentMention(
    roomId: string,
    userId: string,
    content: string,
    username?: string,
    fileUrl?: string,
    mimeType?: string,
  ): Promise<void> {
    const botUserId = this.agentService.getBotUserId();
    if (!botUserId) {
      this.logger.warn('AGENT_BOT_USER_ID not configured, skipping mention');
      return;
    }

    const prompt = this.agentService.extractPrompt(content);

    // Emit "bot thinking" event immediately so FE shows indicator
    this.eventEmitter.emit('bot.room.thinking', {
      roomId,
      botUserId,
    });

    const agentConversationId = roomId.startsWith('room-') ? roomId : `room-${roomId}`;
    const reply = await this.agentService.callAgent(agentConversationId, userId, prompt, username, fileUrl, mimeType);

    if (reply) {
      const botMessage = await this.createSystemMessage(roomId, botUserId, { content: reply });
      this.logger.log(`Agent replied in room ${roomId}`);

      this.eventEmitter.emit('bot.room.reply', {
        roomId,
        botUserId,
        message: botMessage,
      });
    }
  }
}
