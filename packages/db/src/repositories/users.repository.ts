import type { OwnerPresencePolicy, StyleExample } from '@pikapi/core';
import { and, eq } from 'drizzle-orm';
import type { PikapiDb } from '../client.js';
import {
  oauthTokens,
  personaProfiles,
  users,
  type NewOAuthTokenRow,
  type NewPersonaProfileRow,
  type NewUserRow,
  type OAuthTokenRow,
  type PersonaProfileRow,
  type UserRow,
} from '../schema.js';

export class UserRepository {
  constructor(private readonly db: PikapiDb) {}

  async findById(id: string): Promise<UserRow | null> {
    const rows = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return rows[0] ?? null;
  }

  async findByEmail(email: string): Promise<UserRow | null> {
    const rows = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    return rows[0] ?? null;
  }

  async upsert(input: Pick<NewUserRow, 'email' | 'delegateEmail' | 'displayName'>): Promise<UserRow> {
    const now = new Date();
    const rows = await this.db
      .insert(users)
      .values({
        email: input.email,
        delegateEmail: input.delegateEmail,
        displayName: input.displayName,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          delegateEmail: input.delegateEmail,
          displayName: input.displayName,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert user');
    }
    return row;
  }
}

export class OAuthTokenRepository {
  constructor(private readonly db: PikapiDb) {}

  async findByUserAndProvider(userId: string, provider: string): Promise<OAuthTokenRow | null> {
    const rows = await this.db
      .select()
      .from(oauthTokens)
      .where(and(eq(oauthTokens.userId, userId), eq(oauthTokens.provider, provider)))
      .limit(1);
    return rows[0] ?? null;
  }

  async upsert(
    input: Pick<
      NewOAuthTokenRow,
      'userId' | 'provider' | 'encryptedAccessToken' | 'encryptedRefreshToken' | 'scopes' | 'expiresAt'
    >,
  ): Promise<OAuthTokenRow> {
    const now = new Date();
    const rows = await this.db
      .insert(oauthTokens)
      .values({
        ...input,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [oauthTokens.userId, oauthTokens.provider],
        set: {
          encryptedAccessToken: input.encryptedAccessToken,
          encryptedRefreshToken: input.encryptedRefreshToken,
          scopes: input.scopes,
          expiresAt: input.expiresAt,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert OAuth token');
    }
    return row;
  }

  async deleteByUserAndProvider(userId: string, provider: string): Promise<void> {
    await this.db
      .delete(oauthTokens)
      .where(and(eq(oauthTokens.userId, userId), eq(oauthTokens.provider, provider)));
  }
}

export interface UpsertPersonaProfileInput {
  userId: string;
  roleSummary?: string;
  currentFocus?: string;
  styleGuide?: string;
  styleExamplesJson?: StyleExample[];
  neverDiscloseRules?: string[];
  voiceId?: string | null;
  gmailAllowlist?: string[];
  driveAllowlist?: string[];
  ownerPresencePolicy?: OwnerPresencePolicy;
  dailyAutoJoinDefault?: boolean;
}

export class PersonaProfileRepository {
  constructor(private readonly db: PikapiDb) {}

  async findByUserId(userId: string): Promise<PersonaProfileRow | null> {
    const rows = await this.db
      .select()
      .from(personaProfiles)
      .where(eq(personaProfiles.userId, userId))
      .limit(1);
    return rows[0] ?? null;
  }

  async upsert(input: UpsertPersonaProfileInput): Promise<PersonaProfileRow> {
    const now = new Date();
    const insertValues: NewPersonaProfileRow = {
      userId: input.userId,
      roleSummary: input.roleSummary ?? '',
      currentFocus: input.currentFocus ?? '',
      styleGuide: input.styleGuide ?? '',
      styleExamplesJson: input.styleExamplesJson ?? [],
      neverDiscloseRules: input.neverDiscloseRules ?? [],
      voiceId: input.voiceId ?? null,
      gmailAllowlist: input.gmailAllowlist ?? [],
      driveAllowlist: input.driveAllowlist ?? [],
      ownerPresencePolicy: input.ownerPresencePolicy ?? 'shadow_notetaker',
      dailyAutoJoinDefault: input.dailyAutoJoinDefault ?? true,
      createdAt: now,
      updatedAt: now,
    };

    const updateSet: Partial<NewPersonaProfileRow> = { updatedAt: now };
    if (input.roleSummary !== undefined) updateSet.roleSummary = input.roleSummary;
    if (input.currentFocus !== undefined) updateSet.currentFocus = input.currentFocus;
    if (input.styleGuide !== undefined) updateSet.styleGuide = input.styleGuide;
    if (input.styleExamplesJson !== undefined) updateSet.styleExamplesJson = input.styleExamplesJson;
    if (input.neverDiscloseRules !== undefined) {
      updateSet.neverDiscloseRules = input.neverDiscloseRules;
    }
    if (input.voiceId !== undefined) updateSet.voiceId = input.voiceId;
    if (input.gmailAllowlist !== undefined) updateSet.gmailAllowlist = input.gmailAllowlist;
    if (input.driveAllowlist !== undefined) updateSet.driveAllowlist = input.driveAllowlist;
    if (input.ownerPresencePolicy !== undefined) {
      updateSet.ownerPresencePolicy = input.ownerPresencePolicy;
    }
    if (input.dailyAutoJoinDefault !== undefined) {
      updateSet.dailyAutoJoinDefault = input.dailyAutoJoinDefault;
    }

    const rows = await this.db
      .insert(personaProfiles)
      .values(insertValues)
      .onConflictDoUpdate({
        target: personaProfiles.userId,
        set: updateSet,
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert persona profile');
    }
    return row;
  }

  async updateCurrentFocus(userId: string, currentFocus: string): Promise<PersonaProfileRow | null> {
    const rows = await this.db
      .update(personaProfiles)
      .set({ currentFocus, updatedAt: new Date() })
      .where(eq(personaProfiles.userId, userId))
      .returning();
    return rows[0] ?? null;
  }
}
