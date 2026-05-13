import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { RedisService, RedisKeys } from '../../redis';
import {
  CreateSpaceDto,
  UpdateSpaceDto,
  AddMemberDto,
  MemberRole,
} from './dto';

interface Space {
  id: string;
  name: string;
  description: string | null;
  icon_url: string | null;
  owner_id: string;
  is_private: boolean;
  invite_code: string;
  created_at: string;
  updated_at: string;
}

interface SpaceMember {
  id: string;
  space_id: string;
  user_id: string;
  role: MemberRole;
  joined_at: string;
}

interface Room {
  id: string;
  space_id: string;
  name: string;
  description: string | null;
  type: string;
  is_private: boolean;
  created_at: string;
}

interface RoomLastMessage {
  id: string;
  room_id: string;
  sender_id: string;
  sender_username: string;
  sender_display_name: string;
  sender_avatar_url: string | null;
  content: string;
  created_at: string;
  deleted_at: string | null;
}

@Injectable()
export class SpacesService {
  private readonly logger = new Logger(SpacesService.name);
  private readonly CACHE_TTL = 300; // 5 minutes

  constructor(
    private readonly supabase: SupabaseService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Generate a random invite code
   */
  private generateRandomCode(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  /**
   * Cache space metadata in Redis
   */
  private async cacheSpace(space: Space): Promise<void> {
    const key = RedisKeys.space.byId(space.id);
    await this.redis.hset(key, {
      id: space.id,
      name: space.name,
      description: space.description || '',
      icon_url: space.icon_url || '',
      owner_id: space.owner_id,
      is_private: String(space.is_private),
      invite_code: space.invite_code,
      created_at: space.created_at,
      updated_at: space.updated_at,
    });
    await this.redis.expire(key, this.CACHE_TTL);
  }

  /**
   * Get space from cache or database
   */
  private async getCachedSpace(spaceId: string): Promise<Space | null> {
    const key = RedisKeys.space.byId(spaceId);
    const cached = await this.redis.hgetall(key);

    if (cached && cached.id) {
      return {
        id: cached.id,
        name: cached.name,
        description: cached.description || null,
        icon_url: cached.icon_url || null,
        owner_id: cached.owner_id,
        is_private: cached.is_private === 'true',
        invite_code: cached.invite_code,
        created_at: cached.created_at,
        updated_at: cached.updated_at,
      };
    }

    return null;
  }

  /**
   * Invalidate space cache
   */
  private async invalidateSpaceCache(spaceId: string): Promise<void> {
    await this.redis.del(RedisKeys.space.byId(spaceId));
    await this.redis.del(RedisKeys.space.members(spaceId));
    await this.redis.del(RedisKeys.space.rooms(spaceId));
  }

  /**
   * Invalidate user's spaces cache
   */
  private async invalidateUserSpacesCache(userId: string): Promise<void> {
    await this.redis.del(RedisKeys.user.spaces(userId));
  }

  /**
   * Check if user has admin/owner permissions in space
   */
  private async hasAdminPermission(
    spaceId: string,
    userId: string,
  ): Promise<boolean> {
    const space = await this.getSpaceById(spaceId);
    if (space.owner_id === userId) return true;

    const { data: member } = await this.supabase
      .from('space_members')
      .select('role')
      .eq('space_id', spaceId)
      .eq('user_id', userId)
      .single();

    return member?.role === MemberRole.ADMIN;
  }

  /**
   * Check if user is a member of the space
   */
  private async isMember(spaceId: string, userId: string): Promise<boolean> {
    const membersKey = RedisKeys.space.members(spaceId);
    const isMemberInCache = await this.redis.sismember(membersKey, userId);

    if (isMemberInCache) return true;

    const { data: member } = await this.supabase
      .from('space_members')
      .select('id')
      .eq('space_id', spaceId)
      .eq('user_id', userId)
      .maybeSingle();

    if (member) {
      await this.redis.sadd(membersKey, userId);
      await this.redis.expire(membersKey, this.CACHE_TTL);
    }

    return !!member;
  }

  /**
   * Create a new space
   */
  async createSpace(userId: string, dto: CreateSpaceDto): Promise<Space> {
    const inviteCode = this.generateRandomCode();

    // Insert space
    const { data: space, error } = await this.supabase
      .from('spaces')
      .insert({
        name: dto.name,
        description: dto.description || null,
        icon_url: dto.icon || null,
        owner_id: userId,
        is_private: dto.isPrivate ?? dto.is_private ?? false,
        invite_code: inviteCode,
      })
      .select()
      .single();

    if (error || !space) {
      this.logger.error('Failed to create space:', error?.message);
      throw new ConflictException('Failed to create space');
    }

    try {
      // Add owner as admin member
      const { error: memberError } = await this.supabase
        .from('space_members')
        .insert({
          space_id: space.id,
          user_id: userId,
          role: MemberRole.ADMIN,
        });

      if (memberError) {
        // Rollback: delete the created space
        await this.supabase.from('spaces').delete().eq('id', space.id);
        this.logger.error(
          'Failed to add owner as member, rolled back space creation:',
          memberError.message,
        );
        throw new ConflictException('Failed to create space');
      }
    } catch (err) {
      // If error wasn't already handled above, ensure cleanup
      await this.supabase.from('spaces').delete().eq('id', space.id);
      throw err;
    }

    // Add initial members if provided
    const initialMembers = dto.memberIds || [];
    this.logger.log(
      `createSpace: received ${initialMembers.length} initial members for space ${space.id}`,
    );

    if (initialMembers.length > 0) {
      // Filter out owner (already added) and duplicates
      const uniqueMemberIds = [...new Set(initialMembers)].filter(
        (id) => id !== userId,
      );

      this.logger.log(
        `createSpace: after dedup and filter owner, ${uniqueMemberIds.length} members to add: [${uniqueMemberIds.join(', ')}]`,
      );

      if (uniqueMemberIds.length > 0) {
        const memberInserts = uniqueMemberIds.map((memberId) => ({
          space_id: space.id,
          user_id: memberId,
          role: MemberRole.MEMBER,
        }));

        const { data: insertedMembers, error: membersError } = await this.supabase
          .from('space_members')
          .insert(memberInserts)
          .select();

        if (membersError) {
          this.logger.error(
            `Failed to add initial members to space ${space.id}: ${membersError.message} (code: ${membersError.code})`,
          );
          throw new ConflictException(
            `Failed to add members: ${membersError.message}`,
          );
        }

        this.logger.log(
          `Added ${insertedMembers?.length || 0} initial members to space ${space.id}`,
        );

        // Cache members in Redis
        for (const memberId of uniqueMemberIds) {
          await this.redis.sadd(
            RedisKeys.space.members(space.id),
            memberId,
          );
        }
        await this.redis.expire(
          RedisKeys.space.members(space.id),
          this.CACHE_TTL,
        );

        // Invalidate new members' spaces cache
        for (const memberId of uniqueMemberIds) {
          await this.invalidateUserSpacesCache(memberId);
        }
      }
    }

    // Cache the space
    await this.cacheSpace(space);
    await this.redis.sadd(RedisKeys.space.members(space.id), userId);
    await this.redis.expire(RedisKeys.space.members(space.id), this.CACHE_TTL);

    // Invalidate user's spaces cache
    await this.invalidateUserSpacesCache(userId);

    this.logger.log(`Space created: ${space.id} by user: ${userId}`);
    return space;
  }

  /**
   * Get all spaces that user is a member of
   */
  async getUserSpaces(userId: string): Promise<Space[]> {
    const cacheKey = RedisKeys.user.spaces(userId);
    const cached = await this.redis.get(cacheKey);

    if (cached) {
      this.logger.debug(`getUserSpaces: cache hit for user ${userId}`);
      return JSON.parse(cached);
    }

    this.logger.log(`getUserSpaces: cache miss for user ${userId}, querying DB`);

    const { data: memberships, error } = await this.supabase
      .from('space_members')
      .select('space_id')
      .eq('user_id', userId);

    if (error) {
      this.logger.error(`getUserSpaces: failed to query space_members: ${error.message}`);
      return [];
    }

    if (!memberships || memberships.length === 0) {
      this.logger.log(`getUserSpaces: user ${userId} has no memberships`);
      // Cache empty result to avoid repeated queries
      await this.redis.set(cacheKey, JSON.stringify([]), this.CACHE_TTL);
      return [];
    }

    const spaceIds = memberships.map((m) => m.space_id);
    this.logger.log(`getUserSpaces: user ${userId} is member of ${spaceIds.length} spaces: [${spaceIds.join(', ')}]`);

    const { data: spaces, error: spacesError } = await this.supabase
      .from('spaces')
      .select('*')
      .in('id', spaceIds);

    if (spacesError) {
      this.logger.error(`getUserSpaces: failed to query spaces: ${spacesError.message}`);
      return [];
    }

    if (!spaces || spaces.length === 0) {
      this.logger.warn(`getUserSpaces: spaces not found for ids: [${spaceIds.join(', ')}]`);
      return [];
    }

    this.logger.log(`getUserSpaces: found ${spaces.length} spaces for user ${userId}`);

    // Cache spaces
    for (const space of spaces) {
      await this.cacheSpace(space);
    }

    // Cache user's spaces list
    await this.redis.set(cacheKey, JSON.stringify(spaces), this.CACHE_TTL);

    return spaces;
  }

  /**
   * Get all spaces with rooms that user is a member of
   */
  async getUserSpacesWithRooms(
    userId: string,
  ): Promise<
    Array<
      Space & {
        rooms: Array<
          Room & {
            last_message?: RoomLastMessage | null;
          }
        >;
        timestamp?: string;
      }
    >
  > {
    this.logger.log(`getUserSpacesWithRooms: fetching for user ${userId}`);

    // Get user's spaces
    const spaces = await this.getUserSpaces(userId);

    if (spaces.length === 0) {
      return [];
    }

    // Batch fetch rooms for all spaces
    const spaceIds = spaces.map((s) => s.id);

    const { data: rooms, error: roomsError } = await this.supabase
      .from('rooms')
      .select('*')
      .in('space_id', spaceIds);

    if (roomsError) {
      this.logger.error(
        `getUserSpacesWithRooms: failed to fetch rooms: ${roomsError.message}`,
      );
      return spaces.map((space) => ({ ...space, rooms: [], timestamp: space.updated_at }));
    }

    // Batch fetch last messages for all rooms
    const roomIds = (rooms || []).map((r) => r.id);
    const lastMessagesMap = new Map<string, RoomLastMessage>();

    if (roomIds.length > 0) {
      // Batch fetch all messages for rooms, then get latest per room
      const { data: allMessages, error: lastMsgError } = await this.supabase
        .from('messages')
        .select('id, room_id, content, created_at, user_id, deleted_at')
        .in('room_id', roomIds)
        .is('deleted_at', null)
        .order('created_at', { ascending: false });

      if (lastMsgError) {
        this.logger.error(`Failed to fetch last messages: ${lastMsgError.message}`, lastMsgError);
      }

      // Fetch author profiles separately for the user_ids we found
      const userIds = [...new Set((allMessages || []).map(m => m.user_id).filter(Boolean))];
      const profilesMap = new Map<string, { username: string; display_name: string | null; avatar_url: string | null }>();
      
      if (userIds.length > 0) {
        const { data: profiles, error: profilesError } = await this.supabase
          .from('profiles')
          .select('id, username, display_name, avatar_url')
          .in('id', userIds);
        
        if (profilesError) {
          this.logger.error(`Failed to fetch profiles: ${profilesError.message}`);
        }

        for (const profile of profiles || []) {
          profilesMap.set(profile.id, {
            username: profile.username || 'Unknown',
            display_name: profile.display_name,
            avatar_url: profile.avatar_url,
          });
        }
      }

      // Get the latest message per room manually
      const latestByRoom = new Map<string, any>();
      for (const msg of allMessages || []) {
        if (!latestByRoom.has(msg.room_id)) {
          latestByRoom.set(msg.room_id, msg);
        }
      }

      for (const [roomId, msg] of latestByRoom) {
        const author = profilesMap.get(msg.user_id);
        lastMessagesMap.set(roomId, {
          id: msg.id,
          room_id: msg.room_id,
          sender_id: msg.user_id,
          sender_username: author?.username || 'Unknown',
          sender_display_name: author?.display_name || author?.username || 'Unknown',
          sender_avatar_url: author?.avatar_url || null,
          content: msg.content,

          created_at: msg.created_at,
          deleted_at: msg.deleted_at,
        });
      }
    }

    // Group rooms by space_id and attach last message
    const roomsBySpace = new Map<string, typeof enrichedRooms>();
    const enrichedRooms = (rooms || []).map((room) => ({
      ...room,
      last_message: lastMessagesMap.get(room.id) || null,
    }));

    for (const room of enrichedRooms) {
      const existing = roomsBySpace.get(room.space_id) || [];
      existing.push(room);
      roomsBySpace.set(room.space_id, existing);
    }

    // Attach rooms to each space with timestamp
    const spacesWithRooms = spaces.map((space) => ({
      ...space,
      rooms: roomsBySpace.get(space.id) || [],
      timestamp: space.updated_at || space.created_at,
    }));

    this.logger.log(
      `getUserSpacesWithRooms: returned ${spacesWithRooms.length} spaces with rooms for user ${userId}`,
    );

    return spacesWithRooms;
  }

  /**
   * Get space by ID
   */
  async getSpaceById(spaceId: string, userId?: string): Promise<Space> {
    // Try cache first
    const cached = await this.getCachedSpace(spaceId);
    if (cached) {
      // Check membership if userId provided
      if (userId && cached.is_private) {
        const isMember = await this.isMember(spaceId, userId);
        if (!isMember) {
          throw new ForbiddenException('You are not a member of this space');
        }
      }
      return cached;
    }

    const { data: space, error } = await this.supabase
      .from('spaces')
      .select('*')
      .eq('id', spaceId)
      .single();

    if (error || !space) {
      throw new NotFoundException('Space not found');
    }

    // Check membership if userId provided and space is private
    if (userId && space.is_private) {
      const isMember = await this.isMember(spaceId, userId);
      if (!isMember) {
        throw new ForbiddenException('You are not a member of this space');
      }
    }

    // Cache the space
    await this.cacheSpace(space);

    return space;
  }

  /**
   * Update space
   */
  async updateSpace(
    spaceId: string,
    userId: string,
    dto: UpdateSpaceDto,
  ): Promise<Space> {
    // Check permission (owner or admin)
    const hasPermission = await this.hasAdminPermission(spaceId, userId);
    if (!hasPermission) {
      throw new ForbiddenException('Insufficient permissions to update space');
    }

    const { data: space, error } = await this.supabase
      .from('spaces')
      .update({
        name: dto.name,
        description: dto.description,
        icon_url: dto.icon,
        is_private: dto.isPrivate,
        updated_at: new Date().toISOString(),
      })
      .eq('id', spaceId)
      .select()
      .single();

    if (error) {
      this.logger.error('Failed to update space:', error.message);
      throw new ConflictException('Failed to update space');
    }

    // Update cache
    await this.cacheSpace(space);
    await this.invalidateUserSpacesCache(userId);

    this.logger.log(`Space updated: ${spaceId} by user: ${userId}`);
    return space;
  }

  /**
   * Delete space
   */
  async deleteSpace(spaceId: string, userId: string): Promise<void> {
    const space = await this.getSpaceById(spaceId);

    // Only owner can delete space
    if (space.owner_id !== userId) {
      throw new ForbiddenException('Only owner can delete space');
    }

    const { error } = await this.supabase
      .from('spaces')
      .delete()
      .eq('id', spaceId);

    if (error) {
      this.logger.error('Failed to delete space:', error.message);
      throw new ConflictException('Failed to delete space');
    }

    // Invalidate caches
    await this.invalidateSpaceCache(spaceId);

    // Get all members to invalidate their caches
    const { data: members } = await this.supabase
      .from('space_members')
      .select('user_id')
      .eq('space_id', spaceId);

    if (members) {
      for (const member of members) {
        await this.invalidateUserSpacesCache(member.user_id);
      }
    }

    this.logger.log(`Space deleted: ${spaceId} by user: ${userId}`);
  }

  /**
   * Search public spaces
   */
  async searchSpaces(query: string): Promise<Space[]> {
    // Sanitize query: escape SQL wildcards
    const sanitizedQuery = query
      .replace(/%/g, '\\%')
      .replace(/_/g, '\\_')
      .substring(0, 100);

    const { data: spaces, error } = await this.supabase
      .from('spaces')
      .select('*')
      .eq('is_private', false)
      .ilike('name', `%${sanitizedQuery}%`)
      .limit(20);

    if (error || !spaces) {
      return [];
    }

    return spaces;
  }

  /**
   * Add member to space
   */
  async addMember(
    spaceId: string,
    requestedBy: string,
    dto: AddMemberDto,
  ): Promise<SpaceMember> {
    // Check if space exists
    await this.getSpaceById(spaceId);

    // Check if requester has permission (owner or admin)
    const hasPermission = await this.hasAdminPermission(spaceId, requestedBy);
    if (!hasPermission) {
      throw new ForbiddenException(
        'You do not have permission to add members',
      );
    }

    // Check if user is already a member
    const isAlreadyMember = await this.isMember(spaceId, dto.userId);
    if (isAlreadyMember) {
      throw new ConflictException('User is already a member of this space');
    }

    const { data: member, error } = await this.supabase
      .from('space_members')
      .insert({
        space_id: spaceId,
        user_id: dto.userId,
        role: dto.role || MemberRole.MEMBER,
      })
      .select()
      .single();

    if (error) {
      this.logger.error('Failed to add member:', error.message);
      throw new ConflictException('Failed to add member');
    }

    // Update cache
    await this.redis.sadd(RedisKeys.space.members(spaceId), dto.userId);
    await this.redis.expire(RedisKeys.space.members(spaceId), this.CACHE_TTL);
    await this.invalidateUserSpacesCache(dto.userId);

    this.logger.log(`Member added to space: ${spaceId}, user: ${dto.userId}`);
    return member;
  }

  /**
   * Remove member from space
   */
  async removeMember(
    spaceId: string,
    requestedBy: string,
    userId: string,
  ): Promise<void> {
    const space = await this.getSpaceById(spaceId);

    // Check if requester has permission (owner or admin)
    const hasPermission = await this.hasAdminPermission(spaceId, requestedBy);
    if (!hasPermission) {
      throw new ForbiddenException(
        'You do not have permission to remove members',
      );
    }

    // Owner cannot be removed
    if (space.owner_id === userId) {
      throw new ForbiddenException('Owner cannot be removed from space');
    }

    const { error } = await this.supabase
      .from('space_members')
      .delete()
      .eq('space_id', spaceId)
      .eq('user_id', userId);

    if (error) {
      this.logger.error('Failed to remove member:', error.message);
      throw new ConflictException('Failed to remove member');
    }

    // Update cache
    await this.redis.srem(RedisKeys.space.members(spaceId), userId);
    await this.invalidateUserSpacesCache(userId);

    this.logger.log(`Member removed from space: ${spaceId}, user: ${userId}`);
  }

  /**
   * Update member role
   */
  async updateMemberRole(
    spaceId: string,
    userId: string,
    role: MemberRole,
  ): Promise<SpaceMember> {
    const { data: member, error } = await this.supabase
      .from('space_members')
      .update({ role })
      .eq('space_id', spaceId)
      .eq('user_id', userId)
      .select()
      .single();

    if (error) {
      this.logger.error('Failed to update member role:', error.message);
      throw new NotFoundException('Member not found');
    }

    this.logger.log(
      `Member role updated: ${spaceId}, user: ${userId}, role: ${role}`,
    );
    return member;
  }

  /**
   * Get all members of a space
   */
  async getSpaceMembers(spaceId: string): Promise<SpaceMember[]> {
    const { data: members, error } = await this.supabase
      .from('space_members')
      .select('*')
      .eq('space_id', spaceId);

    if (error || !members) {
      return [];
    }

    return members;
  }

  /**
   * Generate new invite code for space
   */
  async generateInviteCode(
    spaceId: string,
    requestedBy: string,
  ): Promise<string> {
    // Check if requester has permission (owner or admin)
    const hasPermission = await this.hasAdminPermission(spaceId, requestedBy);
    if (!hasPermission) {
      throw new ForbiddenException(
        'You do not have permission to generate invite codes',
      );
    }

    const newCode = this.generateRandomCode();

    const { error } = await this.supabase
      .from('spaces')
      .update({ invite_code: newCode })
      .eq('id', spaceId);

    if (error) {
      this.logger.error('Failed to generate invite code:', error.message);
      throw new ConflictException('Failed to generate invite code');
    }

    // Update cache
    const space = await this.getSpaceById(spaceId);
    await this.cacheSpace({ ...space, invite_code: newCode });

    this.logger.log(`Invite code generated for space: ${spaceId}`);
    return newCode;
  }

  /**
   * Join space by invite code
   */
  async joinByInviteCode(code: string, userId: string): Promise<Space> {
    const { data: space, error } = await this.supabase
      .from('spaces')
      .select('*')
      .eq('invite_code', code)
      .single();

    if (error || !space) {
      throw new NotFoundException('Invalid invite code');
    }

    // Check if already a member
    const isAlreadyMember = await this.isMember(space.id, userId);
    if (isAlreadyMember) {
      throw new ConflictException('You are already a member of this space');
    }

    // Add as member
    await this.supabase.from('space_members').insert({
      space_id: space.id,
      user_id: userId,
      role: MemberRole.MEMBER,
    });

    // Update cache
    await this.redis.sadd(RedisKeys.space.members(space.id), userId);
    await this.redis.expire(RedisKeys.space.members(space.id), this.CACHE_TTL);
    await this.cacheSpace(space);
    await this.invalidateUserSpacesCache(userId);

    this.logger.log(`User joined space: ${space.id}, user: ${userId}`);
    return space;
  }

  /**
   * Leave space
   */
  async leaveSpace(spaceId: string, userId: string): Promise<void> {
    const space = await this.getSpaceById(spaceId);

    // Owner cannot leave (must transfer ownership or delete)
    if (space.owner_id === userId) {
      throw new ForbiddenException(
        'Owner cannot leave space. Transfer ownership or delete the space.',
      );
    }

    const { error } = await this.supabase
      .from('space_members')
      .delete()
      .eq('space_id', spaceId)
      .eq('user_id', userId);

    if (error) {
      this.logger.error('Failed to leave space:', error.message);
      throw new ConflictException('Failed to leave space');
    }

    // Update cache
    await this.redis.srem(RedisKeys.space.members(spaceId), userId);
    await this.invalidateUserSpacesCache(userId);

    this.logger.log(`User left space: ${spaceId}, user: ${userId}`);
  }

  /**
   * Get rooms in a space
   */
  async getSpaceRooms(spaceId: string, userId?: string): Promise<Room[]> {
    // Check membership if userId provided
    if (userId) {
      const isSpaceMember = await this.isMember(spaceId, userId);
      if (!isSpaceMember) {
        throw new ForbiddenException('You are not a member of this space');
      }
    }

    const cacheKey = RedisKeys.space.rooms(spaceId);
    const cached = await this.redis.get(cacheKey);

    if (cached) {
      return JSON.parse(cached);
    }

    const { data: rooms, error } = await this.supabase
      .from('rooms')
      .select('*')
      .eq('space_id', spaceId)
      .order('created_at', { ascending: true });

    if (error || !rooms) {
      return [];
    }

    // Cache rooms
    await this.redis.set(cacheKey, JSON.stringify(rooms), this.CACHE_TTL);

    return rooms;
  }
}
